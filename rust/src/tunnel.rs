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
    let mut g = state.lock().unwrap();
    if let Some(mut child) = g.child.take() {
        let _ = child.start_kill();
    }
    g.public_url.clear();
}

pub async fn start_tunnel(
    state: Arc<Mutex<TunnelState>>,
    mode: &str,
    port: u16,
    token: String,
) -> Result<()> {
    {
        let mut g = state.lock().unwrap();
        g.error.clear();
        g.mode = mode.to_string();
    }

    if mode == "none" {
        return Ok(());
    }

    if mode == "funnel" {
        let out = Command::new(tailscale_bin())
            .args(["funnel", "--bg", &port.to_string()])
            .output()
            .await;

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

        let dns = Command::new(tailscale_bin())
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
            .or_else(|| std::env::var("EASY_MCP_FUNNEL_HOST").ok())
            .unwrap_or_default();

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
        g.public_url = format!("https://{dns}");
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
                        tok: String| {
        tokio::spawn(async move {
            let handle_line = |line: &str| {
                if let Some(m) = re.find(line) {
                    let found = m.as_str();
                    if !found.starts_with("https://api.") {
                        let mut g = st.lock().unwrap();
                        if g.public_url.is_empty() {
                            g.public_url = found.to_string();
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

    spawn_reader(stdout, None, state.clone(), url_re.clone(), token.clone());
    spawn_reader(None, stderr, state, url_re, token);
    Ok(())
}
