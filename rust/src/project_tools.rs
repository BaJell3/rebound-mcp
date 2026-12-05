//! Prepares Linux project tools on the host for the sandbox (port of bac-a-sable/outils-projet.ps1):
//! the container sees them in /outils/bin on its PATH (mounted read-only). Downloads once: tools from
//! rokit.toml in the shared folder or its direct subfolders, plus pwsh. Same version already there = skipped.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde_json::{Map, Value};
use tokio::process::Command;

const USER_AGENT: &str = "easy-mcp-bac-a-sable";

fn client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder().user_agent(USER_AGENT).build()?)
}

async fn github_json(c: &reqwest::Client, url: &str) -> Result<Option<Value>> {
    let r = c
        .get(url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .with_context(|| format!("GitHub unreachable: {url}"))?;
    if r.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !r.status().is_success() {
        bail!("GitHub releases unreadable ({}): {url}", r.status());
    }
    Ok(Some(r.json().await?))
}

async fn release_for(c: &reqwest::Client, repo: &str, version: &str) -> Result<Value> {
    for tag in [format!("v{version}"), version.to_string()] {
        let url = format!("https://api.github.com/repos/{repo}/releases/tags/{tag}");
        if let Some(v) = github_json(c, &url).await? {
            return Ok(v);
        }
    }
    bail!("version {version} not found for {repo}")
}

/// Linux (glibc) archive for `arch` (`"x86_64"` or `"aarch64"`): skips musl/light/wrong-arch variants.
pub fn select_linux_asset_for(assets: &[Value], ext: &str, arch: &str) -> Result<(String, String)> {
    let want_arm = arch == "aarch64" || arch == "arm64";
    let skip_for_x64 = regex::Regex::new(r"aarch64|arm|i686|musl|light").unwrap();
    let skip_for_arm = regex::Regex::new(r"x86_64|x64|amd64|i686|armv7|armhf|musl|light").unwrap();
    let pref_x64 = regex::Regex::new(r"x86_64|x64|amd64").unwrap();
    let pref_arm = regex::Regex::new(r"aarch64|arm64").unwrap();
    let mut c: Vec<(String, String)> = assets
        .iter()
        .filter_map(|a| Some((a["name"].as_str()?.to_string(), a["browser_download_url"].as_str()?.to_string())))
        .filter(|(n, _)| {
            let l = n.to_lowercase();
            if !l.contains("linux") || !l.ends_with(ext) {
                return false;
            }
            if want_arm {
                pref_arm.is_match(&l) && !skip_for_arm.is_match(&l)
            } else {
                !skip_for_x64.is_match(&l)
            }
        })
        .collect();
    if want_arm {
        c.sort_by_key(|(n, _)| (!pref_arm.is_match(&n.to_lowercase()), n.len()));
    } else {
        c.sort_by_key(|(n, _)| (!pref_x64.is_match(&n.to_lowercase()), n.len()));
    }
    match c.into_iter().next() {
        Some(a) => Ok(a),
        None => {
            let names: Vec<&str> = assets.iter().filter_map(|a| a["name"].as_str()).collect();
            bail!("no Linux {arch} archive among: {}", names.join(", "))
        }
    }
}

/// Linux (glibc) archive matching the host CPU architecture (`x86_64` or `aarch64`).
pub fn select_linux_asset(assets: &[Value], ext: &str) -> Result<(String, String)> {
    select_linux_asset_for(assets, ext, std::env::consts::ARCH)
}

async fn save_archive(c: &reqwest::Client, cache: &Path, name: &str, url: &str) -> Result<PathBuf> {
    let f = cache.join(name);
    if !f.is_file() {
        let bytes = c.get(url).send().await?.error_for_status()?.bytes().await?;
        let part = cache.join(format!("{name}.part"));
        fs::write(&part, &bytes)?;
        fs::rename(&part, &f)?;
    }
    Ok(f)
}

async fn extract(archive: &Path, dest: &Path) -> Result<()> {
    fs::create_dir_all(dest)?;
    #[cfg(target_os = "windows")]
    let mut cmd = {
        // System32 tar (bsdtar) reads both .zip and .tar.gz.
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let mut c = Command::new(Path::new(&root).join("System32").join("tar.exe"));
        c.arg("-xf").arg(archive).arg("-C").arg(dest);
        c
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = if archive.extension().is_some_and(|e| e == "zip") {
        if crate::platform::command_exists("unzip") {
            let mut c = Command::new("unzip");
            c.arg("-q").arg("-o").arg(archive).arg("-d").arg(dest);
            c
        } else if crate::platform::command_exists("bsdtar") {
            let mut c = Command::new("bsdtar");
            c.arg("-xf").arg(archive).arg("-C").arg(dest);
            c
        } else {
            let mut c = Command::new("python3");
            c.args(["-m", "zipfile", "-e"]).arg(archive).arg(dest);
            c
        }
    } else {
        let mut c = Command::new("tar");
        c.arg("-xzf").arg(archive).arg("-C").arg(dest);
        c
    };
    let out = cmd.output().await.with_context(|| format!("cannot extract {}", archive.display()))?;
    if !out.status.success() {
        bail!("extraction failed for {}: {}", archive.display(), String::from_utf8_lossy(&out.stderr));
    }
    Ok(())
}

#[cfg(unix)]
fn make_executable(p: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(p, fs::Permissions::from_mode(0o755))?;
    Ok(())
}
#[cfg(not(unix))]
fn make_executable(_p: &Path) -> Result<()> {
    Ok(())
}

/// Reads `name = "owner/repo@version"` lines from rokit.toml in `folder` and its direct subfolders.
pub fn rokit_tools(folder: &Path) -> Vec<(String, String)> {
    let re = regex::Regex::new(r#"^\s*([\w.-]+)\s*=\s*"([\w.-]+/[\w.-]+)@([\w.+-]+)""#).unwrap();
    let mut tomls = vec![folder.join("rokit.toml")];
    if let Ok(rd) = fs::read_dir(folder) {
        tomls.extend(rd.flatten().filter(|e| e.path().is_dir()).map(|e| e.path().join("rokit.toml")));
    }
    let mut out: Vec<(String, String)> = Vec::new();
    for t in tomls.iter().filter(|t| t.is_file()) {
        for line in fs::read_to_string(t).unwrap_or_default().lines() {
            if let Some(m) = re.captures(line) {
                let spec = format!("{}@{}", &m[2], &m[3]);
                out.retain(|(n, _)| n != &m[1]);
                out.push((m[1].to_string(), spec));
            }
        }
    }
    out
}

/// Returns one line per tool; any failure is an error (the caller decides whether it blocks startup).
pub async fn prepare_project_tools(folder: &Path, target: &Path) -> Result<Vec<String>> {
    let bin = target.join("bin");
    let cache = target.join("cache");
    fs::create_dir_all(&bin)?;
    fs::create_dir_all(&cache)?;
    let manifest = target.join("outils.json");
    let mut done: Map<String, Value> = fs::read_to_string(&manifest)
        .ok()
        .and_then(|s| serde_json::from_str(s.trim_start_matches('\u{feff}')).ok())
        .unwrap_or_default();
    let c = client()?;
    let mut lines = Vec::new();

    for (name, spec) in rokit_tools(folder) {
        if done.get(&name).and_then(|v| v.as_str()) == Some(spec.as_str()) {
            lines.push(format!("{name} : already ready ({spec})"));
            continue;
        }
        let (repo, version) = spec.split_once('@').unwrap();
        let rel = release_for(&c, repo, version).await?;
        let (an, au) = select_linux_asset(rel["assets"].as_array().map(|v| v.as_slice()).unwrap_or(&[]), ".zip")?;
        let zip = save_archive(&c, &cache, &an, &au).await?;
        let tmp = cache.join(format!("x-{name}"));
        let _ = fs::remove_dir_all(&tmp);
        extract(&zip, &tmp).await?;
        let exes: Vec<PathBuf> = walkdir::WalkDir::new(&tmp)
            .into_iter()
            .flatten()
            .filter(|e| e.file_type().is_file())
            .map(|e| e.into_path())
            .filter(|p| p.extension().is_none_or(|x| x == "bin"))
            .collect();
        if exes.len() != 1 {
            bail!("{name} : unexpected archive ({} candidate files)", exes.len());
        }
        // Lowercase name: Linux is case-sensitive (StyLua -> stylua).
        let dest = bin.join(name.to_lowercase());
        fs::copy(&exes[0], &dest)?;
        make_executable(&dest)?;
        let _ = fs::remove_dir_all(&tmp);
        lines.push(format!("{name} : {spec} ready"));
        done.insert(name, Value::String(spec));
    }

    // pwsh: latest stable release, launched through a wrapper so its directory keeps its libraries.
    let ps = github_json(&c, "https://api.github.com/repos/PowerShell/PowerShell/releases/latest")
        .await?
        .context("PowerShell latest release not found")?;
    let tag = ps["tag_name"].as_str().unwrap_or_default().to_string();
    if done.get("pwsh").and_then(|v| v.as_str()) != Some(tag.as_str()) {
        let (an, au) = select_linux_asset(ps["assets"].as_array().map(|v| v.as_slice()).unwrap_or(&[]), ".tar.gz")?;
        let tgz = save_archive(&c, &cache, &an, &au).await?;
        let dest = target.join("pwsh");
        let _ = fs::remove_dir_all(&dest);
        extract(&tgz, &dest).await?;
        let wrapper = bin.join("pwsh");
        fs::write(&wrapper, "#!/bin/sh\nexec /outils/pwsh/pwsh \"$@\"\n")?;
        make_executable(&wrapper)?;
        lines.push(format!("pwsh : {tag} ready"));
        done.insert("pwsh".into(), Value::String(tag));
    } else {
        lines.push(format!("pwsh : already ready ({tag})"));
    }
    fs::write(&manifest, serde_json::to_string_pretty(&Value::Object(done))?)?;
    Ok(lines)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn picks_glibc_x64_and_arm64_assets() {
        let assets = vec![
            json!({"name": "tool-linux-aarch64.zip", "browser_download_url": "a"}),
            json!({"name": "tool-linux-musl-x86_64.zip", "browser_download_url": "b"}),
            json!({"name": "tool-Linux.zip", "browser_download_url": "c"}),
            json!({"name": "tool-linux-x86_64.zip", "browser_download_url": "d"}),
            json!({"name": "tool-windows-x86_64.zip", "browser_download_url": "e"}),
        ];
        assert_eq!(select_linux_asset_for(&assets, ".zip", "x86_64").unwrap().1, "d");
        assert!(select_linux_asset_for(&assets[..2], ".zip", "x86_64").is_err());
        assert_eq!(select_linux_asset_for(&assets, ".zip", "aarch64").unwrap().1, "a");
        assert!(select_linux_asset_for(&assets[1..], ".zip", "aarch64").is_err());
    }

    #[test]
    fn reads_rokit_lines() {
        let dir = std::env::temp_dir().join(format!("easy-mcp-rokit-{}", std::process::id()));
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("sub").join("rokit.toml"), "[tools]\nrojo = \"rojo-rbx/rojo@7.7.1\"\n# x = \"bad\"\n").unwrap();
        assert_eq!(rokit_tools(&dir), vec![("rojo".to_string(), "rojo-rbx/rojo@7.7.1".to_string())]);
        let _ = fs::remove_dir_all(&dir);
    }
}
