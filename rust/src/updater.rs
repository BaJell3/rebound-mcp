//! GitHub Releases update checker and safe Windows/Unix self-updater.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::{easy_mcp_home, write_atomic, APP_VERSION};
use crate::security::safe_equal;

pub const GITHUB_REPO: &str = "aznan-triks/rebound-mcp";
const CACHE_TTL_SECS: i64 = 86_400;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub release_url: String,
    pub release_notes: String,
    pub asset_name: String,
    pub asset_url: String,
    pub checksum_url: String,
    pub checked_at: String,
    pub error: String,
}

fn cache_path() -> PathBuf {
    easy_mcp_home().join("update-check.json")
}

/// Parse dotted semver numbers (ignoring leading 'v' and any pre-release suffix).
pub fn parse_semver(v: &str) -> Option<(u64, u64, u64)> {
    let clean = v.trim().trim_start_matches(['v', 'V']);
    let core = clean.split(['-', '+']).next().unwrap_or(clean);
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn is_newer(latest: &str, current: &str) -> bool {
    match (parse_semver(latest), parse_semver(current)) {
        (Some(l), Some(c)) => l > c,
        _ => false,
    }
}

pub fn load_cached_update() -> Option<UpdateInfo> {
    let raw = fs::read_to_string(cache_path()).ok()?;
    let mut info: UpdateInfo = serde_json::from_str(&raw).ok()?;
    info.current_version = APP_VERSION.to_string();
    info.update_available = !info.latest_version.is_empty() && is_newer(&info.latest_version, APP_VERSION);
    Some(info)
}

fn save_cached_update(info: &UpdateInfo) {
    if let Ok(bytes) = serde_json::to_vec_pretty(info) {
        let _ = write_atomic(&cache_path(), &bytes, false);
    }
}

fn cache_is_fresh(info: &UpdateInfo) -> bool {
    if !info.error.is_empty() || info.checked_at.is_empty() {
        return false;
    }
    let Ok(ts) = DateTime::parse_from_rfc3339(&info.checked_at) else {
        return false;
    };
    let age = Utc::now().signed_duration_since(ts.with_timezone(&Utc)).num_seconds();
    (0..CACHE_TTL_SECS).contains(&age)
}

fn arch_matches(low_name: &str, arch: &str) -> bool {
    let has_arm = low_name.contains("arm64") || low_name.contains("aarch64");
    let has_x64 = low_name.contains("x64") || low_name.contains("x86_64") || low_name.contains("amd64");
    let has_universal = low_name.contains("universal");
    match arch {
        "aarch64" => has_arm || has_universal,
        "x86_64" => has_x64 || has_universal || (!has_arm && !has_x64),
        _ => !has_arm && !has_x64,
    }
}

fn pick_release_assets_for(assets: &[serde_json::Value], os: &str, arch: &str) -> (String, String, String) {
    let mut bin_candidate: Option<(String, String)> = None;
    let mut archive_candidate: Option<(String, String)> = None;
    let mut checksum_url = String::new();

    for a in assets {
        let name = a.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let url = a.get("browser_download_url").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if name.is_empty() || url.is_empty() {
            continue;
        }
        let low = name.to_ascii_lowercase();
        if low.contains("sha256") || low.contains("checksum") {
            if checksum_url.is_empty() {
                checksum_url = url.clone();
            }
            continue;
        }
        if !low.contains("rebound") && !low.contains("easy-mcp") {
            continue;
        }
        if !arch_matches(&low, arch) {
            continue;
        }
        match os {
            "windows" => {
                if low.ends_with(".exe") {
                    bin_candidate = Some((name, url));
                } else if low.ends_with(".zip") && (low.contains("win") || !low.contains("linux") && !low.contains("macos") && !low.contains("darwin")) {
                    if archive_candidate.is_none() {
                        archive_candidate = Some((name, url));
                    }
                }
            }
            "linux" => {
                if low.ends_with(".exe") || low.ends_with(".msi") || low.ends_with(".dmg") || low.ends_with(".pkg") {
                    continue;
                }
                if !low.contains("linux") {
                    continue;
                }
                if low.ends_with(".tar.gz") || low.ends_with(".tgz") || low.ends_with(".zip") {
                    if archive_candidate.is_none() {
                        archive_candidate = Some((name, url));
                    }
                } else if bin_candidate.is_none() {
                    bin_candidate = Some((name, url));
                }
            }
            "macos" => {
                if low.ends_with(".exe") || low.ends_with(".msi") {
                    continue;
                }
                if !low.contains("macos") && !low.contains("darwin") {
                    continue;
                }
                if low.ends_with(".tar.gz") || low.ends_with(".tgz") || low.ends_with(".zip") {
                    if archive_candidate.is_none() {
                        archive_candidate = Some((name, url));
                    }
                } else if !low.ends_with(".dmg") && !low.ends_with(".pkg") && bin_candidate.is_none() {
                    bin_candidate = Some((name, url));
                }
            }
            _ => {}
        }
    }

    if let Some((n, u)) = bin_candidate.or(archive_candidate) {
        (n, u, checksum_url)
    } else {
        (String::new(), String::new(), checksum_url)
    }
}

fn pick_release_assets(assets: &[serde_json::Value]) -> (String, String, String) {
    pick_release_assets_for(assets, std::env::consts::OS, std::env::consts::ARCH)
}

pub async fn check_for_update(client: &reqwest::Client, force: bool) -> UpdateInfo {
    if !force {
        if let Some(cached) = load_cached_update() {
            if cache_is_fresh(&cached) {
                return cached;
            }
        }
    }

    let mut info = UpdateInfo {
        current_version: APP_VERSION.to_string(),
        checked_at: Utc::now().to_rfc3339(),
        ..Default::default()
    };

    let url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases/latest");
    let resp = client
        .get(&url)
        .header("User-Agent", format!("rebound-mcp/{APP_VERSION}"))
        .header("Accept", "application/vnd.github+json")
        .timeout(Duration::from_secs(8))
        .send()
        .await;

    let resp = match resp {
        Ok(r) => r,
        Err(e) => {
            info.error = format!("GitHub unreachable: {e}");
            return info;
        }
    };

    if resp.status().as_u16() == 404 {
        info.latest_version = APP_VERSION.to_string();
        info.release_url = format!("https://github.com/{GITHUB_REPO}/releases");
        save_cached_update(&info);
        return info;
    }

    if !resp.status().is_success() {
        info.error = format!("GitHub API HTTP {}", resp.status().as_u16());
        return info;
    }

    let Ok(val) = resp.json::<serde_json::Value>().await else {
        info.error = "Invalid GitHub release payload".to_string();
        return info;
    };

    let tag = val.get("tag_name").and_then(|v| v.as_str()).unwrap_or("").trim();
    let latest = tag.trim_start_matches(['v', 'V']).to_string();
    info.latest_version = if latest.is_empty() { APP_VERSION.to_string() } else { latest.clone() };
    info.update_available = is_newer(&info.latest_version, APP_VERSION);
    info.release_url = val
        .get("html_url")
        .and_then(|v| v.as_str())
        .unwrap_or(&format!("https://github.com/{GITHUB_REPO}/releases"))
        .to_string();
    info.release_notes = val
        .get("body")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .take(1600)
        .collect();

    if let Some(assets) = val.get("assets").and_then(|v| v.as_array()) {
        let (aname, aurl, curl) = pick_release_assets(assets);
        info.asset_name = aname;
        info.asset_url = aurl;
        info.checksum_url = curl;
    }

    save_cached_update(&info);
    info
}

fn parse_expected_sha256(body: &str, asset_name: &str) -> Option<String> {
    let target = asset_name.to_ascii_lowercase();
    let mut bare_hashes: Vec<String> = Vec::new();
    let mut saw_named_entries = false;
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash_tok) = parts.next() else { continue };
        let clean_hash = hash_tok.trim_start_matches('*');
        if clean_hash.len() == 64 && clean_hash.chars().all(|c| c.is_ascii_hexdigit()) {
            let h = clean_hash.to_ascii_lowercase();
            let rest = trimmed[hash_tok.len()..].trim().trim_start_matches('*').to_ascii_lowercase();
            if rest.is_empty() {
                bare_hashes.push(h);
            } else {
                saw_named_entries = true;
                let file_only = rest.rsplit(['/', '\\']).next().unwrap_or(&rest);
                if file_only == target || rest == target {
                    return Some(h);
                }
            }
        }
    }
    if !saw_named_entries && bare_hashes.len() == 1 {
        return bare_hashes.into_iter().next();
    }
    None
}

fn find_binary_in_dir(dir: &Path) -> Option<PathBuf> {
    let mut fallback: Option<PathBuf> = None;
    for entry in walkdir::WalkDir::new(dir).max_depth(3).into_iter().flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("").to_ascii_lowercase();
        #[cfg(target_os = "windows")]
        if name == "easy-mcp.exe" || name == "rebound-mcp.exe" {
            return Some(p.to_path_buf());
        } else if name.ends_with(".exe") && fallback.is_none() {
            fallback = Some(p.to_path_buf());
        }
        #[cfg(not(target_os = "windows"))]
        if name == "easy-mcp" || name == "rebound-mcp" {
            return Some(p.to_path_buf());
        } else if (name.starts_with("rebound-mcp") || name.starts_with("easy-mcp"))
            && !name.ends_with(".txt")
            && !name.ends_with(".md")
            && fallback.is_none()
        {
            fallback = Some(p.to_path_buf());
        }
    }
    fallback
}

/// Download, verify SHA-256 (when checksum asset exists), replace current executable, and relaunch.
pub async fn install_update(client: &reqwest::Client, info: &UpdateInfo) -> Result<String> {
    if info.asset_url.is_empty() || info.asset_name.is_empty() {
        bail!("No downloadable binary asset found in GitHub release {}", info.latest_version);
    }
    let current_exe = std::env::current_exe().context("Cannot locate current executable")?;
    let exe_dir = current_exe.parent().unwrap_or(Path::new("."));
    let stage_dir = easy_mcp_home().join("update-stage");
    if stage_dir.exists() {
        let _ = fs::remove_dir_all(&stage_dir);
    }
    fs::create_dir_all(&stage_dir)?;

    let safe_asset_name = Path::new(&info.asset_name)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .context("Invalid release asset name")?
        .to_string();
    let dl_path = stage_dir.join(&safe_asset_name);
    let resp = client
        .get(&info.asset_url)
        .header("User-Agent", format!("rebound-mcp/{APP_VERSION}"))
        .timeout(Duration::from_secs(120))
        .send()
        .await
        .context("Download failed")?;
    if !resp.status().is_success() {
        let _ = fs::remove_dir_all(&stage_dir);
        bail!("Release asset download failed (HTTP {})", resp.status().as_u16());
    }
    let bytes = resp.bytes().await.context("Failed to read release asset bytes")?;
    fs::write(&dl_path, &bytes)?;

    if !info.checksum_url.is_empty() {
        let c_resp = client
            .get(&info.checksum_url)
            .header("User-Agent", format!("rebound-mcp/{APP_VERSION}"))
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .context("Failed to fetch SHA-256 checksum")?;
        if !c_resp.status().is_success() {
            let _ = fs::remove_dir_all(&stage_dir);
            bail!("SHA-256 checksum download failed (HTTP {})", c_resp.status().as_u16());
        }
        let c_text = c_resp.text().await.context("Failed to read SHA-256 checksum body")?;
        let Some(expected) = parse_expected_sha256(&c_text, &safe_asset_name) else {
            let _ = fs::remove_dir_all(&stage_dir);
            bail!("SHA-256 checksum entry missing for {safe_asset_name}");
        };
        let actual = hex::encode(Sha256::digest(&bytes));
        if !safe_equal(&actual, &expected) {
            let _ = fs::remove_dir_all(&stage_dir);
            bail!("SHA-256 checksum mismatch for {safe_asset_name}");
        }
    }

    let low_name = safe_asset_name.to_ascii_lowercase();
    let new_bin = if low_name.ends_with(".zip") || low_name.ends_with(".tar.gz") {
        let extract_dir = stage_dir.join("extracted");
        fs::create_dir_all(&extract_dir)?;
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            let status = if low_name.ends_with(".tar.gz") {
                std::process::Command::new("tar")
                    .args(["-xzf"])
                    .arg(&dl_path)
                    .arg("-C")
                    .arg(&extract_dir)
                    .creation_flags(0x0800_0000)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
            } else {
                std::process::Command::new("pwsh")
                    .args([
                        "-NoProfile",
                        "-Command",
                        &format!(
                            "Expand-Archive -LiteralPath '{}' -DestinationPath '{}' -Force",
                            dl_path.display().to_string().replace('\'', "''"),
                            extract_dir.display().to_string().replace('\'', "''")
                        ),
                    ])
                    .creation_flags(0x0800_0000)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
            };
            if !status.map(|s| s.success()).unwrap_or(false) {
                let _ = fs::remove_dir_all(&stage_dir);
                bail!("Failed to extract release archive");
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let status = if low_name.ends_with(".tar.gz") {
                std::process::Command::new("tar")
                    .args(["-xzf"])
                    .arg(&dl_path)
                    .arg("-C")
                    .arg(&extract_dir)
                    .status()
            } else {
                std::process::Command::new("unzip")
                    .args(["-o", "-q"])
                    .arg(&dl_path)
                    .arg("-d")
                    .arg(&extract_dir)
                    .status()
            };
            if !status.map(|s| s.success()).unwrap_or(false) {
                let _ = fs::remove_dir_all(&stage_dir);
                bail!("Failed to extract release archive");
            }
        }
        find_binary_in_dir(&extract_dir).context("No executable found inside release archive")?
    } else {
        dl_path.clone()
    };

    let staged_target = exe_dir.join(format!(".rebound-update-{}.tmp", std::process::id()));
    fs::copy(&new_bin, &staged_target).context("Cannot copy update next to executable")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&staged_target, fs::Permissions::from_mode(0o755))?;
    }

    let exe_name = current_exe
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("rebound-mcp");
    let backup = current_exe.with_file_name(format!("{exe_name}.old"));
    if backup.exists() {
        let _ = fs::remove_file(&backup);
    }
    if let Err(e) = fs::rename(&current_exe, &backup) {
        let _ = fs::remove_file(&staged_target);
        let _ = fs::remove_dir_all(&stage_dir);
        bail!("Cannot move running binary aside: {e}");
    }
    if let Err(e) = fs::rename(&staged_target, &current_exe) {
        let _ = fs::rename(&backup, &current_exe);
        let _ = fs::remove_file(&staged_target);
        let _ = fs::remove_dir_all(&stage_dir);
        bail!("Cannot install new binary: {e}");
    }
    let _ = fs::remove_dir_all(&stage_dir);

    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut relaunch = std::process::Command::new(&current_exe);
    relaunch
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        relaunch.creation_flags(0x0800_0000);
    }
    let _ = relaunch.spawn();

    Ok(info.latest_version.clone())
}

pub fn cleanup_old_binary() {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(name) = exe.file_name().and_then(|n| n.to_str()) {
            let old = exe.with_file_name(format!("{name}.old"));
            if old.is_file() {
                let _ = fs::remove_file(old);
            }
        }
        let legacy_old = exe.with_extension("exe.old");
        if legacy_old.is_file() {
            let _ = fs::remove_file(legacy_old);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_works() {
        assert!(is_newer("3.8.0", "3.7.1"));
        assert!(is_newer("v4.0.0", "3.9.9"));
        assert!(is_newer("3.7.2", "3.7.1"));
        assert!(!is_newer("3.7.1", "3.7.1"));
        assert!(!is_newer("3.6.9", "3.7.1"));
    }

    #[test]
    fn checksum_parser_matches_asset_or_single_line() {
        let sum = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  rebound-mcp-win-x64.exe\n";
        assert_eq!(
            parse_expected_sha256(sum, "rebound-mcp-win-x64.exe").as_deref(),
            Some("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
        );
        assert_eq!(parse_expected_sha256(sum, "other-asset.exe"), None);
        assert_eq!(
            parse_expected_sha256("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\n", "any.exe").as_deref(),
            Some("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
        );
    }

    #[test]
    fn release_asset_picker_matches_os_and_arch() {
        let assets = vec![
            serde_json::json!({"name": "rebound-mcp-windows-x64.exe", "browser_download_url": "u-win"}),
            serde_json::json!({"name": "rebound-mcp-linux-x64.tar.gz", "browser_download_url": "u-lin-x64"}),
            serde_json::json!({"name": "rebound-mcp-linux-arm64.tar.gz", "browser_download_url": "u-lin-arm64"}),
            serde_json::json!({"name": "rebound-mcp-macos-arm64.tar.gz", "browser_download_url": "u-mac-arm64"}),
            serde_json::json!({"name": "rebound-mcp-macos-x64.tar.gz", "browser_download_url": "u-mac-x64"}),
            serde_json::json!({"name": "SHA256SUMS.txt", "browser_download_url": "u-sha"}),
        ];
        assert_eq!(pick_release_assets_for(&assets, "windows", "x86_64"), ("rebound-mcp-windows-x64.exe".into(), "u-win".into(), "u-sha".into()));
        assert_eq!(pick_release_assets_for(&assets, "linux", "x86_64"), ("rebound-mcp-linux-x64.tar.gz".into(), "u-lin-x64".into(), "u-sha".into()));
        assert_eq!(pick_release_assets_for(&assets, "linux", "aarch64"), ("rebound-mcp-linux-arm64.tar.gz".into(), "u-lin-arm64".into(), "u-sha".into()));
        assert_eq!(pick_release_assets_for(&assets, "macos", "aarch64"), ("rebound-mcp-macos-arm64.tar.gz".into(), "u-mac-arm64".into(), "u-sha".into()));
        assert_eq!(pick_release_assets_for(&assets, "macos", "x86_64"), ("rebound-mcp-macos-x64.tar.gz".into(), "u-mac-x64".into(), "u-sha".into()));
    }
}
