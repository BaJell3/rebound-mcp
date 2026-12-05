//! Sandbox controller (Docker + lightweight WSL2/bubblewrap without Docker Desktop):
//! Drive sync, project tools, Docker engine or WSL2+bwrap check, isolation proof,
//! Easy MCP + Funnel; stop undoes everything and verifies. Progress goes to stdout and the supervisor log.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use chrono::Local;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::process::Command;

use crate::config::{
    expand_env_vars, find_repo_root, load_or_create_token, sandbox_config_file,
    sandbox_state_file, user_home, write_atomic,
};
use crate::jobs::{build_linux_bwrap_args, build_wsl_bwrap_args, bwrap_bin, wsl_bin};
use crate::platform::{copy_to_clipboard, kill_process_tree, listening_pid};
use crate::project_tools::prepare_project_tools;
use crate::supervisor::{append_supervisor_log, read_box_state};
use crate::tunnel::tailscale_bin;

const GUARD_IMAGE: &str = "easy-mcp-garde";
const EMBEDDED_GUARD_DOCKERFILE: &str = include_str!("../../bac-a-sable/garde/Dockerfile");
const EMBEDDED_GUARD_REGLES: &str = include_str!("../../bac-a-sable/garde/regles.sh");

#[derive(Debug, Clone, Deserialize)]
pub struct SandboxConfig {
    #[serde(default = "default_engine")]
    pub moteur: String,
    #[serde(rename = "wslDistro", default = "default_wsl_distro")]
    pub wsl_distro: String,
    #[serde(rename = "wslReseau", default = "default_wsl_net")]
    pub wsl_net: String,
    #[serde(rename = "dossierTravail", default)]
    pub work_dir: String,
    #[serde(default = "default_image")]
    pub image: String,
    #[serde(default = "default_cpus")]
    pub cpus: u32,
    #[serde(rename = "memoire", default = "default_memory")]
    pub memory: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(rename = "conteneurTravail", default = "default_work_container")]
    pub work_container: String,
    #[serde(rename = "conteneurGarde", default = "default_guard_container")]
    pub guard_container: String,
    #[serde(rename = "volumeCaches", default = "default_caches_volume")]
    pub caches_volume: String,
    #[serde(default)]
    pub outils: String,
    #[serde(rename = "autoriserReseauLocal", default)]
    pub allow_local_network: bool,
    #[serde(rename = "worktreeParSeance", default)]
    pub worktree_per_session: bool,
    #[serde(default)]
    pub drive: DriveConfig,
}

impl SandboxConfig {
    pub fn is_wsl_bwrap(&self) -> bool {
        self.moteur.trim().eq_ignore_ascii_case("wsl-bwrap")
    }

    pub fn is_linux_bwrap(&self) -> bool {
        self.moteur.trim().eq_ignore_ascii_case("bwrap")
    }

    /// Effective network mode for bubblewrap (`"none"` = `--unshare-net`, `"shared"` = host/WSL network).
    pub fn effective_wsl_net(&self) -> &'static str {
        if self.allow_local_network || self.wsl_net.trim().eq_ignore_ascii_case("shared") {
            "shared"
        } else {
            "none"
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct DriveConfig {
    #[serde(default)]
    pub distant: String,
    #[serde(default)]
    pub sauvegardes: String,
    #[serde(rename = "maxSuppressions", default = "default_max_deletes")]
    pub max_deletes: u32,
}

fn default_engine() -> String {
    "docker".to_string()
}
fn default_wsl_distro() -> String {
    "rebound-sandbox".to_string()
}
fn default_wsl_net() -> String {
    "none".to_string()
}

fn default_image() -> String {
    "node:22-bookworm".to_string()
}
fn default_cpus() -> u32 {
    4
}
fn default_memory() -> String {
    "6g".to_string()
}
fn default_port() -> u16 {
    9494
}
fn default_work_container() -> String {
    "bas-travail".to_string()
}
fn default_guard_container() -> String {
    "bas-garde".to_string()
}
fn default_caches_volume() -> String {
    "bas-caches".to_string()
}
fn default_max_deletes() -> u32 {
    50
}

pub const PER_PROJECT_SANDBOX_KEYS: &[&str] = &[
    "moteur",
    "wslDistro",
    "wslReseau",
    "image",
    "cpus",
    "memoire",
    "outils",
    "autoriserReseauLocal",
    "worktreeParSeance",
];

pub fn apply_sandbox_overrides(
    base: &mut serde_json::Map<String, Value>,
    overrides: &serde_json::Map<String, Value>,
) -> Vec<String> {
    let mut applied = Vec::new();
    for (k, v) in overrides {
        if PER_PROJECT_SANDBOX_KEYS.contains(&k.as_str()) {
            base.insert(k.clone(), v.clone());
            applied.push(k.clone());
        }
    }
    applied.sort();
    applied
}

pub fn load_sandbox_config_for_project(project_root: Option<&Path>) -> Result<(SandboxConfig, Vec<String>)> {
    let path = sandbox_config_file();
    let mut obj: serde_json::Map<String, Value> = if path.is_file() {
        let raw = fs::read_to_string(&path)
            .with_context(|| format!("Cannot read sandbox config: {}", path.display()))?;
        serde_json::from_str(raw.trim_start_matches('\u{feff}'))?
    } else {
        serde_json::Map::new()
    };
    let applied = if let Some(proj) = project_root {
        let ov = crate::config::load_sandbox_overrides_for_project(proj);
        apply_sandbox_overrides(&mut obj, &ov)
    } else {
        Vec::new()
    };
    let mut cfg: SandboxConfig = serde_json::from_value(Value::Object(obj))?;
    if cfg.work_dir.trim().is_empty() {
        cfg.work_dir = user_home()
            .join("rebound-sandbox")
            .join("work")
            .to_string_lossy()
            .into_owned();
    }
    cfg.work_dir = expand_env_vars(&cfg.work_dir);
    cfg.drive.sauvegardes = expand_env_vars(&cfg.drive.sauvegardes);
    // Linux project tools, mounted read-only at /outils; default: next to dossierTravail.
    if cfg.outils.trim().is_empty() {
        let base_dir = project_root
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from(&cfg.work_dir));
        let parent = base_dir.parent().unwrap_or(Path::new("."));
        cfg.outils = parent.join("outils").to_string_lossy().into_owned();
    }
    cfg.outils = expand_env_vars(&cfg.outils);
    Ok((cfg, applied))
}

pub fn load_sandbox_config() -> Result<SandboxConfig> {
    load_sandbox_config_for_project(None).map(|(cfg, _)| cfg)
}

fn step(msg: &str) {
    println!("{msg}");
    append_supervisor_log(&format!("sandbox: {msg}"));
}

pub fn docker_bin() -> String {
    if let Ok(env_d) = std::env::var("EASY_MCP_DOCKER") {
        if !env_d.trim().is_empty() {
            return env_d;
        }
    }
    #[cfg(target_os = "windows")]
    let extra: &[&str] = &[r"C:\Program Files\Docker\Docker\resources\bin\docker.exe"];
    #[cfg(target_os = "macos")]
    let extra: &[&str] = &[
        "/usr/local/bin/docker",
        "/opt/homebrew/bin/docker",
        "/Applications/Docker.app/Contents/Resources/bin/docker",
    ];
    #[cfg(target_os = "linux")]
    let extra: &[&str] = &["/usr/bin/docker", "/usr/local/bin/docker", "/snap/bin/docker"];
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    let extra: &[&str] = &[];

    for p in extra {
        if Path::new(p).is_file() {
            return (*p).to_string();
        }
    }
    crate::platform::resolve_command("docker", extra).unwrap_or_else(|| "docker".to_string())
}

async fn run_docker(args: &[&str]) -> Result<String> {
    let bin = docker_bin();
    let out = Command::new(&bin)
        .args(args)
        .output()
        .await
        .with_context(|| format!("failed to run `{bin} {}`", args.join(" ")))?;
    if !out.status.success() {
        bail!(
            "docker {} failed: {}{}",
            args.join(" "),
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

async fn docker_ok() -> bool {
    run_docker(&["info", "--format", "{{.ServerVersion}}"]).await.is_ok()
}

fn port_listening(port: u16) -> bool {
    std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(500)).is_ok()
}

/// Same folder after resolving links, `\\?\` prefixes, trailing separators and (on Windows) case.
fn same_dir(a: &str, b: &str) -> bool {
    fn norm(p: &str) -> String {
        let raw = fs::canonicalize(p).map(|c| c.to_string_lossy().into_owned()).unwrap_or_else(|_| p.to_string());
        let s = raw.strip_prefix(r"\\?\").unwrap_or(&raw).trim_end_matches(['\\', '/']).to_string();
        if cfg!(target_os = "windows") { s.to_lowercase() } else { s }
    }
    norm(a) == norm(b)
}

async fn ensure_docker_engine() -> Result<()> {
    if docker_ok().await {
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        // Headless launch: disable the Docker dashboard on startup.
        if let Ok(appdata) = std::env::var("APPDATA") {
            let st = Path::new(&appdata).join("Docker").join("settings-store.json");
            if let Some(mut j) = fs::read_to_string(&st).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
                if let Some(o) = j.as_object_mut() {
                    o.insert("OpenUIOnStartupDisabled".into(), Value::Bool(true));
                    fs::write(&st, serde_json::to_string_pretty(&j)?)?;
                }
            }
        }
    }
    let started = Command::new(docker_bin())
        .args(["desktop", "start", "--detach"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .is_ok_and(|s| s.success());
    if !started {
        #[cfg(target_os = "windows")]
        {
            let exe = r"C:\Program Files\Docker\Docker\Docker Desktop.exe";
            if !Path::new(exe).is_file() {
                bail!("Docker Desktop not found: install it first.");
            }
            std::process::Command::new(exe).spawn().context("cannot start Docker Desktop")?;
        }
        #[cfg(target_os = "macos")]
        {
            if Path::new("/Applications/Docker.app").exists() {
                std::process::Command::new("open")
                    .args(["-a", "Docker"])
                    .spawn()
                    .context("cannot start Docker Desktop")?;
            } else {
                bail!("Docker is not running: start Docker Desktop (or OrbStack/Colima) first.");
            }
        }
        #[cfg(target_os = "linux")]
        bail!("Docker daemon is not running: start it first (e.g. `sudo systemctl start docker`, or switch sandbox engine to native `bwrap`).");
        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        bail!("Docker is not running: start the Docker engine first.");
    }
    step("Starting Docker Desktop (up to 2 minutes; if it asks for an update, respond to it)...");
    for _ in 0..60 {
        tokio::time::sleep(Duration::from_secs(2)).await;
        if docker_ok().await {
            return Ok(());
        }
    }
    bail!("Docker Desktop did not respond after 2 minutes.")
}

async fn remove_containers(cfg: &SandboxConfig) {
    let _ = run_docker(&["rm", "-f", &cfg.work_container, &cfg.guard_container]).await;
}

async fn start_containers(cfg: &SandboxConfig) -> Result<()> {
    remove_containers(cfg).await;
    fs::create_dir_all(&cfg.work_dir)?;
    fs::create_dir_all(Path::new(&cfg.outils).join("bin"))?;

    let cpus = cfg.cpus.to_string();
    let m_work = format!("{}:/travail", cfg.work_dir);
    let m_caches = format!("{}:/caches", cfg.caches_volume);
    let m_tools = format!("{}:/outils:ro", cfg.outils);

    if cfg.allow_local_network {
        step("  Local network mode ON (autoriserReseauLocal): skipping network guard container.");
        run_docker(&[
            "run", "-d", "--name", &cfg.work_container, "--init",
            "--add-host=host.docker.internal:host-gateway",
            "--cap-drop", "ALL", "--cap-add", "CHOWN", "--cap-add", "DAC_OVERRIDE", "--cap-add", "FOWNER",
            "--cap-add", "FSETID", "--cap-add", "SETUID", "--cap-add", "SETGID", "--cap-add", "KILL",
            "--security-opt", "no-new-privileges", "--cpus", &cpus, "--memory", &cfg.memory,
            "--memory-swap", &cfg.memory, "--pids-limit", "2048",
            "-v", &m_work, "-v", &m_caches, "-v", &m_tools, "-w", "/travail",
            "-e", "NPM_CONFIG_CACHE=/caches/npm", "-e", "PIP_CACHE_DIR=/caches/pip",
            "-e", "DEBIAN_FRONTEND=noninteractive",
            "-e", "PATH=/outils/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            "-e", "DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1",
            &cfg.image, "sleep", "infinity",
        ])
        .await?;
        return Ok(());
    }

    // Built every time: Docker's cache makes it instant, and a changed regles.sh is never left stale.
    // Falls back to embedded guard files when running from a standalone binary outside the git repo.
    let repo_guard_dir = find_repo_root().join("bac-a-sable").join("garde");
    let guard_dir = if repo_guard_dir.join("Dockerfile").is_file() && repo_guard_dir.join("regles.sh").is_file() {
        repo_guard_dir
    } else {
        let embedded_dir = crate::config::easy_mcp_home().join("guard-build");
        fs::create_dir_all(&embedded_dir)?;
        fs::write(embedded_dir.join("Dockerfile"), EMBEDDED_GUARD_DOCKERFILE)?;
        fs::write(embedded_dir.join("regles.sh"), EMBEDDED_GUARD_REGLES)?;
        embedded_dir
    };
    run_docker(&["build", "-q", "-t", GUARD_IMAGE, &guard_dir.to_string_lossy()])
        .await
        .context("network guard image build failed")?;
    run_docker(&[
        "run", "-d", "--name", &cfg.guard_container,
        "--cap-drop", "ALL", "--cap-add", "NET_ADMIN", "--cap-add", "NET_RAW",
        GUARD_IMAGE,
    ])
    .await?;
    let mut ready = false;
    for _ in 0..20 {
        if run_docker(&["exec", &cfg.guard_container, "test", "-f", "/tmp/pret"]).await.is_ok() {
            ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    if !ready {
        let logs = Command::new(docker_bin()).args(["logs", &cfg.guard_container]).output().await;
        let logs = logs
            .map(|o| format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr)))
            .unwrap_or_default();
        bail!("network guard failed to apply firewall rules: {}", logs.trim());
    }

    let net = format!("container:{}", cfg.guard_container);
    // Capabilities: only what apt/npm need as root; never docker.sock; --init reaps finished processes.
    run_docker(&[
        "run", "-d", "--name", &cfg.work_container, "--init", "--network", &net,
        "--cap-drop", "ALL", "--cap-add", "CHOWN", "--cap-add", "DAC_OVERRIDE", "--cap-add", "FOWNER",
        "--cap-add", "FSETID", "--cap-add", "SETUID", "--cap-add", "SETGID", "--cap-add", "KILL",
        "--security-opt", "no-new-privileges", "--cpus", &cpus, "--memory", &cfg.memory,
        "--memory-swap", &cfg.memory, "--pids-limit", "2048",
        "-v", &m_work, "-v", &m_caches, "-v", &m_tools, "-w", "/travail",
        "-e", "NPM_CONFIG_CACHE=/caches/npm", "-e", "PIP_CACHE_DIR=/caches/pip",
        "-e", "DEBIAN_FRONTEND=noninteractive",
        "-e", "PATH=/outils/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        "-e", "DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1",
        &cfg.image, "sleep", "infinity",
    ])
    .await?;
    Ok(())
}

async fn cmd_stdout(bin: &str, args: &[&str]) -> String {
    Command::new(bin)
        .args(args)
        .output()
        .await
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default()
}

/// Targets the box must NEVER reach: PC gateway and DNS, Tailscale peers, the host itself.
async fn forbidden_targets(port: u16) -> Vec<String> {
    let ip = r"(\d{1,3}(?:\.\d{1,3}){3})";
    let private = regex::Regex::new(r"^(10|172|192\.168|100)\.").unwrap();
    let mut out: Vec<String> = Vec::new();

    #[cfg(target_os = "windows")]
    let (routes, dns) = {
        let r = cmd_stdout("route", &["print", "-4", "0.0.0.0"]).await;
        let re = regex::Regex::new(&format!(r"(?m)^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+{ip}\s")).unwrap();
        let gws: Vec<String> = re.captures_iter(&r).map(|c| c[1].to_string()).collect();
        let d = cmd_stdout("netsh", &["interface", "ipv4", "show", "dnsservers"]).await;
        (gws, d)
    };
    #[cfg(not(target_os = "windows"))]
    let (routes, dns) = {
        let r = format!(
            "{}{}",
            cmd_stdout("ip", &["-4", "route", "show", "default"]).await,
            cmd_stdout("route", &["-n", "get", "default"]).await
        );
        let re = regex::Regex::new(&format!(r"(?:via|gateway:)\s+{ip}")).unwrap();
        let gws: Vec<String> = re.captures_iter(&r).map(|c| c[1].to_string()).collect();
        let d = fs::read_to_string("/etc/resolv.conf").unwrap_or_default();
        (gws, d)
    };
    for g in routes.into_iter().filter(|g| g != "0.0.0.0") {
        out.push(format!("{g}:53"));
        out.push(format!("{g}:80"));
    }
    let ip_re = regex::Regex::new(ip).unwrap();
    for m in ip_re.find_iter(&dns).map(|m| m.as_str()).filter(|a| private.is_match(a)) {
        out.push(format!("{m}:53"));
    }

    // IPv4 only: TailscaleIPs order varies (IPv6 can come first) and the guard drops all IPv6 anyway.
    let ipv4 = |n: &Value| -> Vec<String> {
        n["TailscaleIPs"]
            .as_array()
            .map(|a| a.iter().filter_map(|x| x.as_str()).filter(|x| x.contains('.')).map(String::from).collect())
            .unwrap_or_default()
    };
    let ts = cmd_stdout(&tailscale_bin(), &["status", "--json"]).await;
    if let Ok(v) = serde_json::from_str::<Value>(&ts) {
        for me in ipv4(&v["Self"]) {
            out.push(format!("{me}:{port}"));
        }
        if let Some(peers) = v.get("Peer").and_then(|p| p.as_object()) {
            for p in peers.values().filter(|p| p["Online"].as_bool() == Some(true)) {
                for a in ipv4(p) {
                    out.push(format!("{a}:22"));
                }
            }
        }
    }
    out.push(format!("host.docker.internal:{port}"));
    let mut seen = std::collections::HashSet::new();
    out.retain(|t| seen.insert(t.clone()));
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WslDistroInfo {
    pub name: String,
    pub state: String,
    pub version: u32,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WslCheckReport {
    pub distro: String,
    pub wsl_available: bool,
    pub distro_found: bool,
    pub wsl_version: Option<u32>,
    pub interop_disabled_in_conf: bool,
    pub interop_runtime_blocked: bool,
    pub bwrap_installed: bool,
    pub ready: bool,
    pub issues: Vec<String>,
}

/// Decodes `wsl.exe` output (UTF-16LE on Windows, UTF-8 elsewhere).
pub fn decode_wsl_output(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    let has_utf16_bom = bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE;
    let looks_utf16 = has_utf16_bom
        || (bytes.len() >= 4
            && bytes.len() % 2 == 0
            && bytes.iter().skip(1).step_by(2).take(16).filter(|&&b| b == 0).count() >= 4);
    if looks_utf16 {
        let slice = if has_utf16_bom { &bytes[2..] } else { bytes };
        let u16s: Vec<u16> = slice
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&u16s)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

/// Parses `wsl -l -v` output into structured distro entries.
pub fn parse_wsl_list_verbose(raw: &[u8]) -> Vec<WslDistroInfo> {
    let text = decode_wsl_output(raw);
    let mut out = Vec::new();
    for line in text.lines() {
        let cleaned = line.replace('\0', "");
        let trimmed = cleaned.trim();
        if trimmed.is_empty() {
            continue;
        }
        let is_default = trimmed.starts_with('*');
        let body = trimmed.trim_start_matches('*').trim();
        let cols: Vec<&str> = body.split_whitespace().collect();
        if cols.len() < 3 {
            continue;
        }
        let Ok(version) = cols[cols.len() - 1].parse::<u32>() else {
            continue;
        };
        let state = cols[cols.len() - 2].to_string();
        let name = cols[..cols.len() - 2].join(" ");
        if !name.is_empty() {
            out.push(WslDistroInfo {
                name,
                state,
                version,
                is_default,
            });
        }
    }
    out
}

/// Returns true iff `/etc/wsl.conf` sets `enabled = false` under `[interop]`.
pub fn wsl_conf_disables_interop(content: &str) -> bool {
    let mut in_interop = false;
    let mut disabled = false;
    for raw_line in content.lines() {
        let line = raw_line
            .split('#')
            .next()
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            let section = line[1..line.len() - 1].trim();
            in_interop = section.eq_ignore_ascii_case("interop");
            continue;
        }
        if in_interop {
            if let Some((k, v)) = line.split_once('=') {
                if k.trim().eq_ignore_ascii_case("enabled") {
                    let val = v.trim();
                    disabled = val.eq_ignore_ascii_case("false") || val == "0";
                }
            }
        }
    }
    disabled
}

async fn run_wsl(args: &[&str]) -> Result<std::process::Output> {
    let bin = wsl_bin();
    let mut cmd = Command::new(&bin);
    cmd.args(args);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x0800_0000);
    }
    cmd.output()
        .await
        .with_context(|| format!("failed to run `{bin} {}`", args.join(" ")))
}

pub async fn list_wsl_distros() -> Result<Vec<WslDistroInfo>> {
    let out = run_wsl(&["-l", "-v"]).await?;
    if !out.status.success() {
        bail!(
            "wsl -l -v failed: {}{}",
            decode_wsl_output(&out.stdout).trim(),
            decode_wsl_output(&out.stderr).trim()
        );
    }
    Ok(parse_wsl_list_verbose(&out.stdout))
}

/// Checks whether a WSL2 distro is installed, hardened (`[interop] enabled=false`), and has `bwrap`.
pub async fn check_wsl_sandbox(distro: &str) -> Result<WslCheckReport> {
    let mut issues = Vec::new();
    let distros = match list_wsl_distros().await {
        Ok(d) => d,
        Err(e) => {
            issues.push(format!("WSL2 unavailable: {e}"));
            return Ok(WslCheckReport {
                distro: distro.to_string(),
                wsl_available: false,
                distro_found: false,
                wsl_version: None,
                interop_disabled_in_conf: false,
                interop_runtime_blocked: false,
                bwrap_installed: false,
                ready: false,
                issues,
            });
        }
    };

    let found = distros
        .iter()
        .find(|d| d.name.eq_ignore_ascii_case(distro));
    let Some(info) = found else {
        let existing: Vec<&str> = distros.iter().map(|d| d.name.as_str()).collect();
        issues.push(format!(
            "WSL distro '{}' not found (available: {}). Run `rebound-mcp sandbox setup-wsl --distro {}` or `bac-a-sable/installer-wsl.ps1`.",
            distro,
            if existing.is_empty() { "none".to_string() } else { existing.join(", ") },
            distro
        ));
        return Ok(WslCheckReport {
            distro: distro.to_string(),
            wsl_available: true,
            distro_found: false,
            wsl_version: None,
            interop_disabled_in_conf: false,
            interop_runtime_blocked: false,
            bwrap_installed: false,
            ready: false,
            issues,
        });
    };

    if info.version != 2 {
        issues.push(format!(
            "WSL distro '{}' is WSL version {} (WSL 2 required: run `wsl --set-version {} 2`).",
            info.name, info.version, info.name
        ));
    }

    let conf_out = run_wsl(&["-d", &info.name, "--", "sh", "-c", "cat /etc/wsl.conf 2>/dev/null || true"]).await?;
    let conf_txt = String::from_utf8_lossy(&conf_out.stdout).into_owned();
    let interop_disabled_in_conf = wsl_conf_disables_interop(&conf_txt);
    if !interop_disabled_in_conf {
        issues.push(format!(
            "/etc/wsl.conf in '{}' does not disable Windows interop ([interop] enabled=false). Run `rebound-mcp sandbox setup-wsl --distro {}`.",
            info.name, info.name
        ));
    }

    let probe_out = run_wsl(&[
        "-d",
        &info.name,
        "--",
        "sh",
        "-c",
        "if [ -e /proc/sys/fs/binfmt_misc/WSLInterop ] || [ -e /proc/sys/fs/binfmt_misc/WSLInterop-late ]; then echo INTEROP_ACTIVE; else echo INTEROP_OFF; fi; command -v bwrap >/dev/null 2>&1 && echo BWRAP_OK || echo BWRAP_MISSING",
    ])
    .await?;
    let probe_txt = String::from_utf8_lossy(&probe_out.stdout);
    let interop_runtime_blocked = probe_txt.lines().any(|l| l.trim() == "INTEROP_OFF");
    let bwrap_installed = probe_txt.lines().any(|l| l.trim() == "BWRAP_OK");
    if !interop_runtime_blocked {
        issues.push(format!(
            "Windows interop is still active in running distro '{}' (restart it with `wsl --terminate {}`).",
            info.name, info.name
        ));
    }
    if !bwrap_installed {
        issues.push(format!(
            "bubblewrap (bwrap) is not installed in '{}' (install with `apt-get install -y bubblewrap` or `rebound-mcp sandbox setup-wsl --distro {}`).",
            info.name, info.name
        ));
    }

    let ready = info.version == 2
        && interop_disabled_in_conf
        && interop_runtime_blocked
        && bwrap_installed;
    Ok(WslCheckReport {
        distro: info.name.clone(),
        wsl_available: true,
        distro_found: true,
        wsl_version: Some(info.version),
        interop_disabled_in_conf,
        interop_runtime_blocked,
        bwrap_installed,
        ready,
        issues,
    })
}

/// Hardens an existing WSL2 distro (or installs a base Debian/Ubuntu distro when missing):
/// installs `bubblewrap`, writes `[interop] enabled=false` into `/etc/wsl.conf`, restarts the distro, and verifies.
pub async fn setup_wsl_sandbox(distro: &str, base_distro: Option<&str>) -> Result<WslCheckReport> {
    let target = distro.trim();
    if target.is_empty()
        || !target
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
    {
        bail!("Invalid WSL distro name: {distro}");
    }
    let distros = list_wsl_distros().await?;
    let mut actual_distro = target.to_string();
    if !distros.iter().any(|d| d.name.eq_ignore_ascii_case(target)) {
        let base = base_distro.unwrap_or("Debian");
        step(&format!(
            "WSL distro '{target}' not found; installing base distro '{base}' via wsl --install --no-launch..."
        ));
        let inst = run_wsl(&["--install", "-d", base, "--no-launch"]).await?;
        if !inst.status.success() {
            bail!(
                "Failed to install WSL distro '{base}': {}{}",
                decode_wsl_output(&inst.stdout).trim(),
                decode_wsl_output(&inst.stderr).trim()
            );
        }
        actual_distro = base.to_string();
    }

    step(&format!("Installing bubblewrap and hardening /etc/wsl.conf in '{actual_distro}'..."));
    let harden_script = concat!(
        "set -eu; ",
        "if ! command -v bwrap >/dev/null 2>&1; then ",
        "  if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq bubblewrap; ",
        "  elif command -v apk >/dev/null 2>&1; then apk add --no-cache bubblewrap; ",
        "  elif command -v dnf >/dev/null 2>&1; then dnf install -y -q bubblewrap; ",
        "  elif command -v pacman >/dev/null 2>&1; then pacman -Sy --noconfirm bubblewrap; ",
        "  else echo 'No supported package manager to install bubblewrap' >&2; exit 1; fi; ",
        "fi; ",
        "touch /etc/wsl.conf; ",
        "if grep -qi '^\\[interop\\]' /etc/wsl.conf; then ",
        "  awk 'BEGIN{s=0;done=0} /^\\[/{if(s&&!done){print \"enabled=false\";print \"appendWindowsPath=false\";done=1} s=(tolower($0)==\"[interop]\"); print; next} s && /^[[:space:]]*(enabled|appendWindowsPath)[[:space:]]*=/{next} {print} END{if(s&&!done){print \"enabled=false\";print \"appendWindowsPath=false\"}}' /etc/wsl.conf > /tmp/wsl.conf.new && mv /tmp/wsl.conf.new /etc/wsl.conf; ",
        "else ",
        "  printf '\\n[interop]\\nenabled=false\\nappendWindowsPath=false\\n' >> /etc/wsl.conf; ",
        "fi"
    );
    let out = run_wsl(&["-d", &actual_distro, "-u", "root", "--", "sh", "-c", harden_script]).await?;
    if !out.status.success() {
        bail!(
            "Failed to harden WSL distro '{actual_distro}': {}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    }

    step(&format!("Restarting '{actual_distro}' so [interop] enabled=false takes effect..."));
    let _ = run_wsl(&["--terminate", &actual_distro]).await;
    tokio::time::sleep(Duration::from_secs(1)).await;

    let report = check_wsl_sandbox(&actual_distro).await?;
    if !report.ready {
        bail!("WSL sandbox setup incomplete: {}", report.issues.join("; "));
    }
    step(&format!("WSL2 + bubblewrap sandbox '{actual_distro}' is ready."));
    Ok(report)
}

async fn ensure_wsl_ready(cfg: &SandboxConfig) -> Result<()> {
    let mut report = check_wsl_sandbox(&cfg.wsl_distro).await?;
    if report.distro_found
        && report.wsl_version == Some(2)
        && report.interop_disabled_in_conf
        && !report.interop_runtime_blocked
    {
        step(&format!(
            "  Restarting WSL distro '{}' to apply [interop] enabled=false...",
            cfg.wsl_distro
        ));
        let _ = run_wsl(&["--terminate", &cfg.wsl_distro]).await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        report = check_wsl_sandbox(&cfg.wsl_distro).await?;
    }
    if !report.ready {
        bail!(
            "WSL2 + bubblewrap sandbox '{}' is not ready:\n- {}",
            cfg.wsl_distro,
            report.issues.join("\n- ")
        );
    }
    step(&format!(
        "  WSL2 distro '{}' verified (WSL 2, interop disabled, bwrap installed).",
        report.distro
    ));
    Ok(())
}

/// Proof on every startup in WSL2 + bubblewrap mode:
/// /travail works, /mnt/c is hidden inside bwrap, Windows interop cannot run,
/// and network is completely disconnected when wslReseau=none.
async fn test_wsl_isolation(cfg: &SandboxConfig) -> Result<()> {
    fs::create_dir_all(&cfg.work_dir)?;
    fs::create_dir_all(Path::new(&cfg.outils).join("bin"))?;

    let unshare_net = cfg.effective_wsl_net() == "none";
    let probe_cmd = concat!(
        "test -d /travail && echo WORK_OK || echo WORK_FAIL; ",
        "test -e /mnt/c && echo MNT_LEAK || echo MNT_HIDDEN; ",
        "command -v powershell.exe >/dev/null 2>&1 && echo INTEROP_LEAK || echo INTEROP_HIDDEN; ",
        "if [ -e /proc/sys/fs/binfmt_misc/WSLInterop ] || [ -e /proc/sys/fs/binfmt_misc/WSLInterop-late ]; then echo BINFMT_LEAK; else echo BINFMT_HIDDEN; fi; ",
        "if timeout 3 sh -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null; then echo NET_OPEN; else echo NET_CLOSED; fi"
    );
    let args = build_wsl_bwrap_args(
        &cfg.wsl_distro,
        Path::new(&cfg.work_dir),
        "/travail",
        Some(Path::new(&cfg.outils)),
        unshare_net,
        probe_cmd,
    );
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = run_wsl(&arg_refs).await?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    for l in stdout.lines() {
        step(&format!("  {l}"));
    }
    if !out.status.success() {
        bail!(
            "bubblewrap isolation probe failed (exit {:?}): {}{}",
            out.status.code(),
            stdout.trim(),
            stderr.trim()
        );
    }
    if !stdout.lines().any(|l| l.trim() == "WORK_OK") {
        bail!("Sandbox working folder /travail is unreachable inside bubblewrap.");
    }
    if stdout.lines().any(|l| l.trim() == "MNT_LEAK") {
        bail!("Host /mnt/c is visible inside bubblewrap: aborting for safety.");
    }
    if stdout.lines().any(|l| l.trim() == "INTEROP_LEAK" || l.trim() == "BINFMT_LEAK") {
        bail!("Windows interop leaked inside bubblewrap: aborting for safety.");
    }
    if unshare_net && stdout.lines().any(|l| l.trim() == "NET_OPEN") {
        bail!("Network is reachable despite wslReseau=none (--unshare-net): aborting for safety.");
    }
    if !unshare_net {
        step("  WSL2 network mode is 'shared': outbound network enabled inside bubblewrap (no Docker bas-garde firewall).");
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinuxBwrapCheckReport {
    pub bwrap_bin: String,
    pub bwrap_installed: bool,
    pub unprivileged_ns_ok: bool,
    pub ready: bool,
    pub issues: Vec<String>,
}

/// Checks whether native Linux bubblewrap (`bwrap`) is installed and unprivileged user namespaces work.
pub async fn check_linux_bwrap_sandbox() -> Result<LinuxBwrapCheckReport> {
    let bin = bwrap_bin();
    let mut issues = Vec::new();
    let ver_out = Command::new(&bin).arg("--version").output().await;
    let bwrap_installed = ver_out.as_ref().is_ok_and(|o| o.status.success());
    if !bwrap_installed {
        issues.push(
            "bubblewrap (bwrap) is not installed (install with `sudo apt install bubblewrap` / `sudo dnf install bubblewrap` / `sudo pacman -S bubblewrap`)."
                .to_string(),
        );
        return Ok(LinuxBwrapCheckReport {
            bwrap_bin: bin,
            bwrap_installed: false,
            unprivileged_ns_ok: false,
            ready: false,
            issues,
        });
    }
    let probe = Command::new(&bin)
        .args(["--ro-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "--", "true"])
        .output()
        .await;
    let unprivileged_ns_ok = probe.as_ref().is_ok_and(|o| o.status.success());
    if !unprivileged_ns_ok {
        let err_detail = probe
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stderr).trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "namespace probe failed".to_string());
        issues.push(format!(
            "Unprivileged user namespaces failed in bwrap ({err_detail}). On Ubuntu 24.04+, check AppArmor profile or sysctl kernel.apparmor_restrict_unprivileged_userns."
        ));
    }
    let ready = bwrap_installed && unprivileged_ns_ok;
    Ok(LinuxBwrapCheckReport {
        bwrap_bin: bin,
        bwrap_installed,
        unprivileged_ns_ok,
        ready,
        issues,
    })
}

async fn ensure_linux_bwrap_ready() -> Result<()> {
    let report = check_linux_bwrap_sandbox().await?;
    if !report.ready {
        bail!(
            "Native Linux bubblewrap sandbox is not ready:\n- {}",
            report.issues.join("\n- ")
        );
    }
    step(&format!(
        "  Native Linux bubblewrap verified ({}).",
        report.bwrap_bin
    ));
    Ok(())
}

async fn test_linux_bwrap_isolation(cfg: &SandboxConfig) -> Result<()> {
    fs::create_dir_all(&cfg.work_dir)?;
    fs::create_dir_all(Path::new(&cfg.outils).join("bin"))?;

    let unshare_net = cfg.effective_wsl_net() == "none";
    let probe_cmd = concat!(
        "test -d /travail && echo WORK_OK || echo WORK_FAIL; ",
        "test \"$HOME\" = \"/home/sandbox\" && echo HOME_OK || echo HOME_LEAK; ",
        "if timeout 3 sh -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null; then echo NET_OPEN; else echo NET_CLOSED; fi"
    );
    let args = build_linux_bwrap_args(
        Path::new(&cfg.work_dir),
        "/travail",
        Some(Path::new(&cfg.outils)),
        unshare_net,
        &bwrap_bin(),
        probe_cmd,
    );
    let out = Command::new("sh").args(&args).output().await?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    for l in stdout.lines() {
        step(&format!("  {l}"));
    }
    if !out.status.success() {
        bail!(
            "bubblewrap isolation probe failed (exit {:?}): {}{}",
            out.status.code(),
            stdout.trim(),
            stderr.trim()
        );
    }
    if !stdout.lines().any(|l| l.trim() == "WORK_OK") {
        bail!("Sandbox working folder /travail is unreachable inside bubblewrap.");
    }
    if stdout.lines().any(|l| l.trim() == "HOME_LEAK") {
        bail!("Host HOME leaked inside bubblewrap: aborting for safety.");
    }
    if unshare_net && stdout.lines().any(|l| l.trim() == "NET_OPEN") {
        bail!("Network is reachable despite wslReseau=none (--unshare-net): aborting for safety.");
    }
    if !unshare_net {
        step("  bubblewrap network mode is 'shared': outbound network enabled inside sandbox.");
    }
    Ok(())
}

/// Proof on every startup: Internet works, no forbidden target responds (unless local network is explicitly allowed).
async fn test_isolation(cfg: &SandboxConfig) -> Result<()> {
    let mut script = String::from(
        r#"probe(){ timeout 5 bash -c "</dev/tcp/$1/$2" 2>/dev/null && echo "OPEN $1:$2" || echo "closed $1:$2"; }; probe google.com 443; "#,
    );
    if !cfg.allow_local_network {
        for t in forbidden_targets(cfg.port).await {
            if let Some((h, p)) = t.rsplit_once(':') {
                script.push_str(&format!("probe {h} {p}; "));
            }
        }
    }
    let res = run_docker(&["exec", &cfg.work_container, "bash", "-c", &script]).await?;
    for l in res.lines() {
        step(&format!("  {l}"));
    }
    if !res.lines().any(|l| l.starts_with("OPEN google.com:443")) {
        bail!("Internet is unreachable from inside the sandbox.");
    }
    if cfg.allow_local_network {
        step("  Local network access allowed (autoriserReseauLocal=true): LAN/Tailscale isolation check skipped.");
        return Ok(());
    }
    let leaks: Vec<&str> = res.lines().filter(|l| l.starts_with("OPEN") && !l.contains("google.com")).collect();
    if !leaks.is_empty() {
        remove_containers(cfg).await;
        bail!("the sandbox can reach the host network ({}): aborting for safety.", leaks.join(", "));
    }
    Ok(())
}

/// Drive sync via rclone bisync, only when configured; otherwise logs and skips.
async fn sync_drive(cfg: &SandboxConfig, direction: &str) -> Result<()> {
    let d = &cfg.drive;
    if d.distant.trim().is_empty() {
        step("  Drive sync not configured (config.json: drive.distant empty): skipping.");
        return Ok(());
    }
    let sv = PathBuf::from(&d.sauvegardes);
    let date = Local::now().format("%Y-%m-%d_%H-%M-%S").to_string();
    let mut args: Vec<String> = [
        "bisync", &cfg.work_dir, &d.distant, "--resilient", "--recover", "--max-lock", "15m",
        "--max-delete", &d.max_deletes.to_string(), "--drive-skip-gdocs", "--create-empty-src-dirs",
        "--exclude", "desktop.ini", "--exclude", "~$*", "--exclude", "*.tmp", "--exclude", "node_modules/**", "--exclude", ".rebound-worktrees/**",
        "--backup-dir1", &sv.join("local").join(&date).to_string_lossy(),
        "--backup-dir2", &format!("{}-sauvegardes/{date}", d.distant), "-v",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let marker = sv.join("premiere-synchro-faite");
    let first = !marker.is_file();
    if first {
        step("  First sync: --resync (one-time, never automatic afterwards).");
        args.push("--resync".into());
    }
    let out = Command::new("rclone")
        .args(&args)
        .output()
        .await
        .context("rclone not found while Drive sync is configured.")?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let tail: Vec<&str> = err.lines().rev().take(12).collect::<Vec<_>>().into_iter().rev().collect();
        let code = out.status.code().unwrap_or(-1);
        if first {
            bail!("initial Drive sync failed (exit code {code}): nothing deleted.\n{}", tail.join("\n"));
        }
        bail!(
            "Drive sync ({direction}) failed (exit code {code}). Do not re-run with --resync without reading the error: overwritten or deleted files are backed up in {}.\n{}",
            sv.display(),
            tail.join("\n")
        );
    }
    if first {
        fs::create_dir_all(&sv)?;
        fs::write(&marker, "")?;
    }
    step(&format!("  Drive sync ({direction}) done."));
    Ok(())
}

pub async fn start_sandbox(folder_override: Option<&str>) -> Result<String> {
    let res = start_inner(folder_override).await;
    if let Err(e) = &res {
        step(&format!("Startup failed: {e:#}. Click Stop to clean up."));
    }
    res
}

async fn start_inner(folder_override: Option<&str>) -> Result<String> {
    let base_cfg = load_sandbox_config()?;
    if read_box_state().is_some() && port_listening(base_cfg.port) {
        bail!("the sandbox appears to be already running (run stop first).");
    }
    let configured_dir = base_cfg.work_dir.clone();
    let effective_work_dir = if let Some(dir) = folder_override.filter(|s| !s.trim().is_empty()) {
        let p = PathBuf::from(expand_env_vars(dir));
        if !p.is_dir() {
            bail!("Folder not found: {}", p.display());
        }
        let raw = fs::canonicalize(&p).unwrap_or(p).to_string_lossy().into_owned();
        raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string()
    } else {
        base_cfg.work_dir.clone()
    };
    let (mut cfg, applied_overrides) =
        load_sandbox_config_for_project(Some(Path::new(&effective_work_dir)))?;
    cfg.work_dir = effective_work_dir;
    if !applied_overrides.is_empty() {
        step(&format!(
            "  Applied per-project sandbox overrides: {}",
            applied_overrides.join(", ")
        ));
    }
    // Drive sync only applies to the configured working folder (mirror deletes files).
    let synchro = same_dir(&cfg.work_dir, &configured_dir);

    step("== 1/5 Sync from Drive");
    if synchro {
        sync_drive(&cfg, "pull").await?;
    } else {
        step(&format!(
            "  Selected folder ({}): skipping Drive sync (reserved for configured working folder).",
            cfg.work_dir
        ));
    }
    step("== 1b Project tools (rokit.toml, pwsh) for /outils/bin");
    // Failure is reported without blocking startup: the box works, only those tools will be missing.
    match prepare_project_tools(Path::new(&cfg.work_dir), Path::new(&cfg.outils)).await {
        Ok(lines) => lines.iter().for_each(|l| step(&format!("  {l}"))),
        Err(e) => step(&format!("  Project tools not prepared: {e:#}")),
    }
    let wsl_mode = cfg.is_wsl_bwrap();
    let linux_bwrap_mode = cfg.is_linux_bwrap();
    if linux_bwrap_mode {
        step("== 2/5 Native Linux bubblewrap");
        ensure_linux_bwrap_ready().await?;
        step("== 3/5 Workspace & tools check");
        fs::create_dir_all(&cfg.work_dir)?;
        fs::create_dir_all(Path::new(&cfg.outils).join("bin"))?;
        step(&format!(
            "  Native Linux bubblewrap mode (no Docker, network={}).",
            cfg.effective_wsl_net()
        ));
        step("== 4/5 Isolation proof (bubblewrap)");
        test_linux_bwrap_isolation(&cfg).await?;
    } else if wsl_mode {
        step(&format!("== 2/5 WSL2 + bubblewrap ({})", cfg.wsl_distro));
        ensure_wsl_ready(&cfg).await?;
        step("== 3/5 Workspace & tools check");
        fs::create_dir_all(&cfg.work_dir)?;
        fs::create_dir_all(Path::new(&cfg.outils).join("bin"))?;
        step(&format!(
            "  Lightweight WSL2+bwrap mode (no Docker Desktop, network={}).",
            cfg.effective_wsl_net()
        ));
        step("== 4/5 Isolation proof (bubblewrap)");
        test_wsl_isolation(&cfg).await?;
    } else {
        step("== 2/5 Docker");
        ensure_docker_engine().await?;
        step("== 3/5 Sandbox and network guard");
        start_containers(&cfg).await?;
        step("== 4/5 Isolation proof");
        test_isolation(&cfg).await?;
    }
    step("== 5/5 rebound-mcp + Funnel");

    let tmp = std::env::temp_dir();
    let exe = std::env::current_exe()?;
    let mut cmd = Command::new(&exe);
    cmd.args([
        "serve", &cfg.work_dir, "--port", &cfg.port.to_string(),
        "--funnel", "--enable-shell", "--no-open",
    ])
    .stdin(Stdio::null())
    .stdout(fs::File::create(tmp.join("easy-mcp-bac.log"))?)
    .stderr(fs::File::create(tmp.join("easy-mcp-bac.err"))?);
    if linux_bwrap_mode {
        cmd.env("EASY_MCP_SANDBOX_ENGINE", "bwrap")
            .env("EASY_MCP_SANDBOX_WSL_NET", cfg.effective_wsl_net())
            .env("EASY_MCP_SANDBOX_TOOLS_DIR", &cfg.outils);
    } else if wsl_mode {
        cmd.env("EASY_MCP_SANDBOX_ENGINE", "wsl-bwrap")
            .env("EASY_MCP_SANDBOX", &cfg.wsl_distro)
            .env("EASY_MCP_SANDBOX_WSL_NET", cfg.effective_wsl_net())
            .env("EASY_MCP_SANDBOX_TOOLS_DIR", &cfg.outils);
    } else {
        cmd.env("EASY_MCP_SANDBOX_ENGINE", "docker")
            .env("EASY_MCP_SANDBOX", &cfg.work_container);
    }
    if cfg.allow_local_network {
        cmd.env("EASY_MCP_ALLOW_PRIVATE_NET", "1");
    }
    if cfg.worktree_per_session {
        cmd.env("EASY_MCP_WORKTREE_ISOLATION", "1");
    }
    let child = cmd.spawn()?;

    let pid = child.id().unwrap_or(0);
    let state_json = json!({
        "easyMcpPid": pid,
        "allumeLe": Local::now().format("%Y-%m-%dT%H:%M:%S").to_string(),
        "dossier": cfg.work_dir,
        "synchro": synchro,
        "moteur": if linux_bwrap_mode { "bwrap" } else if wsl_mode { "wsl-bwrap" } else { "docker" },
        "wslDistro": if wsl_mode { cfg.wsl_distro.clone() } else { String::new() },
    });
    write_atomic(
        &sandbox_state_file(),
        serde_json::to_string_pretty(&state_json)?.as_bytes(),
        false,
    )?;

    for _ in 0..30 {
        tokio::time::sleep(Duration::from_secs(1)).await;
        if port_listening(cfg.port) {
            if let Some(link) = get_funnel_mcp_link_for_port(Some(cfg.port)) {
                copy_to_clipboard(&link);
                step("Sandbox running. MCP link copied to clipboard.");
                return Ok(link);
            }
        }
    }
    bail!(
        "Funnel or rebound-mcp did not start (run \"tailscale funnel status\" to inspect; server log: {}).",
        tmp.join("easy-mcp-bac.err").display()
    )
}

pub async fn stop_sandbox(keep_docker: bool) -> Result<()> {
    let cfg = load_sandbox_config()?;
    step("== 1/5 Funnel");
    crate::tunnel::stop_funnel_for_local_port(cfg.port).await;

    step("== 2/5 rebound-mcp");
    let state = read_box_state();
    let mut pids: Vec<u32> = state.as_ref().and_then(|s| s.easy_mcp_pid).into_iter().collect();
    pids.extend(listening_pid(cfg.port));
    pids.dedup();
    for pid in pids {
        kill_process_tree(pid);
    }

    let running_linux_bwrap = state
        .as_ref()
        .map(|s| s.moteur.eq_ignore_ascii_case("bwrap"))
        .unwrap_or_else(|| cfg.is_linux_bwrap());
    let running_wsl = state
        .as_ref()
        .map(|s| s.moteur.eq_ignore_ascii_case("wsl-bwrap"))
        .unwrap_or_else(|| cfg.is_wsl_bwrap());
    let target_wsl_distro = state
        .as_ref()
        .map(|s| s.wsl_distro.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&cfg.wsl_distro);

    let mut engine_up = false;
    if running_linux_bwrap {
        step("== 3/5 Native Linux bubblewrap (ephemeral per-command namespaces already exited)");
    } else if running_wsl {
        step(&format!("== 3/5 Terminate WSL2 sandbox distro ({target_wsl_distro})"));
        let _ = run_wsl(&["--terminate", target_wsl_distro]).await;
    } else {
        step("== 3/5 Sandbox and guard");
        engine_up = docker_ok().await;
        if engine_up {
            remove_containers(&cfg).await;
        }
    }

    step("== 4/5 Sync to Drive");
    match &state {
        Some(s) if !s.synchro => step(&format!(
            "  Skipping sync: shared folder ({}) is not the configured working folder.",
            s.dossier
        )),
        _ => {
            if let Err(e) = sync_drive(&cfg, "push").await {
                step(&format!("  Sync skipped: {e:#} (your files remain in the working folder)"));
            }
        }
    }

    let mut keep = keep_docker || running_wsl || running_linux_bwrap;
    if running_linux_bwrap {
        step("== 5/5 Native bubblewrap cleanup (Docker untouched)");
    } else if running_wsl {
        step("== 5/5 WSL2 cleanup (Docker untouched)");
        step(&format!("  WSL2 distro '{target_wsl_distro}' terminated without touching Docker Desktop."));
    } else {
        step("== 5/5 Docker cleanup");
        if !keep && engine_up {
            let names = run_docker(&["ps", "--format", "{{.Names}}"]).await.unwrap_or_default();
            let others: Vec<&str> = names
                .lines()
                .map(str::trim)
                .filter(|n| !n.is_empty() && *n != cfg.work_container && *n != cfg.guard_container)
                .collect();
            if !others.is_empty() {
                keep = true;
                step(&format!("  Keeping Docker running: other containers are active ({}).", others.join(", ")));
            }
        }
        if !keep {
            #[cfg(target_os = "windows")]
            {
                let _ = Command::new("taskkill")
                    .args(["/F", "/IM", "Docker Desktop.exe", "/IM", "com.docker.backend.exe", "/IM", "com.docker.build.exe", "/IM", "docker-sandbox.exe"])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .await;
                tokio::time::sleep(Duration::from_secs(2)).await;
                let _ = Command::new("wsl.exe").arg("--shutdown").stdout(Stdio::null()).stderr(Stdio::null()).status().await;
            }
            #[cfg(target_os = "macos")]
            {
                let _ = Command::new(docker_bin()).args(["desktop", "stop"]).stdout(Stdio::null()).stderr(Stdio::null()).status().await;
            }
            #[cfg(target_os = "linux")]
            {
                // On Linux, dockerd is a lightweight system daemon; leave it running.
                step("  Sandbox containers removed (system dockerd left running).");
            }
        }
    }
    let _ = fs::remove_file(sandbox_state_file());

    step("== Verification");
    tokio::time::sleep(Duration::from_secs(2)).await;
    let mut problems: Vec<String> = Vec::new();
    if port_listening(cfg.port) {
        problems.push(format!("port {} still open", cfg.port));
    }
    let funnel_status = cmd_stdout(&tailscale_bin(), &["funnel", "status"]).await;
    if crate::tunnel::funnel_route_active(&funnel_status, cfg.port, None) {
        problems.push("Funnel still active".into());
    }
    #[cfg(target_os = "windows")]
    if !keep {
        let mut sys = sysinfo::System::new();
        sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
        let watched = ["docker desktop", "com.docker.backend", "docker-sandbox", "vmmem", "vmmemwsl"];
        let mut left: Vec<String> = sys
            .processes()
            .values()
            .map(|p| p.name().to_string_lossy().to_lowercase().trim_end_matches(".exe").to_string())
            .filter(|n| watched.contains(&n.as_str()))
            .collect();
        left.sort();
        left.dedup();
        if !left.is_empty() {
            problems.push(format!("still running: {}", left.join(", ")));
        }
    }
    if !problems.is_empty() {
        bail!("Something is still running: {}.", problems.join("; "));
    }
    step("Everything is stopped.");
    Ok(())
}

pub fn get_funnel_mcp_link() -> Option<String> {
    get_funnel_mcp_link_for_port(None)
}

pub fn get_funnel_mcp_link_for_port(target_port: Option<u16>) -> Option<String> {
    let out = std::process::Command::new(tailscale_bin())
        .args(["funnel", "status"])
        .output()
        .ok()?;
    let txt = String::from_utf8_lossy(&out.stdout);
    let host_re = regex::Regex::new(r"https://([^/\s:]+\.ts\.net)").ok()?;
    let host = host_re.captures(&txt)?.get(1)?.as_str();
    let routes = crate::tunnel::parse_funnel_routes(&txt);
    let chosen = target_port
        .and_then(|tp| routes.iter().find(|(_, _, lp)| *lp == tp))
        .or_else(|| routes.iter().find(|(_, m, _)| m == "/"))
        .or_else(|| routes.first());
    let base = match chosen {
        Some((pub_p, mount, _)) => {
            let port_part = if *pub_p == 443 {
                String::new()
            } else {
                format!(":{pub_p}")
            };
            let mount_part = if mount.is_empty() || mount == "/" {
                String::new()
            } else {
                mount.trim_end_matches('/').to_string()
            };
            format!("https://{host}{port_part}{mount_part}")
        }
        None => format!("https://{host}"),
    };
    let token = load_or_create_token(None, false);
    Some(format!("{base}/mcp/{token}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_dir_ignores_trailing_separator_and_case() {
        let d = std::env::temp_dir();
        let s = d.to_string_lossy().into_owned();
        assert!(same_dir(&s, &format!("{s}{}", std::path::MAIN_SEPARATOR)));
        if cfg!(target_os = "windows") {
            assert!(same_dir(&s.to_uppercase(), &s));
        }
        assert!(!same_dir(&s, &d.join("easy-mcp-nope").to_string_lossy()));
    }

    #[test]
    fn wsl_conf_interop_parser_handles_sections_comments_and_case() {
        assert!(!wsl_conf_disables_interop(""));
        assert!(!wsl_conf_disables_interop("[automount]\nenabled = false\n"));
        assert!(!wsl_conf_disables_interop("[interop]\n# enabled = false\nenabled = true\n"));
        assert!(wsl_conf_disables_interop("[interop]\nenabled = false\n"));
        assert!(wsl_conf_disables_interop(
            "[boot]\nsystemd=true\n[Interop]\n  Enabled = False ; block host exe\n[automount]\nenabled=true\n"
        ));
        assert!(wsl_conf_disables_interop("[interop]\nenabled=0\n"));
        assert!(!wsl_conf_disables_interop("[interop]\nenabled=false\nenabled=true\n"));
    }

    #[test]
    fn parse_wsl_list_verbose_decodes_utf16le_and_utf8() {
        let sample = "  NAME              STATE           VERSION\r\n* docker-desktop    Stopped         2\r\n  rebound-sandbox   Running         2\r\n  LegacyDistro      Stopped         1\r\n";
        let mut utf16 = vec![0xFFu8, 0xFE];
        for cu in sample.encode_utf16() {
            utf16.extend_from_slice(&cu.to_le_bytes());
        }
        let parsed = parse_wsl_list_verbose(&utf16);
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].name, "docker-desktop");
        assert!(parsed[0].is_default);
        assert_eq!(parsed[0].version, 2);
        assert_eq!(parsed[1].name, "rebound-sandbox");
        assert!(!parsed[1].is_default);
        assert_eq!(parsed[1].state, "Running");
        assert_eq!(parsed[2].name, "LegacyDistro");
        assert_eq!(parsed[2].version, 1);

        let parsed_utf8 = parse_wsl_list_verbose(sample.as_bytes());
        assert_eq!(parsed_utf8, parsed);
    }

    #[test]
    fn sandbox_config_defaults_and_wsl_engine_modes() {
        let def: SandboxConfig = serde_json::from_str("{}").unwrap();
        assert_eq!(def.moteur, "docker");
        assert!(!def.is_wsl_bwrap());
        assert_eq!(def.wsl_distro, "rebound-sandbox");
        assert_eq!(def.effective_wsl_net(), "none");

        let wsl_cfg: SandboxConfig = serde_json::from_str(
            r#"{"moteur":"wsl-bwrap","wslDistro":"Debian","wslReseau":"none"}"#,
        )
        .unwrap();
        assert!(wsl_cfg.is_wsl_bwrap());
        assert_eq!(wsl_cfg.wsl_distro, "Debian");
        assert_eq!(wsl_cfg.effective_wsl_net(), "none");

        let wsl_shared: SandboxConfig = serde_json::from_str(
            r#"{"moteur":"wsl-bwrap","wslReseau":"shared"}"#,
        )
        .unwrap();
        assert_eq!(wsl_shared.effective_wsl_net(), "shared");

        let bwrap_cfg: SandboxConfig = serde_json::from_str(
            r#"{"moteur":"bwrap","wslReseau":"none"}"#,
        )
        .unwrap();
        assert!(bwrap_cfg.is_linux_bwrap());
        assert!(!bwrap_cfg.is_wsl_bwrap());
        assert_eq!(bwrap_cfg.effective_wsl_net(), "none");
    }

    #[test]
    fn apply_sandbox_overrides_merges_allowed_keys_only() {
        let mut base: serde_json::Map<String, Value> = serde_json::from_value(json!({
            "moteur": "docker",
            "image": "node:22-bookworm",
            "cpus": 4,
            "memoire": "6g",
            "port": 9494,
            "worktreeParSeance": false
        }))
        .unwrap();
        let ov: serde_json::Map<String, Value> = serde_json::from_value(json!({
            "moteur": "wsl-bwrap",
            "wslDistro": "Debian",
            "cpus": 2,
            "worktreeParSeance": true,
            "port": 1234,
            "dossierTravail": "C:/evil"
        }))
        .unwrap();
        let applied = apply_sandbox_overrides(&mut base, &ov);
        assert_eq!(applied, vec!["cpus", "moteur", "worktreeParSeance", "wslDistro"]);
        let cfg: SandboxConfig = serde_json::from_value(Value::Object(base)).unwrap();
        assert!(cfg.is_wsl_bwrap());
        assert_eq!(cfg.wsl_distro, "Debian");
        assert_eq!(cfg.cpus, 2);
        assert!(cfg.worktree_per_session);
        assert_eq!(cfg.port, 9494);
    }
}
