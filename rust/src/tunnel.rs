use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};

use anyhow::{bail, Context, Result};
use regex::Regex;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};

use crate::config::easy_mcp_home;

#[derive(Debug, Default)]
pub struct TunnelState {
    pub mode: String,
    pub public_url: String,
    pub error: String,
    pub child: Option<Child>,
    pub funnel_port: Option<u16>,
    pub funnel_path: Option<String>,
}

/// Tailscale CLI: the Windows installer path when present (a shortcut can start with a stale PATH), else PATH.
pub fn tailscale_bin() -> String {
    #[cfg(target_os = "windows")]
    {
        let p = r"C:\Program Files\Tailscale\tailscale.exe";
        if Path::new(p).is_file() {
            return p.to_string();
        }
    }
    "tailscale".to_string()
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

#[cfg(not(target_os = "windows"))]
fn verify_cloudflared(_bin: &Path) -> Result<()> {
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
        let https_flag = format!("--https={fp}");
        let path_flag = format!("--set-path={path}");
        let _ = std::process::Command::new(tailscale_bin())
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
    let path_flag = format!("--set-path=/{clean}");
    let _ = std::process::Command::new(tailscale_bin())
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
    let status_out = Command::new(tailscale_bin())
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
        let _ = Command::new(tailscale_bin())
            .args(&args)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
}

/// Ensure a path-mounted Funnel route exists for `(local_port, slug)` without disturbing other routes.
pub async fn ensure_funnel_path(local_port: u16, slug: &str) -> bool {
    let clean = slug.trim().trim_matches('/');
    if clean.is_empty() {
        return false;
    }
    let https_flag = "--https=443";
    let path_flag = format!("--set-path=/{clean}");
    Command::new(tailscale_bin())
        .args(["funnel", "--bg", https_flag, &path_flag, &local_port.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .map(|s| s.success())
        .unwrap_or(false)
}

pub async fn tailscale_dns_name() -> Option<String> {
    Command::new(tailscale_bin())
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
        let preferred_port = std::env::var("EASY_MCP_FUNNEL_PORT")
            .ok()
            .or_else(|| {
                crate::config::load_config()
                    .get("portFunnel")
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
            let status_out = Command::new(tailscale_bin())
                .args(["funnel", "status"])
                .output()
                .await
                .ok()
                .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
                .unwrap_or_default();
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

        let out = Command::new(tailscale_bin()).args(&args).output().await;

        let funnel_problem = match out {
            Ok(o) if o.status.success() => String::new(),
            Ok(o) => format!(
                "tailscale funnel failed (exit {:?}): {}{}",
                o.status.code(),
                String::from_utf8_lossy(&o.stdout),
                String::from_utf8_lossy(&o.stderr)
            ),
            Err(e) => format!("tailscale not found in PATH: {e}"),
        };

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
}
