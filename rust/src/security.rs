use std::collections::HashMap;
use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use anyhow::{bail, Result};
use globset::GlobBuilder;
use regex::{Regex, RegexBuilder};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::config::{display_path, RulesConfig};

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
    let lower = segment.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        ".env.example" | ".env.sample" | ".env.template"
    ) {
        return false;
    }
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

    // Windows ADS (file::$DATA) — block cross-platform for NTFS safety, plus 8.3 short names (DIR~1) on Windows.
    // Check 8.3 short names on user input / relative path inside the project (never on ancestor
    // directories like %TEMP% containing RUNNER~1 on Windows CI runners).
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
            let re = SHORT_RE.get_or_init(|| Regex::new(r"(?:^|[\\/])[^\\/]*~\d").unwrap());
            if re.is_match(rel_input) {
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

    let rel = if let Ok(r) = abs_for_rel.strip_prefix(&canon_root) {
        r.to_path_buf()
    } else if let Ok(r) = abs.strip_prefix(root_dir) {
        r.to_path_buf()
    } else {
        bail!("Path escapes project folder: {shown}");
    };

    #[cfg(target_os = "windows")]
    {
        static SHORT_RE_REL: OnceLock<Regex> = OnceLock::new();
        let re = SHORT_RE_REL.get_or_init(|| Regex::new(r"(?:^|[\\/])[^\\/]*~\d").unwrap());
        let rel_str = rel.to_string_lossy();
        if re.is_match(&rel_str) {
            bail!("Path not allowed (stream or short name): {shown}");
        }
    }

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
    let bare = h.split(':').next().unwrap_or("");
    if bare.ends_with(".trycloudflare.com") || bare.ends_with(".ts.net") {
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

fn matches_glob_pattern(pattern: &str, rel_n: &str, abs_n: &str) -> bool {
    let norm_pat = pattern.replace('\\', "/");
    let Ok(glob) = GlobBuilder::new(&norm_pat).case_insensitive(true).build() else {
        return false;
    };
    let matcher = glob.compile_matcher();
    if matcher.is_match(rel_n) || matcher.is_match(abs_n) {
        return true;
    }
    if !norm_pat.contains('/') {
        if let Some(fname) = rel_n.rsplit('/').next() {
            if matcher.is_match(fname) {
                return true;
            }
        }
    }
    false
}

pub fn matches_rule_pattern(pattern: &str, rel: &str, abs: &str, allow_substring: bool) -> bool {
    let p = pattern.trim();
    if p.is_empty() {
        return false;
    }
    let rel_n = rel.replace('\\', "/");
    let abs_n = abs.replace('\\', "/");
    let has_regex_special = p
        .chars()
        .any(|c| matches!(c, '+' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\'));
    let looks_like_glob = p.contains("**")
        || (p.contains('*') && !has_regex_special && !p.contains(".*"));
    if looks_like_glob && matches_glob_pattern(p, &rel_n, &abs_n) {
        return true;
    }
    let has_meta = has_regex_special || p.contains('*') || p.contains('?');
    if has_meta {
        if let Ok(re) = RegexBuilder::new(p).case_insensitive(true).build() {
            return re.is_match(&rel_n) || re.is_match(&abs_n);
        }
        if matches_glob_pattern(p, &rel_n, &abs_n) {
            return true;
        }
    }
    let pl = p.replace('\\', "/").to_ascii_lowercase();
    let rl = rel_n.to_ascii_lowercase();
    let al = abs_n.to_ascii_lowercase();
    if allow_substring {
        return rl == pl
            || rl.split('/').any(|seg| seg == pl)
            || rl.contains(&pl)
            || al.contains(&pl);
    }
    rl == pl || rl.ends_with(&format!("/{pl}")) || al.ends_with(&format!("/{pl}"))
}

pub fn is_path_blocked_by_rules(rules: &RulesConfig, rel: &str, abs: &Path) -> bool {
    let abs_s = display_path(abs);
    rules
        .blocked_paths
        .iter()
        .any(|pat| matches_rule_pattern(pat, rel, &abs_s, true))
}

pub fn assert_read_allowed(rules: &RulesConfig, rel: &str, abs: &Path, shown: &str) -> Result<()> {
    if !rules.allow_secret_files && is_secret_rel_path(rel) {
        bail!("Secret file is never lent: {shown}");
    }
    if is_path_blocked_by_rules(rules, rel, abs) {
        bail!("Path blocked by rules: {shown}");
    }
    Ok(())
}

pub fn assert_write_allowed(rules: &RulesConfig, rel: &str, abs: &Path, shown: &str) -> Result<()> {
    if is_path_blocked_by_rules(rules, rel, abs) {
        bail!("Path blocked by rules: {shown}");
    }
    let abs_s = display_path(abs);
    if rules
        .read_only_files
        .iter()
        .any(|pat| matches_rule_pattern(pat, rel, &abs_s, false))
    {
        bail!("Protected file cannot be modified: {shown}");
    }
    Ok(())
}

pub fn read_rule_warning(rules: &RulesConfig, rel: &str, abs: &Path) -> String {
    let abs_s = display_path(abs);
    if rules
        .warn_on_read
        .iter()
        .any(|pat| matches_rule_pattern(pat, rel, &abs_s, false))
    {
        format!("\n[rule note: protected/generated file ({rel}) - do not edit directly]")
    } else {
        String::new()
    }
}

pub fn assert_command_allowed(rules: &RulesConfig, command: &str) -> Result<()> {
    if rules.block_unsafe_git {
        static FORCE_RE: OnceLock<Regex> = OnceLock::new();
        static NOVERIFY_RE: OnceLock<Regex> = OnceLock::new();
        static ADD_ALL_RE: OnceLock<Regex> = OnceLock::new();
        let force_re = FORCE_RE.get_or_init(|| {
            Regex::new(r#"(?i)(?:^|[\s;&|(])git\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)*push\b[^;&|\n]*(?:\s|^)(-f|--force(?:-with-lease)?)(?:\s|=|$)"#).unwrap()
        });
        let noverify_re = NOVERIFY_RE.get_or_init(|| {
            Regex::new(r#"(?i)(?:^|[\s;&|(])git\s+[^;&|\n]*(?:\s|^)--no-verify(?:\s|$)"#).unwrap()
        });
        let add_all_re = ADD_ALL_RE.get_or_init(|| {
            Regex::new(r#"(?:^|[\s;&|(])git\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)*add\b[^;&|\n]*(?:\s|^)(-A|--all)(?:\s|$)"#).unwrap()
        });
        if force_re.is_match(command) || noverify_re.is_match(command) || add_all_re.is_match(command) {
            bail!("Unsafe git command blocked by rules (force-push, --no-verify, and git add -A are not allowed)");
        }
    }
    for pat in &rules.blocked_paths {
        if matches_rule_pattern(pat, command, command, true) {
            bail!("Command blocked by rules (blocked path): {pat}");
        }
    }
    for pat in &rules.blocked_commands {
        let matched = RegexBuilder::new(pat)
            .case_insensitive(true)
            .build()
            .map(|re| re.is_match(command))
            .unwrap_or_else(|_| command.to_ascii_lowercase().contains(&pat.to_ascii_lowercase()));
        if matched {
            bail!("Command blocked by rules");
        }
    }
    Ok(())
}

fn git_config_text(repo: &Path) -> Result<String> {
    let dotgit = repo.join(".git");
    let mut txt = fs::read_to_string(dotgit.join("config")).unwrap_or_default();
    let wt = dotgit.join("config.worktree");
    if wt.is_file() {
        if let Ok(w) = fs::read_to_string(wt) {
            txt.push('\n');
            txt.push_str(&w);
        }
    }
    Ok(txt)
}

fn git_danger_re() -> &'static Regex {
    static DANGER_RE: OnceLock<Regex> = OnceLock::new();
    DANGER_RE.get_or_init(|| {
        Regex::new(r"(?im)^\s*(?:\[\s*(?:filter|include|includeif|pager|alias)\b|(?:[a-z0-9]*command|gitproxy|program|cmd|external|askpass|editor|pager|textconv|helper|proxy|uploadpack|receivepack|worktree)\s*=)").unwrap()
    })
}

fn check_git_config_text(cfg: &str) -> Result<()> {
    if let Some(m) = git_danger_re().find(cfg) {
        bail!(
            ".git/config contains \"{}\", which could launch a program: git refused on host (needs user review)",
            m.as_str().trim()
        );
    }
    Ok(())
}

pub fn assert_host_git_safe(repo: &Path, shown: &str) -> Result<()> {
    let dotgit = repo.join(".git");
    if !dotgit.exists() {
        bail!("No git repository in {shown}");
    }
    if !dotgit.is_dir() {
        bail!(".git is a file (linked worktree): git refused on host");
    }
    let cfg = git_config_text(repo)?;
    check_git_config_text(&cfg)
}

/// Host git safety check for a server-managed session worktree: validates the main repo's
/// `.git/config` + `config.worktree`, ensures the worktree `.git` file points inside
/// `<main_repo>/.git/worktrees/`, and validates the worktree's own `config.worktree` if present.
pub fn assert_host_git_safe_managed_worktree(
    main_repo: &Path,
    wt_repo: &Path,
    shown: &str,
) -> Result<()> {
    assert_host_git_safe(main_repo, shown)?;
    let wt_dotgit = wt_repo.join(".git");
    if !wt_dotgit.is_file() {
        bail!("Managed session worktree is missing .git pointer in {shown}");
    }
    let raw = fs::read_to_string(&wt_dotgit)?;
    let target = raw
        .lines()
        .find_map(|l| l.trim().strip_prefix("gitdir:"))
        .map(str::trim)
        .unwrap_or("");
    if target.is_empty() {
        bail!("Invalid worktree .git pointer in {shown}");
    }
    let resolved = {
        let p = PathBuf::from(target);
        let joined = if p.is_absolute() { p } else { wt_repo.join(p) };
        realpath_or_ancestor(&joined)
    };
    let expected_parent = realpath_or_ancestor(&main_repo.join(".git").join("worktrees"));
    if !resolved.starts_with(&expected_parent) {
        bail!("Managed worktree .git pointer escapes repository admin dir: {shown}");
    }
    let wt_cfg = resolved.join("config.worktree");
    if wt_cfg.is_file() {
        if let Ok(txt) = fs::read_to_string(&wt_cfg) {
            check_git_config_text(&txt)?;
        }
    }
    Ok(())
}

pub fn repo_hooks(repo: &Path, names: &[&str]) -> Vec<String> {
    static HOOKS_PATH_RE: OnceLock<Regex> = OnceLock::new();
    let re = HOOKS_PATH_RE.get_or_init(|| Regex::new(r"(?im)^\s*hookspath\s*=\s*(.+?)\s*$").unwrap());
    let cfg = git_config_text(repo).unwrap_or_default();
    let hooks_dir = if let Some(caps) = re.captures(&cfg) {
        let raw = caps[1].trim().trim_matches('"');
        let p = PathBuf::from(raw);
        if p.is_absolute() { p } else { repo.join(p) }
    } else {
        repo.join(".git").join("hooks")
    };
    names
        .iter()
        .filter(|n| hooks_dir.join(n).is_file())
        .map(|n| n.to_string())
        .collect()
}

#[cfg(test)]
mod rules_tests {
    use super::*;

    #[test]
    fn secret_allows_templates_blocks_env() {
        assert!(is_secret_segment(".env"));
        assert!(is_secret_segment(".env.local"));
        assert!(!is_secret_segment(".env.example"));
        assert!(!is_secret_segment(".env.sample"));
        assert!(!is_secret_segment(".env.template"));
    }

    #[test]
    fn rule_patterns_and_unsafe_git() {
        let mut r = RulesConfig::default();
        r.blocked_paths = vec!["private-dir".into(), r"\.obsidian".into(), "secrets/**".into(), "*.secret".into()];
        r.read_only_files = vec!["KANBAN.md".into(), "recu-verif.json".into()];
        r.warn_on_read = vec!["KANBAN.md".into()];
        r.blocked_commands = vec![r"\brm\s+-rf\s+/".into()];

        assert!(assert_read_allowed(&r, "private-dir/a.txt", Path::new("D:/p/private-dir/a.txt"), "private-dir/a.txt").is_err());
        assert!(assert_read_allowed(&r, ".obsidian/app.json", Path::new("D:/p/.obsidian/app.json"), ".obsidian/app.json").is_err());
        assert!(assert_read_allowed(&r, "secrets/nested/api.txt", Path::new("D:/p/secrets/nested/api.txt"), "secrets/nested/api.txt").is_err());
        assert!(assert_read_allowed(&r, "sub/token.secret", Path::new("D:/p/sub/token.secret"), "sub/token.secret").is_err());
        assert!(assert_read_allowed(&r, "src/main.rs", Path::new("D:/p/src/main.rs"), "src/main.rs").is_ok());
        assert!(assert_write_allowed(&r, "KANBAN.md", Path::new("D:/p/KANBAN.md"), "KANBAN.md").is_err());
        assert!(assert_write_allowed(&r, ".git/recu-verif.json", Path::new("D:/p/.git/recu-verif.json"), ".git/recu-verif.json").is_err());
        assert!(!read_rule_warning(&r, "KANBAN.md", Path::new("D:/p/KANBAN.md")).is_empty());

        assert!(assert_command_allowed(&r, "git push --force origin main").is_err());
        assert!(assert_command_allowed(&r, "git commit --no-verify -m x").is_err());
        assert!(assert_command_allowed(&r, "git add -A").is_err());
        assert!(assert_command_allowed(&r, "git add -- a.txt").is_ok());
        assert!(assert_command_allowed(&r, "rm -rf /tmp").is_err());

        assert!(assert_read_allowed(&r, ".env", Path::new("D:/p/.env"), ".env").is_err());
        r.allow_secret_files = true;
        assert!(assert_read_allowed(&r, ".env", Path::new("D:/p/.env"), ".env").is_ok());
    }

    #[test]
    fn jail_in_allows_short_name_ancestor_but_blocks_short_name_inside_project() {
        let root = std::env::temp_dir().join(format!("easy-mcp-RUNNER~1-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&root);
        let ok_res = jail_in(&root, &root, "a.txt", "a.txt");
        assert!(ok_res.is_ok(), "unexpected error: {:?}", ok_res.err());
        #[cfg(target_os = "windows")]
        {
            assert!(jail_in(&root, &root, "GIT~1/config", "GIT~1/config").is_err());
            assert!(jail_in(&root, &root, "sub/DIR~1/x.txt", "sub/DIR~1/x.txt").is_err());
        }
        let _ = std::fs::remove_dir_all(&root);
    }
}
