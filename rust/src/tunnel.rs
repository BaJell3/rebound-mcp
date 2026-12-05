use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use anyhow::{bail, Context, Result};
use regex::Regex;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};

use crate::config::easy_mcp_home;

const FUNNEL_LOCK_STALE_SECS: u64 = 20;
const FUNNEL_LOCK_WAIT_MS: u64 = 15_000;

fn tailscale_cmd_async() -> Command {
    let mut cmd = Command::new(tailscale_bin());
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

fn tailscale_cmd_sync() -> std::process::Command {
    let mut cmd = std::process::Command::new(tailscale_bin());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

/// Cross-process lock file serializing `tailscale funnel` mutations so concurrent
/// `rebound-mcp serve` startups never clobber each other's serve config.
struct FunnelLock {
    path: PathBuf,
    acquired: bool,
}

impl FunnelLock {
    fn try_create(path: &Path) -> Option<Self> {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        match fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(path)
        {
            Ok(mut f) => {
                let _ = writeln!(f, "pid={}", std::process::id());
                Some(Self {
                    path: path.to_path_buf(),
                    acquired: true,
                })
            }
            Err(_) => {
                if let Ok(meta) = fs::metadata(path) {
                    if let Ok(modified) = meta.modified() {
                        if SystemTime::now()
                            .duration_since(modified)
                            .unwrap_or_default()
                            > Duration::from_secs(FUNNEL_LOCK_STALE_SECS)
                        {
                            let _ = fs::remove_file(path);
                        }
                    }
                }
                None
            }
        }
    }

    fn acquire_sync_at(path: PathBuf, max_wait: Duration) -> Self {
        let start = Instant::now();
        loop {
            if let Some(lock) = Self::try_create(&path) {
                return lock;
            }
            if start.elapsed() >= max_wait {
                return Self {
                    path,
                    acquired: false,
                };
            }
            std::thread::sleep(Duration::from_millis(40));
        }
    }

    async fn acquire_async_at(path: PathBuf, max_wait: Duration) -> Self {
        let start = Instant::now();
        loop {
            if let Some(lock) = Self::try_create(&path) {
                return lock;
            }
            if start.elapsed() >= max_wait {
                return Self {
                    path,
                    acquired: false,
                };
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }

    fn acquire_sync() -> Self {
        Self::acquire_sync_at(
            easy_mcp_home().join("funnel.lock"),
            Duration::from_millis(FUNNEL_LOCK_WAIT_MS),
        )
    }

    async fn acquire_async() -> Self {
        Self::acquire_async_at(
            easy_mcp_home().join("funnel.lock"),
            Duration::from_millis(FUNNEL_LOCK_WAIT_MS),
        )
        .await
    }
}

impl Drop for FunnelLock {
    fn drop(&mut self) {
        if self.acquired {
            let _ = fs::remove_file(&self.path);
        }
    }
}

#[derive(Debug, Default)]
pub struct TunnelState {
    pub mode: String,
    pub public_url: String,
    pub error: String,
    pub child: Option<Child>,
    pub funnel_port: Option<u16>,
    pub funnel_path: Option<String>,
}

/// Tailscale CLI: checks standard OS install paths when present (GUI launchers often have a minimal PATH), else PATH.
pub fn tailscale_bin() -> String {
    #[cfg(target_os = "windows")]
    let extra: &[&str] = &[r"C:\Program Files\Tailscale\tailscale.exe"];
    #[cfg(target_os = "macos")]
    let extra: &[&str] = &[
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
    ];
    #[cfg(target_os = "linux")]
    let extra: &[&str] = &["/usr/bin/tailscale", "/usr/local/bin/tailscale"];
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    let extra: &[&str] = &[];

    for p in extra {
        if Path::new(p).is_file() {
            return (*p).to_string();
        }
    }
    crate::platform::resolve_command("tailscale", extra).unwrap_or_else(|| "tailscale".to_string())
}

pub fn cloudflared_path() -> PathBuf {
    let name = if cfg!(target_os = "windows") {
        "cloudflared.exe"
    } else {
        "cloudflared"
    };
    easy_mcp_home().join("bin").join(name)
}

#[cfg(target_os = "windows")]
fn verify_cloudflared(bin: &Path) -> Result<()> {
    let lit = bin.to_string_lossy().replace('\'', "''");
    let out = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &format!(
                "$s = Get-AuthenticodeSignature -LiteralPath '{lit}'; \"$($s.Status)|$($s.SignerCertificate.Subject)\""
            ),
        ])
        .output()
        .context("failed to verify cloudflared signature")?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let re = Regex::new(r#"^Valid\|.*O="?Cloudflare, Inc\."#).unwrap();
    if !re.is_match(&stdout) {
        bail!(
            "cloudflared rejected: invalid signature or not signed by Cloudflare ({stdout}) -- {}",
            bin.display()
        );
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn verify_cloudflared(bin: &Path) -> Result<()> {
    let verify = std::process::Command::new("codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(bin)
        .output();
    if let Ok(out) = verify {
        if !out.status.success() {
            bail!(
                "cloudflared rejected: invalid macOS code signature ({}) -- {}",
                String::from_utf8_lossy(&out.stderr).trim(),
                bin.display()
            );
        }
    }
    let info = std::process::Command::new("codesign")
        .args(["-dvv"])
        .arg(bin)
        .output();
    if let Ok(out) = info {
        let combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        if !combined.to_ascii_lowercase().contains("cloudflare") {
            bail!(
                "cloudflared rejected: not signed by Cloudflare -- {}",
                bin.display()
            );
        }
    }
    Ok(())
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
fn verify_cloudflared(bin: &Path) -> Result<()> {
    use std::io::Read;
    let mut f = fs::File::open(bin).context("cannot read cloudflared binary")?;
    let mut magic = [0u8; 4];
    f.read_exact(&mut magic)
        .context("cloudflared binary is truncated or unreadable")?;
    if magic != [0x7f, b'E', b'L', b'F'] {
        bail!(
            "cloudflared rejected: not a valid Linux ELF binary -- {}",
            bin.display()
        );
    }
    Ok(())
}

pub async fn ensure_cloudflared() -> Result<PathBuf> {
    let bin = cloudflared_path();
    if bin.is_file() {
        verify_cloudflared(&bin)?;
        return Ok(bin);
    }
    let asset = if cfg!(target_os = "windows") {
        "cloudflared-windows-amd64.exe"
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "cloudflared-darwin-arm64.tgz"
        } else {
            "cloudflared-darwin-amd64.tgz"
        }
    } else if cfg!(target_arch = "aarch64") {
        "cloudflared-linux-arm64"
    } else {
        "cloudflared-linux-amd64"
    };

    let url = format!("https://github.com/cloudflare/cloudflared/releases/latest/download/{asset}");
    if let Some(parent) = bin.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = bin.with_extension("tmp");
    let resp = reqwest::get(&url)
        .await
        .context("cloudflared download failed")?;
    if !resp.status().is_success() {
        bail!("cloudflared download failed: HTTP {}", resp.status());
    }
    let bytes = resp.bytes().await?;
    fs::write(&tmp, &bytes)?;

    if asset.ends_with(".tgz") {
        let dir = bin.parent().unwrap_or(Path::new("."));
        let status = std::process::Command::new("tar")
            .args(["-xzf", &tmp.to_string_lossy(), "-C", &dir.to_string_lossy()])
            .status()?;
        let _ = fs::remove_file(&tmp);
        if !status.success() {
            bail!("cloudflared extract failed");
        }
    } else {
        fs::rename(&tmp, &bin)?;
    }

    if let Err(e) = verify_cloudflared(&bin) {
        let _ = fs::remove_file(&bin);
        return Err(e);
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&bin, fs::Permissions::from_mode(0o755));
    }
    Ok(bin)
}

pub fn stop_tunnel(state: &Arc<Mutex<TunnelState>>) {
    let (funnel_port, funnel_path) = {
        let mut g = state.lock().unwrap();
        if let Some(mut child) = g.child.take() {
            let _ = child.start_kill();
        }
        g.public_url.clear();
        (g.funnel_port.take(), g.funnel_path.take())
    };
    if let (Some(fp), Some(path)) = (funnel_port, funnel_path) {
        let _lock = FunnelLock::acquire_sync();
        let https_flag = format!("--https={fp}");
        let path_flag = format!("--set-path={path}");
        let _ = tailscale_cmd_sync()
            .args(["funnel", &https_flag, &path_flag, "off"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

pub fn remove_funnel_path(slug: &str) {
    let clean = slug.trim().trim_matches('/');
    if clean.is_empty() {
        return;
    }
    let _lock = FunnelLock::acquire_sync();
    let path_flag = format!("--set-path=/{clean}");
    let _ = tailscale_cmd_sync()
        .args(["funnel", "--https=443", &path_flag, "off"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// Parse `tailscale funnel status` output into `(https_port, mount_path, local_port)` tuples.
pub fn parse_funnel_routes(status_text: &str) -> Vec<(u16, String, u16)> {
    let mut routes = Vec::new();
    let mut current_pub: Option<u16> = None;
    let url_port_re = Regex::new(r"^https://[^/\s:]+(?::(\d+))?").unwrap();
    let mount_re = Regex::new(r"^\|--\s+(\S+)\s+proxy\s+https?://(?:127\.0\.0\.1|localhost):(\d+)").unwrap();

    for line in status_text.lines() {
        let trimmed = line.trim();
        if let Some(caps) = url_port_re.captures(trimmed) {
            let p = caps
                .get(1)
                .and_then(|m| m.as_str().parse::<u16>().ok())
                .unwrap_or(443);
            current_pub = Some(p);
            continue;
        }
        if let Some(pub_p) = current_pub {
            if let Some(caps) = mount_re.captures(trimmed) {
                let mount = caps.get(1).map(|m| m.as_str().to_string()).unwrap_or_default();
                if let Some(lp) = caps.get(2).and_then(|m| m.as_str().parse::<u16>().ok()) {
                    routes.push((pub_p, mount, lp));
                }
            }
        }
    }
    routes
}

pub fn funnel_route_active(status_text: &str, local_port: u16, slug: Option<&str>) -> bool {
    let clean_slug = slug.map(|s| format!("/{}", s.trim().trim_matches('/')));
    parse_funnel_routes(status_text).into_iter().any(|(_, mount, lp)| {
        lp == local_port && match &clean_slug {
            Some(expected) => mount == *expected,
            None => mount == "/",
        }
    })
}

/// Stop only the Funnel route(s) targeting `local_port` so other instances and permanent path-slugs stay live.
pub async fn stop_funnel_for_local_port(local_port: u16) {
    let _lock = FunnelLock::acquire_async().await;
    let status_out = tailscale_cmd_async()
        .args(["funnel", "status"])
        .output()
        .await
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    let matching: Vec<(u16, String)> = parse_funnel_routes(&status_out)
        .into_iter()
        .filter(|(_, _, lp)| *lp == local_port)
        .map(|(pub_p, mount, _)| (pub_p, mount))
        .collect();
    if matching.is_empty() {
        return;
    }
    for (pub_p, mount) in matching {
        let https_flag = format!("--https={pub_p}");
        let mut args = vec!["funnel".to_string(), https_flag];
        if !mount.is_empty() && mount != "/" {
            args.push(format!("--set-path={mount}"));
        }
        args.push("off".to_string());
        let _ = tailscale_cmd_async()
            .args(&args)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
}

async fn query_funnel_status_text() -> String {
    tailscale_cmd_async()
        .args(["funnel", "status"])
        .output()
        .await
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default()
}

/// Ensure a path-mounted Funnel route exists for `(local_port, slug)` without disturbing other routes.
/// Serialized via `FunnelLock` and verified immediately with one automatic retry.
pub async fn ensure_funnel_path(local_port: u16, slug: &str) -> bool {
    let clean = slug.trim().trim_matches('/');
    if clean.is_empty() {
        return false;
    }
    let _lock = FunnelLock::acquire_async().await;
    let https_flag = "--https=443";
    let path_flag = format!("--set-path=/{clean}");
    let port_str = local_port.to_string();
    for attempt in 0..2 {
        let ok = tailscale_cmd_async()
            .args(["funnel", "--bg", https_flag, &path_flag, &port_str])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await
            .map(|s| s.success())
            .unwrap_or(false);
        if ok {
            let status_out = query_funnel_status_text().await;
            if funnel_route_active(&status_out, local_port, Some(clean)) {
                return true;
            }
        }
        if attempt == 0 {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }
    false
}

pub async fn tailscale_dns_name() -> Option<String> {
    tailscale_cmd_async()
        .args(["status", "--json"])
        .output()
        .await
        .ok()
        .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok())
        .and_then(|v| {
            v.pointer("/Self/DNSName")
                .and_then(|d| d.as_str())
                .map(|s| s.trim_end_matches('.').to_string())
        })
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("EASY_MCP_FUNNEL_HOST").ok().filter(|s| !s.is_empty()))
}

const FUNNEL_PORTS: &[u16] = &[443, 8443, 10000];

/// Pick an available public Tailscale Funnel port (443, 8443, or 10000) for `local_port`,
/// reusing an existing mapping for `local_port` when present and avoiding ports used by other instances.
pub fn pick_funnel_port(status_text: &str, local_port: u16) -> Result<u16> {
    let mut active: std::collections::HashMap<u16, Option<u16>> = std::collections::HashMap::new();
    let mut current_pub: Option<u16> = None;
    let url_port_re = Regex::new(r"^https://[^/\s:]+(?::(\d+))?").unwrap();
    let target_port_re = Regex::new(r"https?://(?:127\.0\.0\.1|localhost):(\d+)").unwrap();

    for line in status_text.lines() {
        let trimmed = line.trim();
        if let Some(caps) = url_port_re.captures(trimmed) {
            let p = caps
                .get(1)
                .and_then(|m| m.as_str().parse::<u16>().ok())
                .unwrap_or(443);
            current_pub = Some(p);
            active.entry(p).or_insert(None);
            continue;
        }
        if let Some(pub_p) = current_pub {
            if let Some(caps) = target_port_re.captures(trimmed) {
                if let Some(lp) = caps.get(1).and_then(|m| m.as_str().parse::<u16>().ok()) {
                    active.insert(pub_p, Some(lp));
                }
            }
        }
    }

    for &pub_p in FUNNEL_PORTS {
        if active.get(&pub_p).copied().flatten() == Some(local_port) {
            return Ok(pub_p);
        }
    }
    for &pub_p in FUNNEL_PORTS {
        if !active.contains_key(&pub_p) {
            return Ok(pub_p);
        }
    }
    bail!("All Tailscale Funnel ports (443, 8443, 10000) are already in use by other instances; stop one or switch to Cloudflare.")
}

pub async fn start_tunnel(
    state: Arc<Mutex<TunnelState>>,
    mode: &str,
    port: u16,
    token: String,
    path_slug: Option<String>,
    project_root: Option<&std::path::Path>,
) -> Result<()> {
    let clean_slug = path_slug
        .map(|s| s.trim().trim_matches('/').to_string())
        .filter(|s| !s.is_empty());

    {
        let mut g = state.lock().unwrap();
        g.error.clear();
        g.mode = mode.to_string();
    }

    if mode == "none" {
        return Ok(());
    }

    if mode == "funnel" {
        let _lock = FunnelLock::acquire_async().await;
        let preferred_port = std::env::var("EASY_MCP_FUNNEL_PORT")
            .ok()
            .or_else(|| {
                let cfg = match project_root {
                    Some(p) => crate::config::effective_config_for_project(p),
                    None => crate::config::load_config(),
                };
                cfg.get("portFunnel")
                    .and_then(|v| v.as_str().map(str::to_string).or_else(|| v.as_u64().map(|n| n.to_string())))
            })
            .and_then(|s| s.trim().parse::<u16>().ok())
            .filter(|p| FUNNEL_PORTS.contains(p));

        let funnel_port = if clean_slug.is_some() {
            // Path-mounted Funnel instances share port 443 without the 3-port limit.
            preferred_port.unwrap_or(443)
        } else if let Some(p) = preferred_port {
            p
        } else {
            let status_out = query_funnel_status_text().await;
            match pick_funnel_port(&status_out, port) {
                Ok(p) => p,
                Err(e) => {
                    state.lock().unwrap().error = e.to_string();
                    return Ok(());
                }
            }
        };
        let https_flag = format!("--https={funnel_port}");
        let mut args = vec!["funnel".to_string(), "--bg".to_string(), https_flag];
        if let Some(ref slug) = clean_slug {
            args.push(format!("--set-path=/{slug}"));
        }
        args.push(port.to_string());

        let mut funnel_problem = String::new();
        for attempt in 0..2 {
            let out = tailscale_cmd_async().args(&args).output().await;
            funnel_problem = match out {
                Ok(o) if o.status.success() => String::new(),
                Ok(o) => format!(
                    "tailscale funnel failed (exit {:?}): {}{}",
                    o.status.code(),
                    String::from_utf8_lossy(&o.stdout),
                    String::from_utf8_lossy(&o.stderr)
                ),
                Err(e) => format!("tailscale not found in PATH: {e}"),
            };
            if funnel_problem.is_empty() {
                if let Some(ref slug) = clean_slug {
                    let status_out = query_funnel_status_text().await;
                    if funnel_route_active(&status_out, port, Some(slug)) {
                        break;
                    }
                    if attempt == 0 {
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        continue;
                    }
                }
                break;
            }
            if attempt == 0 {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        }
        drop(_lock);

        let dns = tailscale_dns_name().await.unwrap_or_default();

        let mut g = state.lock().unwrap();
        if dns.is_empty() {
            g.error = "Tailscale not found or not signed in. Install: https://tailscale.com/download"
                .to_string();
            return Ok(());
        }
        if !funnel_problem.is_empty() {
            g.error = funnel_problem;
            return Ok(());
        }
        let base = if funnel_port == 443 {
            format!("https://{dns}")
        } else {
            format!("https://{dns}:{funnel_port}")
        };
        if let Some(ref slug) = clean_slug {
            g.funnel_port = Some(funnel_port);
            g.funnel_path = Some(format!("/{slug}"));
            g.public_url = format!("{base}/{slug}");
        } else {
            g.public_url = base;
        }
        println!("MCP link:  {}/mcp/{token}", g.public_url);
        return Ok(());
    }

    // Cloudflare quick tunnel
    let bin = ensure_cloudflared().await?;
    let mut child = Command::new(&bin)
        .args(["tunnel", "--url", &format!("http://127.0.0.1:{port}")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("failed to spawn cloudflared")?;

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    state.lock().unwrap().child = Some(child);

    let url_re = Regex::new(r"https://([a-z0-9-]+)\.trycloudflare\.com").unwrap();
    let spawn_reader = |stream: Option<tokio::process::ChildStdout>,
                        err_stream: Option<tokio::process::ChildStderr>,
                        st: Arc<Mutex<TunnelState>>,
                        re: Regex,
                        tok: String,
                        slug: Option<String>| {
        tokio::spawn(async move {
            let handle_line = |line: &str| {
                if let Some(m) = re.find(line) {
                    let found = m.as_str();
                    if !found.starts_with("https://api.") {
                        let mut g = st.lock().unwrap();
                        if g.public_url.is_empty() {
                            g.public_url = match slug {
                                Some(ref s) => format!("{found}/{s}"),
                                None => found.to_string(),
                            };
                            println!("MCP link:  {}/mcp/{tok}", g.public_url);
                        }
                    }
                }
            };
            if let Some(out) = stream {
                let mut lines = BufReader::new(out).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    handle_line(&l);
                }
            }
            if let Some(err) = err_stream {
                let mut lines = BufReader::new(err).lines();
                while let Ok(Some(l)) = lines.next_line().await {
                    handle_line(&l);
                }
            }
        });
    };

    spawn_reader(stdout, None, state.clone(), url_re.clone(), token.clone(), clean_slug.clone());
    spawn_reader(None, stderr, state, url_re, token, clean_slug);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn funnel_port_picks_free_or_reuses_same_local_port() {
        assert_eq!(pick_funnel_port("", 9494).unwrap(), 443);

        let one = "https://host.ts.net (Funnel on)\n|-- / proxy http://127.0.0.1:9494\n";
        assert_eq!(pick_funnel_port(one, 9494).unwrap(), 443);
        assert_eq!(pick_funnel_port(one, 9495).unwrap(), 8443);

        let two = format!("{one}\nhttps://host.ts.net:8443 (Funnel on)\n|-- / proxy http://127.0.0.1:9495\n");
        assert_eq!(pick_funnel_port(&two, 9496).unwrap(), 10000);

        let three = format!("{two}\nhttps://host.ts.net:10000 (Funnel on)\n|-- / proxy http://127.0.0.1:9496\n");
        assert!(pick_funnel_port(&three, 9497).is_err());
    }

    #[test]
    fn parses_routes_and_checks_specific_port_or_slug() {
        let sample = "https://host.ts.net (Funnel on)\n|-- /ipad2-deck proxy http://127.0.0.1:9501\n\nhttps://host.ts.net:8443 (Funnel on)\n|-- / proxy http://127.0.0.1:9494\n";
        let routes = parse_funnel_routes(sample);
        assert_eq!(routes.len(), 2);
        assert!(funnel_route_active(sample, 9494, None));
        assert!(!funnel_route_active(sample, 9495, None));
        assert!(funnel_route_active(sample, 9501, Some("ipad2-deck")));
        assert!(!funnel_route_active(sample, 9501, Some("other")));
    }

    #[test]
    fn funnel_lock_serializes_and_cleans_up_on_drop() {
        let dir = std::env::temp_dir().join(format!("easy-mcp-lock-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let lock_path = dir.join("funnel.lock");
        let _ = fs::remove_file(&lock_path);

        let first = FunnelLock::acquire_sync_at(lock_path.clone(), Duration::from_millis(200));
        assert!(first.acquired);
        assert!(lock_path.is_file());

        // While held, a short-timeout second attempt does not steal the lock
        let second = FunnelLock::acquire_sync_at(lock_path.clone(), Duration::from_millis(100));
        assert!(!second.acquired);

        drop(first);
        assert!(!lock_path.exists());

        // Once released, a new acquisition succeeds cleanly
        let third = FunnelLock::acquire_sync_at(lock_path.clone(), Duration::from_millis(200));
        assert!(third.acquired);
        drop(third);
        let _ = fs::remove_dir_all(&dir);
    }
}
