//! Docker sandbox controller (port of bac-a-sable/allumer.ps1, eteindre.ps1 and boite.ps1):
//! Drive sync, project tools, Docker engine, network guard + work container, isolation proof,
//! Easy MCP + Funnel; stop undoes everything and verifies. Progress goes to stdout and the supervisor log.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use chrono::Local;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::process::Command;

use crate::config::{
    expand_env_vars, find_repo_root, load_or_create_token, sandbox_state_file, write_atomic,
};
use crate::platform::{copy_to_clipboard, kill_process_tree, listening_pid};
use crate::project_tools::prepare_project_tools;
use crate::supervisor::{append_supervisor_log, read_box_state};
use crate::tunnel::tailscale_bin;

const GUARD_IMAGE: &str = "easy-mcp-garde";

#[derive(Debug, Clone, Deserialize)]
pub struct SandboxConfig {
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
    #[serde(default)]
    pub drive: DriveConfig,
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

pub fn load_sandbox_config() -> Result<SandboxConfig> {
    let path = find_repo_root().join("bac-a-sable").join("config.json");
    let raw = fs::read_to_string(&path)
        .with_context(|| format!("Cannot read sandbox config: {}", path.display()))?;
    let mut cfg: SandboxConfig = serde_json::from_str(raw.trim_start_matches('\u{feff}'))?;
    cfg.work_dir = expand_env_vars(&cfg.work_dir);
    cfg.drive.sauvegardes = expand_env_vars(&cfg.drive.sauvegardes);
    // Linux project tools, mounted read-only at /outils; default: next to dossierTravail.
    if cfg.outils.trim().is_empty() {
        let parent = Path::new(&cfg.work_dir).parent().unwrap_or(Path::new("."));
        cfg.outils = parent.join("outils").to_string_lossy().into_owned();
    }
    cfg.outils = expand_env_vars(&cfg.outils);
    Ok(cfg)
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
    {
        let p = r"C:\Program Files\Docker\Docker\resources\bin\docker.exe";
        if Path::new(p).is_file() {
            return p.to_string();
        }
    }
    "docker".to_string()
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
        #[cfg(not(target_os = "windows"))]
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
    // Built every time: Docker's cache makes it instant, and a changed regles.sh is never left stale.
    let guard_dir = find_repo_root().join("bac-a-sable").join("garde");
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
    let cpus = cfg.cpus.to_string();
    let m_work = format!("{}:/travail", cfg.work_dir);
    let m_caches = format!("{}:/caches", cfg.caches_volume);
    let m_tools = format!("{}:/outils:ro", cfg.outils);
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

/// Proof on every startup: Internet works, no forbidden target responds. Otherwise shut down at once.
async fn test_isolation(cfg: &SandboxConfig) -> Result<()> {
    let mut script = String::from(
        r#"probe(){ timeout 5 bash -c "</dev/tcp/$1/$2" 2>/dev/null && echo "OPEN $1:$2" || echo "closed $1:$2"; }; probe google.com 443; "#,
    );
    for t in forbidden_targets(cfg.port).await {
        if let Some((h, p)) = t.rsplit_once(':') {
            script.push_str(&format!("probe {h} {p}; "));
        }
    }
    let res = run_docker(&["exec", &cfg.work_container, "bash", "-c", &script]).await?;
    for l in res.lines() {
        step(&format!("  {l}"));
    }
    if !res.lines().any(|l| l.starts_with("OPEN google.com:443")) {
        bail!("Internet is unreachable from inside the sandbox.");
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
        "--exclude", "desktop.ini", "--exclude", "~$*", "--exclude", "*.tmp", "--exclude", "node_modules/**",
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
    let mut cfg = load_sandbox_config()?;
    if read_box_state().is_some() && port_listening(cfg.port) {
        bail!("the sandbox appears to be already running (run stop first).");
    }
    let configured_dir = cfg.work_dir.clone();
    if let Some(dir) = folder_override.filter(|s| !s.trim().is_empty()) {
        let p = PathBuf::from(expand_env_vars(dir));
        if !p.is_dir() {
            bail!("Folder not found: {}", p.display());
        }
        let raw = fs::canonicalize(&p).unwrap_or(p).to_string_lossy().into_owned();
        cfg.work_dir = raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string();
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
    step("== 2/5 Docker");
    ensure_docker_engine().await?;
    step("== 3/5 Sandbox and network guard");
    start_containers(&cfg).await?;
    step("== 4/5 Isolation proof");
    test_isolation(&cfg).await?;
    step("== 5/5 rebound-mcp + Funnel");

    let tmp = std::env::temp_dir();
    let exe = std::env::current_exe()?;
    let child = Command::new(&exe)
        .args([
            "serve", &cfg.work_dir, "--port", &cfg.port.to_string(),
            "--funnel", "--enable-shell", "--no-open",
        ])
        .env("EASY_MCP_SANDBOX", &cfg.work_container)
        .stdin(Stdio::null())
        .stdout(fs::File::create(tmp.join("easy-mcp-bac.log"))?)
        .stderr(fs::File::create(tmp.join("easy-mcp-bac.err"))?)
        .spawn()?;

    let pid = child.id().unwrap_or(0);
    let state_json = json!({
        "easyMcpPid": pid,
        "allumeLe": Local::now().format("%Y-%m-%dT%H:%M:%S").to_string(),
        "dossier": cfg.work_dir,
        "synchro": synchro,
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

    step("== 3/5 Sandbox and guard");
    let engine_up = docker_ok().await;
    if engine_up {
        remove_containers(&cfg).await;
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

    step("== 5/5 Docker Desktop and WSL");
    let mut keep = keep_docker;
    if !keep && engine_up {
        let names = run_docker(&["ps", "--format", "{{.Names}}"]).await.unwrap_or_default();
        let others: Vec<&str> = names
            .lines()
            .map(str::trim)
            .filter(|n| !n.is_empty() && *n != cfg.work_container && *n != cfg.guard_container)
            .collect();
        if !others.is_empty() {
            keep = true;
            step(&format!("  Keeping Docker Desktop running: other containers are active ({}).", others.join(", ")));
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
        #[cfg(not(target_os = "windows"))]
        {
            let _ = Command::new(docker_bin()).args(["desktop", "stop"]).stdout(Stdio::null()).stderr(Stdio::null()).status().await;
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
}
