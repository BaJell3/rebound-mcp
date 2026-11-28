use std::collections::HashMap;
use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use anyhow::{bail, Result};
use regex::Regex;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

pub fn sha256_hex(s: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(s.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn safe_equal(a: &str, b: &str) -> bool {
    if a.is_empty() || a.len() != b.len() {
        return false;
    }
    a.as_bytes().ct_eq(b.as_bytes()).into()
}

pub fn is_secret_segment(segment: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r"(?i)^\.env|^\.netrc$|^\.npmrc$|^\.pypirc$|^id_(rsa|ed25519|ecdsa)|\.(pem|key|p12|pfx|kdbx)$|secret|credential|(^|[._-])tokens?(\.(json|txt)|$)|password|cookie",
        )
        .expect("valid secret regex")
    });
    re.is_match(segment)
}

pub fn is_secret_rel_path(rel: &str) -> bool {
    rel.split(['/', '\\']).any(is_secret_segment)
}

/// Lexical path normalization (resolves `.` and `..` without hitting the filesystem).
pub fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Canonicalizes `abs`, or the deepest existing ancestor if `abs` does not yet exist,
/// appending the remaining non-existent suffix.
pub fn realpath_or_ancestor(abs: &Path) -> PathBuf {
    let mut cur = abs.to_path_buf();
    let mut tail = Vec::new();
    loop {
        if let Ok(canon) = fs::canonicalize(&cur) {
            let mut result = canon;
            for part in tail.into_iter().rev() {
                result.push(part);
            }
            return result;
        }
        if let Some(name) = cur.file_name() {
            tail.push(name.to_os_string());
        }
        if !cur.pop() {
            return abs.to_path_buf();
        }
    }
}

pub fn resolve_in_project(project_root: &Path, input: &str, skip_jail: bool) -> Result<PathBuf> {
    if input.starts_with('@') {
        bail!("Read-only folder: {input} (the @ folders can be read, never written)");
    }
    let rel_input = if input.is_empty() { "." } else { input };
    let abs = normalize_lexical(&project_root.join(rel_input));
    if skip_jail {
        return Ok(abs);
    }
    jail_in(project_root, project_root, rel_input, input)
}

pub fn resolve_read(
    project_root: &Path,
    read_only_folders: &HashMap<String, PathBuf>,
    input: &str,
    skip_jail: bool,
) -> Result<PathBuf> {
    if let Some(rest) = input.strip_prefix('@') {
        let mut parts = rest.splitn(2, ['/', '\\']);
        let name = parts.next().unwrap_or("");
        let sub = parts.next().unwrap_or(".");
        if name.is_empty() {
            let known: Vec<String> = read_only_folders.keys().map(|k| format!("@{k}")).collect();
            bail!(
                "Read-only folders: {}",
                if known.is_empty() {
                    "none".to_string()
                } else {
                    known.join(", ")
                }
            );
        }
        let Some(root) = read_only_folders.get(name) else {
            let known: Vec<String> = read_only_folders.keys().map(|k| format!("@{k}")).collect();
            bail!(
                "Unknown read-only folder: @{name} (known: {})",
                if known.is_empty() {
                    "none".to_string()
                } else {
                    known.join(", ")
                }
            );
        };
        return jail_in(project_root, root, if sub.is_empty() { "." } else { sub }, input);
    }
    resolve_in_project(project_root, input, skip_jail)
}

pub fn jail_in(project_root: &Path, root_dir: &Path, rel_input: &str, shown: &str) -> Result<PathBuf> {
    let abs = normalize_lexical(&root_dir.join(rel_input));

    // Windows ADS (file::$DATA) — block cross-platform for NTFS safety, plus 8.3 short names (DIR~1) on Windows
    {
        // Without the `\\?\` prefix canonicalize adds, or its `C:` would count as a stream colon (same check as server.js).
        let s = crate::config::display_path(&abs);
        let lower = s.to_ascii_lowercase();
        if lower.contains("::$") || lower.contains("$data") {
            bail!("Path not allowed (stream or short name): {shown}");
        }
        #[cfg(target_os = "windows")]
        {
            if s.len() > 2 && s[2..].contains(':') {
                bail!("Path not allowed (stream or short name): {shown}");
            }
            static SHORT_RE: OnceLock<Regex> = OnceLock::new();
            let re = SHORT_RE.get_or_init(|| Regex::new(r"[\\/][^\\/]*~\d").unwrap());
            if re.is_match(&s) {
                bail!("Path not allowed (stream or short name): {shown}");
            }
        }
    }

    let is_lecture = root_dir != project_root;
    let canon_root = if is_lecture {
        root_dir.to_path_buf()
    } else {
        realpath_or_ancestor(project_root)
    };
    let abs_for_rel = if is_lecture {
        abs.clone()
    } else {
        let joined = canon_root.join(rel_input);
        normalize_lexical(&joined)
    };

    let Ok(rel) = abs_for_rel.strip_prefix(&canon_root) else {
        bail!("Path escapes project folder: {shown}");
    };

    if is_lecture {
        for comp in rel.components() {
            if let Component::Normal(seg) = comp {
                if is_secret_segment(&seg.to_string_lossy()) {
                    bail!("Secret file is never lent: {shown}");
                }
            }
        }
        let real = realpath_or_ancestor(&abs);
        let first_seg = rel.components().next().map(|c| root_dir.join(c.as_os_str()));
        let inside_root = real.starts_with(realpath_or_ancestor(root_dir));
        let inside_first = first_seg
            .map(|f| real.starts_with(realpath_or_ancestor(&f)))
            .unwrap_or(false);
        if !inside_root && !inside_first {
            bail!("Path escapes project folder (external link): {shown}");
        }
        return Ok(abs);
    }

    let real = realpath_or_ancestor(&abs_for_rel);
    if !real.starts_with(&canon_root) {
        bail!("Path escapes project folder: {shown}");
    }
    Ok(abs_for_rel)
}

/// Blocks writes to `.git` internals, `.gitmodules`, `.gitattributes`, or `git~1` when shell is disabled.
pub fn assert_not_git_internal(project_root: &Path, abs: &Path, disable_shell: bool) -> Result<()> {
    if !disable_shell {
        return Ok(());
    }
    let canon_root = realpath_or_ancestor(project_root);
    let canon_abs = realpath_or_ancestor(abs);
    let candidates = [
        canon_abs.strip_prefix(&canon_root).ok(),
        abs.strip_prefix(project_root).ok(),
    ];
    for rel in candidates.into_iter().flatten() {
        let norm = rel.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
        let segs: Vec<&str> = norm.split('/').collect();
        let has_git_short = segs
            .iter()
            .any(|s| s.starts_with("git~") && s.chars().nth(4).is_some_and(|c| c.is_ascii_digit()));
        if segs.contains(&".gitmodules")
            || segs.contains(&".gitattributes")
            || segs.contains(&".git")
            || has_git_short
        {
            bail!("Writing git internals is blocked while the shell is disabled");
        }
    }
    Ok(())
}

/// Returns a clean forward-slash relative path for display/logging.
pub fn rel_of(project_root: &Path, read_only_folders: &HashMap<String, PathBuf>, abs: &Path) -> String {
    let canon_root = realpath_or_ancestor(project_root);
    if let Ok(r) = abs.strip_prefix(&canon_root).or_else(|_| abs.strip_prefix(project_root)) {
        let s = r.to_string_lossy().replace('\\', "/");
        return if s.is_empty() { ".".to_string() } else { s };
    }
    for (name, dir) in read_only_folders {
        if let Ok(r) = abs.strip_prefix(dir) {
            let s = r.to_string_lossy().replace('\\', "/");
            return if s.is_empty() {
                format!("@{name}")
            } else {
                format!("@{name}/{s}")
            };
        }
    }
    abs.to_string_lossy().replace('\\', "/")
}

/// Returns true if an IP address is private, loopback, link-local, or otherwise non-public (SSRF protection).
pub fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_private_v4(mapped);
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // fc00::/7 unique local
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
                || v6 == Ipv6Addr::LOCALHOST
        }
    }
}

fn is_private_v4(v4: Ipv4Addr) -> bool {
    let [a, b, ..] = v4.octets();
    v4.is_private()
        || v4.is_loopback()
        || v4.is_link_local()
        || v4.is_broadcast()
        || v4.is_documentation()
        || v4.is_unspecified()
        || v4.is_multicast()
        || (a == 100 && (64..=127).contains(&b)) // CGNAT / Tailscale 100.64.0.0/10
}

pub fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    if h == "::1" || h == "[::1]" || h.starts_with("[::1]:") {
        return true;
    }
    let bare = h.split(':').next().unwrap_or("");
    matches!(bare, "127.0.0.1" | "localhost")
}

pub fn host_allowed(host: &str, port: u16, public_url: &str) -> bool {
    if host.is_empty() {
        return false;
    }
    let h = host.to_ascii_lowercase();
    if h == format!("127.0.0.1:{port}")
        || h == format!("localhost:{port}")
        || h == format!("[::1]:{port}")
        || h == "127.0.0.1"
        || h == "localhost"
        || h == "[::1]"
    {
        return true;
    }
    if h.ends_with(".trycloudflare.com") || h.ends_with(".ts.net") {
        return true;
    }
    if !public_url.is_empty() {
        if let Ok(u) = url::Url::parse(public_url) {
            if let Some(pub_host) = u.host_str() {
                let pub_port = u.port();
                let expected = match pub_port {
                    Some(p) => format!("{pub_host}:{p}").to_ascii_lowercase(),
                    None => pub_host.to_ascii_lowercase(),
                };
                if h == expected || h == pub_host.to_ascii_lowercase() {
                    return true;
                }
            }
        }
    }
    false
}
