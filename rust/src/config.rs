use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

use anyhow::{Context, Result};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Returns `~/.easy-mcp` on all platforms. Checks `USERPROFILE` first on Windows and `HOME`
/// first on Unix (matching Node's `os.homedir()`) so isolated test homes never touch the real profile.
pub fn user_home() -> PathBuf {
    #[cfg(target_os = "windows")]
    let home = std::env::var_os("USERPROFILE")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir);
    #[cfg(not(target_os = "windows"))]
    let home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(dirs::home_dir);
    home.unwrap_or_else(|| PathBuf::from("."))
}

pub fn easy_mcp_home() -> PathBuf {
    user_home().join(".easy-mcp")
}

/// Returns the platform-appropriate local state directory:
/// - Windows: `%LOCALAPPDATA%`
/// - Linux: `$XDG_DATA_HOME/easy-mcp` or `~/.local/share/easy-mcp`
/// - macOS: `~/Library/Application Support/easy-mcp`
pub fn local_state_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            return PathBuf::from(local);
        }
    }
    dirs::data_local_dir()
        .unwrap_or_else(easy_mcp_home)
        .join("easy-mcp")
}

pub fn config_file() -> PathBuf {
    easy_mcp_home().join("config.json")
}

/// Returns the sandbox configuration file path:
/// - `<repo>/bac-a-sable/config.json` when running from a source checkout that has `bac-a-sable/`
/// - `~/.easy-mcp/sandbox.json` otherwise (standalone prebuilt binary on Linux/macOS/Windows)
pub fn sandbox_config_file() -> PathBuf {
    let repo_dir = find_repo_root().join("bac-a-sable");
    let repo_cfg = repo_dir.join("config.json");
    if repo_cfg.is_file() || repo_dir.is_dir() {
        return repo_cfg;
    }
    easy_mcp_home().join("sandbox.json")
}

pub fn token_file() -> PathBuf {
    easy_mcp_home().join("token")
}

pub fn recent_projects_file() -> PathBuf {
    easy_mcp_home().join("recent-projects.json")
}

pub fn permanent_instances_file() -> PathBuf {
    easy_mcp_home().join("permanent-instances.json")
}

pub fn captures_dir() -> PathBuf {
    easy_mcp_home().join("captures")
}

pub fn activity_file(port: u16) -> PathBuf {
    easy_mcp_home().join(format!("activite-{port}.json"))
}

pub fn admin_file(port: u16) -> PathBuf {
    easy_mcp_home().join(format!("admin-{port}.json"))
}

pub fn ui_server_file() -> PathBuf {
    local_state_dir().join("easy-mcp-interface.json")
}

pub fn sandbox_state_file() -> PathBuf {
    local_state_dir().join("easy-mcp-bac-a-sable.json")
}

pub fn supervisor_state_file() -> PathBuf {
    local_state_dir().join("easy-mcp-superviseur.json")
}

pub fn supervisor_log_file() -> PathBuf {
    local_state_dir().join("easy-mcp-superviseur.log")
}

pub fn random_hex(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    rand::rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

pub fn load_json_object(path: &Path) -> Map<String, Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

pub fn load_config() -> Map<String, Value> {
    load_json_object(&config_file())
}

/// Normalizes a project folder path into a stable lookup key (canonicalized when existing,
/// forward slashes, no trailing slash, case-insensitive on Windows).
pub fn normalize_project_key(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let disp = display_path(&resolved).replace('\\', "/");
    let trimmed = if disp.len() > 1 && !disp.ends_with(":/") {
        disp.trim_end_matches('/')
    } else {
        disp.as_str()
    };
    #[cfg(target_os = "windows")]
    {
        trimmed.to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        trimmed.to_string()
    }
}

/// Returns the stored display path key for a project (preserving original casing when canonicalized).
pub fn canonical_project_display(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let disp = display_path(&resolved);
    if disp.len() > 3 {
        disp.trim_end_matches(['/', '\\']).to_string()
    } else {
        disp
    }
}

pub fn find_project_override_key(cfg: &Map<String, Value>, project_root: &Path) -> Option<String> {
    let projects = cfg.get("projects")?.as_object()?;
    let target = normalize_project_key(project_root);
    if target.is_empty() {
        return None;
    }
    for k in projects.keys() {
        if normalize_project_key(Path::new(k)) == target {
            return Some(k.clone());
        }
    }
    None
}

pub fn load_project_overrides_from(cfg: &Map<String, Value>, project_root: &Path) -> Map<String, Value> {
    let Some(key) = find_project_override_key(cfg, project_root) else {
        return Map::new();
    };
    cfg.get("projects")
        .and_then(|v| v.as_object())
        .and_then(|p| p.get(&key))
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default()
}

#[allow(dead_code)]
pub fn load_project_overrides(project_root: &Path) -> Map<String, Value> {
    load_project_overrides_from(&load_config(), project_root)
}

/// Merges global config with per-project overrides:
/// - Top-level scalars/objects override global values
/// - `rules` merges field-by-field; `rules.tasks` appends/overrides by task `name`
/// - `mcpServers` merges server-by-server and field-by-field within each server
pub fn merge_project_config(global: &Map<String, Value>, proj: &Map<String, Value>) -> Map<String, Value> {
    let mut out = global.clone();
    out.remove("projects");
    for (k, v) in proj {
        if k == "projects" {
            continue;
        }
        if k == "rules" {
            if let Some(proj_rules) = v.as_object() {
                let mut merged_rules = out
                    .get("rules")
                    .and_then(|r| r.as_object())
                    .cloned()
                    .unwrap_or_default();
                for (rk, rv) in proj_rules {
                    if rk == "tasks" {
                        if let Some(proj_tasks) = rv.as_array() {
                            let mut combined = merged_rules
                                .get("tasks")
                                .and_then(|t| t.as_array())
                                .cloned()
                                .unwrap_or_default();
                            for pt in proj_tasks {
                                if let Some(name) = pt.get("name").and_then(|x| x.as_str()) {
                                    combined.retain(|gt| {
                                        gt.get("name").and_then(|x| x.as_str()) != Some(name)
                                    });
                                }
                                combined.push(pt.clone());
                            }
                            merged_rules.insert("tasks".to_string(), Value::Array(combined));
                            continue;
                        }
                    }
                    merged_rules.insert(rk.clone(), rv.clone());
                }
                out.insert("rules".to_string(), Value::Object(merged_rules));
                continue;
            }
        }
        if k == "mcpServers" || k == "lspServers" || k == "sandbox" {
            if let Some(proj_srvs) = v.as_object() {
                let mut merged_srvs = out
                    .get(k)
                    .and_then(|s| s.as_object())
                    .cloned()
                    .unwrap_or_default();
                for (sk, sv) in proj_srvs {
                    if let (Some(Value::Object(base_srv)), Some(ov_srv)) =
                        (merged_srvs.get(sk), sv.as_object())
                    {
                        let mut combined_srv = base_srv.clone();
                        for (fk, fv) in ov_srv {
                            combined_srv.insert(fk.clone(), fv.clone());
                        }
                        merged_srvs.insert(sk.clone(), Value::Object(combined_srv));
                    } else {
                        merged_srvs.insert(sk.clone(), sv.clone());
                    }
                }
                out.insert(k.clone(), Value::Object(merged_srvs));
                continue;
            }
        }
        out.insert(k.clone(), v.clone());
    }
    out
}

pub fn effective_config_for_project(project_root: &Path) -> Map<String, Value> {
    let global = load_config();
    let proj = load_project_overrides_from(&global, project_root);
    if proj.is_empty() {
        let mut out = global;
        out.remove("projects");
        return out;
    }
    merge_project_config(&global, &proj)
}

pub fn load_sandbox_overrides_for_project(project_root: &Path) -> Map<String, Value> {
    load_project_overrides_from(&load_config(), project_root)
        .get("sandbox")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default()
}

pub fn effective_worktree_isolation(cfg: &Map<String, Value>) -> bool {
    if let Some(b) = cfg.get("worktreeIsolation").and_then(|v| v.as_bool()) {
        return b;
    }
    cfg.get("sandbox")
        .and_then(|s| s.get("worktreeParSeance"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

pub fn count_project_overrides(proj: &Map<String, Value>) -> usize {
    let mut n = 0usize;
    for (k, v) in proj {
        if k == "rules" || k == "mcpServers" || k == "lspServers" || k == "sandbox" {
            if let Some(sub) = v.as_object() {
                n += sub.len();
                continue;
            }
        }
        n += 1;
    }
    n
}

pub fn project_override_badges(proj: &Map<String, Value>) -> Vec<String> {
    let mut badges = Vec::new();
    if proj.get("readOnly").and_then(|v| v.as_bool()) == Some(true) {
        badges.push("ro".to_string());
    }
    if proj.get("disableShell").and_then(|v| v.as_bool()) == Some(false) {
        badges.push("shell".to_string());
    }
    if proj.get("allowPrivateNetwork").and_then(|v| v.as_bool()) == Some(true) {
        badges.push("lan".to_string());
    }
    if proj.get("skipJail").and_then(|v| v.as_bool()) == Some(true) {
        badges.push("no-jail".to_string());
    }
    if let Some(tm) = proj.get("trustMode").and_then(|v| v.as_str()) {
        badges.push(format!("trust:{}", normalize_trust_mode(tm)));
    }
    if proj
        .get("rules")
        .and_then(|r| r.get("tasks"))
        .and_then(|t| t.as_array())
        .is_some_and(|a| !a.is_empty())
    {
        badges.push("tasks".to_string());
    }
    if proj
        .get("mcpServers")
        .and_then(|m| m.as_object())
        .is_some_and(|m| !m.is_empty())
    {
        badges.push("mcp".to_string());
    }
    if proj
        .get("lspServers")
        .and_then(|m| m.as_object())
        .is_some_and(|m| !m.is_empty())
    {
        badges.push("lsp".to_string());
    }
    if proj
        .get("sandbox")
        .and_then(|m| m.as_object())
        .is_some_and(|m| !m.is_empty())
    {
        badges.push("sandbox".to_string());
    }
    if effective_worktree_isolation(proj) {
        badges.push("worktree".to_string());
    }
    badges
}

pub fn set_nested_value(obj: &mut Map<String, Value>, dotted: &str, val: Value) {
    let parts: Vec<&str> = dotted.split('.').collect();
    if parts.len() == 1 {
        obj.insert(parts[0].to_string(), val);
        return;
    }
    let entry = obj
        .entry(parts[0].to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    if !entry.is_object() {
        *entry = Value::Object(Map::new());
    }
    if let Some(sub) = entry.as_object_mut() {
        set_nested_value(sub, &parts[1..].join("."), val);
    }
}

pub fn remove_nested_value(obj: &mut Map<String, Value>, dotted: &str) -> bool {
    let parts: Vec<&str> = dotted.split('.').collect();
    if parts.len() == 1 {
        return obj.remove(parts[0]).is_some();
    }
    let mut removed = false;
    let mut now_empty = false;
    if let Some(Value::Object(sub)) = obj.get_mut(parts[0]) {
        removed = remove_nested_value(sub, &parts[1..].join("."));
        now_empty = sub.is_empty();
    }
    if now_empty {
        obj.remove(parts[0]);
    }
    removed
}

pub fn has_nested_key(obj: &Map<String, Value>, dotted: &str) -> bool {
    let parts: Vec<&str> = dotted.split('.').collect();
    let mut cur: Option<&Value> = obj.get(parts[0]);
    for part in parts.iter().skip(1) {
        cur = cur.and_then(|v| v.get(*part));
    }
    cur.is_some()
}

pub fn update_project_overrides(
    project_root: &Path,
    updater: impl FnOnce(&mut Map<String, Value>),
) -> Result<()> {
    let path = config_file();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    if path.is_file() {
        let _ = fs::copy(&path, path.with_extension("json.bak"));
    }
    let mut cfg = load_config();
    let existing_key = find_project_override_key(&cfg, project_root);
    let key = existing_key.unwrap_or_else(|| canonical_project_display(project_root));

    let mut proj_map = cfg
        .get("projects")
        .and_then(|v| v.as_object())
        .and_then(|p| p.get(&key))
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    updater(&mut proj_map);

    // Clean empty nested objects
    if proj_map
        .get("rules")
        .and_then(|v| v.as_object())
        .is_some_and(|m| m.is_empty())
    {
        proj_map.remove("rules");
    }
    if proj_map
        .get("mcpServers")
        .and_then(|v| v.as_object())
        .is_some_and(|m| m.is_empty())
    {
        proj_map.remove("mcpServers");
    }
    if proj_map
        .get("lspServers")
        .and_then(|v| v.as_object())
        .is_some_and(|m| m.is_empty())
    {
        proj_map.remove("lspServers");
    }
    if proj_map
        .get("sandbox")
        .and_then(|v| v.as_object())
        .is_some_and(|m| m.is_empty())
    {
        proj_map.remove("sandbox");
    }

    let projects = cfg
        .entry("projects".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    if !projects.is_object() {
        *projects = Value::Object(Map::new());
    }
    if let Some(pmap) = projects.as_object_mut() {
        if proj_map.is_empty() {
            pmap.remove(&key);
        } else {
            pmap.insert(key, Value::Object(proj_map));
        }
    }
    if cfg
        .get("projects")
        .and_then(|v| v.as_object())
        .is_some_and(|m| m.is_empty())
    {
        cfg.remove("projects");
    }

    let json = serde_json::to_string_pretty(&Value::Object(cfg))? + "\n";
    write_atomic(&path, json.as_bytes(), false)?;
    invalidate_config_caches();
    Ok(())
}

static CONFIG_GEN: AtomicU64 = AtomicU64::new(1);

pub fn invalidate_config_caches() {
    CONFIG_GEN.fetch_add(1, Ordering::SeqCst);
}

pub fn normalize_trust_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "undoable" => "undoable".to_string(),
        "full" => "full".to_string(),
        _ => "standard".to_string(),
    }
}

#[allow(dead_code)]
pub fn load_trust_mode() -> String {
    if let Ok(env_v) = std::env::var("EASY_MCP_TRUST_MODE") {
        if !env_v.trim().is_empty() {
            return normalize_trust_mode(&env_v);
        }
    }
    load_config()
        .get("trustMode")
        .and_then(|v| v.as_str())
        .map(normalize_trust_mode)
        .unwrap_or_else(|| "standard".to_string())
}

#[allow(dead_code)]
pub fn current_trust_mode() -> String {
    if let Ok(env_v) = std::env::var("EASY_MCP_TRUST_MODE") {
        if !env_v.trim().is_empty() {
            return normalize_trust_mode(&env_v);
        }
    }
    type CacheEntry = (PathBuf, Option<SystemTime>, u64, String);
    static CACHE: OnceLock<Mutex<Option<CacheEntry>>> = OnceLock::new();
    let cfg_path = config_file();
    let mtime = fs::metadata(&cfg_path).and_then(|m| m.modified()).ok();
    let epoch = CONFIG_GEN.load(Ordering::SeqCst);
    let mut guard = CACHE.get_or_init(|| Mutex::new(None)).lock().unwrap();
    if let Some((ref p, cached_m, cached_g, ref mode)) = *guard {
        if *p == cfg_path && cached_m == mtime && cached_g == epoch {
            return mode.clone();
        }
    }
    let fresh = load_trust_mode();
    *guard = Some((cfg_path, mtime, epoch, fresh.clone()));
    fresh
}

pub fn load_trust_mode_for_project(project_root: &Path) -> String {
    if let Ok(env_v) = std::env::var("EASY_MCP_TRUST_MODE") {
        if !env_v.trim().is_empty() {
            return normalize_trust_mode(&env_v);
        }
    }
    effective_config_for_project(project_root)
        .get("trustMode")
        .and_then(|v| v.as_str())
        .map(normalize_trust_mode)
        .unwrap_or_else(|| "standard".to_string())
}

pub fn current_trust_mode_for_project(project_root: &Path) -> String {
    if let Ok(env_v) = std::env::var("EASY_MCP_TRUST_MODE") {
        if !env_v.trim().is_empty() {
            return normalize_trust_mode(&env_v);
        }
    }
    type CacheEntry = (PathBuf, Option<SystemTime>, u64, String);
    static CACHE: OnceLock<Mutex<HashMap<String, CacheEntry>>> = OnceLock::new();
    let cfg_path = config_file();
    let mtime = fs::metadata(&cfg_path).and_then(|m| m.modified()).ok();
    let epoch = CONFIG_GEN.load(Ordering::SeqCst);
    let key = normalize_project_key(project_root);
    let mut guard = CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap();
    if let Some((p, cached_m, cached_g, mode)) = guard.get(&key) {
        if *p == cfg_path && *cached_m == mtime && *cached_g == epoch {
            return mode.clone();
        }
    }
    let fresh = load_trust_mode_for_project(project_root);
    guard.insert(key, (cfg_path, mtime, epoch, fresh.clone()));
    fresh
}

pub fn save_config_patch(patch: Map<String, Value>) -> Result<()> {
    let path = config_file();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut current = load_config();
    for (k, v) in patch {
        current.insert(k, v);
    }
    let json = serde_json::to_string_pretty(&Value::Object(current))? + "\n";
    write_atomic(&path, json.as_bytes(), false)?;
    invalidate_config_caches();
    Ok(())
}

pub fn write_atomic(path: &Path, bytes: &[u8], owner_only: bool) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let fname = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let tmp = path.with_file_name(format!(".{fname}.{}.{}.tmp", std::process::id(), random_hex(4)));
    fs::write(&tmp, bytes)?;
    #[cfg(unix)]
    if owner_only {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    let _ = owner_only;
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e).with_context(|| format!("atomic rename failed: {}", path.display()));
    }
    Ok(())
}

pub fn load_or_create_token(explicit: Option<&str>, rotate: bool) -> String {
    if let Some(t) = explicit.filter(|s| !s.trim().is_empty()) {
        return t.trim().to_string();
    }
    if let Ok(env_t) = std::env::var("EASY_MCP_TOKEN") {
        if !env_t.trim().is_empty() {
            return env_t.trim().to_string();
        }
    }
    let path = token_file();
    if !rotate {
        if let Ok(saved) = fs::read_to_string(&path) {
            let trimmed = saved.trim();
            if trimmed.len() >= 32 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
                return trimmed.to_string();
            }
        }
    }
    let fresh = random_hex(24);
    let _ = write_atomic(&path, format!("{fresh}\n").as_bytes(), true);
    fresh
}

pub fn load_recent_projects() -> Vec<String> {
    fs::read_to_string(recent_projects_file())
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default()
}

pub fn add_recent_project(dir: &str) -> Vec<String> {
    let mut list = vec![dir.to_string()];
    for item in load_recent_projects() {
        if !list.iter().any(|x| x.eq_ignore_ascii_case(&item)) {
            list.push(item);
        }
    }
    list.truncate(10);
    if let Ok(json) = serde_json::to_string_pretty(&list) {
        let _ = write_atomic(&recent_projects_file(), json.as_bytes(), false);
    }
    list
}

/// Locates the repository root (the directory containing `interface/` and `bac-a-sable/`),
/// checking the executable directory, its ancestors, and the current working directory.
pub fn find_repo_root() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().skip(1) {
            if ancestor.join("interface").join("index.html").is_file() {
                return ancestor.to_path_buf();
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors() {
            if ancestor.join("interface").join("index.html").is_file() {
                return ancestor.to_path_buf();
            }
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn parse_read_only_folders(raw: Value) -> HashMap<String, PathBuf> {
    let mut out = HashMap::new();
    let Some(obj) = raw.as_object() else {
        return out;
    };
    for (name, val) in obj {
        let valid_name = !name.is_empty()
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-');
        if !valid_name {
            continue;
        }
        if let Some(p) = val.as_str() {
            let pb = PathBuf::from(p);
            if pb.exists() {
                let resolved = fs::canonicalize(&pb).unwrap_or(pb);
                out.insert(name.clone(), resolved);
            }
        }
    }
    out
}

/// Loads read-only lent folders (`@name/path`) from `EASY_MCP_LECTURE` or config `lecture`.
#[allow(dead_code)]
pub fn load_read_only_folders() -> HashMap<String, PathBuf> {
    let raw: Value = std::env::var("EASY_MCP_LECTURE")
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .or_else(|| load_config().get("lecture").cloned())
        .unwrap_or(Value::Object(Map::new()));
    parse_read_only_folders(raw)
}

pub fn load_read_only_folders_for_project(project_root: &Path) -> HashMap<String, PathBuf> {
    let raw: Value = std::env::var("EASY_MCP_LECTURE")
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .or_else(|| effective_config_for_project(project_root).get("lecture").cloned())
        .unwrap_or(Value::Object(Map::new()));
    parse_read_only_folders(raw)
}

/// Returns read-only lent folders with automatic hot-reload when `config.json` changes on disk.
#[allow(dead_code)]
pub fn current_read_only_folders() -> Arc<HashMap<String, PathBuf>> {
    if std::env::var("EASY_MCP_LECTURE").is_ok() {
        return Arc::new(load_read_only_folders());
    }
    type CacheEntry = (PathBuf, Option<SystemTime>, u64, Arc<HashMap<String, PathBuf>>);
    static CACHE: OnceLock<Mutex<Option<CacheEntry>>> = OnceLock::new();
    let cfg_path = config_file();
    let mtime = fs::metadata(&cfg_path).and_then(|m| m.modified()).ok();
    let epoch = CONFIG_GEN.load(Ordering::SeqCst);
    let mut guard = CACHE.get_or_init(|| Mutex::new(None)).lock().unwrap();
    if let Some((ref p, cached_m, cached_g, ref map)) = *guard {
        if *p == cfg_path && cached_m == mtime && cached_g == epoch {
            return Arc::clone(map);
        }
    }
    let fresh = Arc::new(load_read_only_folders());
    *guard = Some((cfg_path, mtime, epoch, Arc::clone(&fresh)));
    fresh
}

pub fn current_read_only_folders_for_project(project_root: &Path) -> Arc<HashMap<String, PathBuf>> {
    if std::env::var("EASY_MCP_LECTURE").is_ok() {
        return Arc::new(load_read_only_folders_for_project(project_root));
    }
    type CacheEntry = (PathBuf, Option<SystemTime>, u64, Arc<HashMap<String, PathBuf>>);
    static CACHE: OnceLock<Mutex<HashMap<String, CacheEntry>>> = OnceLock::new();
    let cfg_path = config_file();
    let mtime = fs::metadata(&cfg_path).and_then(|m| m.modified()).ok();
    let epoch = CONFIG_GEN.load(Ordering::SeqCst);
    let key = normalize_project_key(project_root);
    let mut guard = CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap();
    if let Some((p, cached_m, cached_g, map)) = guard.get(&key) {
        if *p == cfg_path && *cached_m == mtime && *cached_g == epoch {
            return Arc::clone(map);
        }
    }
    let fresh = Arc::new(load_read_only_folders_for_project(project_root));
    guard.insert(key, (cfg_path, mtime, epoch, Arc::clone(&fresh)));
    fresh
}

fn default_true() -> bool {
    true
}

fn default_task_policy() -> String {
    "ask".to_string()
}

fn default_param_type() -> String {
    "string".to_string()
}

fn default_ext_policy() -> String {
    "ask".to_string()
}

fn default_ext_timeout_ms() -> u64 {
    10_000
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TaskParamSpec {
    #[serde(rename = "type", default = "default_param_type")]
    pub param_type: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub default: Option<Value>,
    #[serde(default)]
    pub values: Vec<String>,
    #[serde(default)]
    pub pattern: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTask {
    pub name: String,
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default = "default_task_policy")]
    pub policy: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub params: HashMap<String, TaskParamSpec>,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalMcpServerConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default = "default_ext_policy")]
    pub policy: String,
    #[serde(default)]
    pub allow_tools: Vec<String>,
    #[serde(default)]
    pub deny_tools: Vec<String>,
    #[serde(default)]
    pub auto_tools: Vec<String>,
    #[serde(default = "default_ext_timeout_ms")]
    pub timeout_ms: u64,
}

fn default_lsp_timeout_ms() -> u64 {
    12_000
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspServerConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default)]
    pub language_ids: Vec<String>,
    #[serde(default)]
    pub initialization_options: Option<Value>,
    #[serde(default)]
    pub settings: Option<Value>,
    #[serde(default = "default_lsp_timeout_ms")]
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RulesConfig {
    #[serde(default)]
    pub blocked_paths: Vec<String>,
    #[serde(default)]
    pub read_only_files: Vec<String>,
    #[serde(default)]
    pub warn_on_read: Vec<String>,
    #[serde(default)]
    pub blocked_commands: Vec<String>,
    #[serde(default = "default_true")]
    pub block_unsafe_git: bool,
    #[serde(default)]
    pub allow_secret_files: bool,
    #[serde(default)]
    pub allow_unsafe_host_git: bool,
    #[serde(default = "default_true")]
    pub auto_discover_skills: bool,
    #[serde(default)]
    pub skill_dirs: Vec<String>,
    #[serde(default = "default_true")]
    pub auto_discover_mcp: bool,
    #[serde(default)]
    pub mcp_config_files: Vec<String>,
    #[serde(default = "default_true")]
    pub ocr_external_images: bool,
    #[serde(default)]
    pub pass_external_images: bool,
    #[serde(default)]
    pub extra_instructions: String,
    #[serde(default)]
    pub instructions_file: String,
    #[serde(default)]
    pub pre_tool_hook: String,
    #[serde(default)]
    pub post_tool_hook: String,
    #[serde(default)]
    pub tasks: Vec<ProjectTask>,
}

impl Default for RulesConfig {
    fn default() -> Self {
        Self {
            blocked_paths: Vec::new(),
            read_only_files: Vec::new(),
            warn_on_read: Vec::new(),
            blocked_commands: Vec::new(),
            block_unsafe_git: true,
            allow_secret_files: false,
            allow_unsafe_host_git: false,
            auto_discover_skills: true,
            skill_dirs: Vec::new(),
            auto_discover_mcp: true,
            mcp_config_files: Vec::new(),
            ocr_external_images: true,
            pass_external_images: false,
            extra_instructions: String::new(),
            instructions_file: String::new(),
            pre_tool_hook: String::new(),
            post_tool_hook: String::new(),
            tasks: Vec::new(),
        }
    }
}

fn clean_rule_list(items: Vec<String>) -> Vec<String> {
    items
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn parse_rules_value(raw_val: Option<Value>) -> RulesConfig {
    let Some(val) = raw_val else {
        return RulesConfig::default();
    };
    let mut cfg: RulesConfig = serde_json::from_value(val).unwrap_or_default();
    cfg.blocked_paths = clean_rule_list(cfg.blocked_paths);
    cfg.read_only_files = clean_rule_list(cfg.read_only_files);
    cfg.warn_on_read = clean_rule_list(cfg.warn_on_read);
    cfg.blocked_commands = clean_rule_list(cfg.blocked_commands);
    cfg.skill_dirs = clean_rule_list(cfg.skill_dirs);
    cfg.mcp_config_files = clean_rule_list(cfg.mcp_config_files);
    cfg.extra_instructions = cfg.extra_instructions.trim().to_string();
    cfg.instructions_file = cfg.instructions_file.trim().to_string();
    cfg.pre_tool_hook = cfg.pre_tool_hook.trim().to_string();
    cfg.post_tool_hook = cfg.post_tool_hook.trim().to_string();
    cfg
}

pub fn load_rules() -> RulesConfig {
    let raw_val: Option<Value> = std::env::var("EASY_MCP_RULES")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .and_then(|s| serde_json::from_str(&s).ok())
        .or_else(|| load_config().get("rules").cloned());
    parse_rules_value(raw_val)
}

pub fn load_rules_for_project(project_root: &Path) -> RulesConfig {
    let raw_val: Option<Value> = std::env::var("EASY_MCP_RULES")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .and_then(|s| serde_json::from_str(&s).ok())
        .or_else(|| effective_config_for_project(project_root).get("rules").cloned());
    parse_rules_value(raw_val)
}

fn parse_mcp_servers_value(raw_val: Option<Value>) -> HashMap<String, ExternalMcpServerConfig> {
    let Some(Value::Object(obj)) = raw_val else {
        return HashMap::new();
    };
    let mut out = HashMap::new();
    for (name, val) in obj {
        let valid = !name.trim().is_empty()
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'));
        if !valid {
            continue;
        }
        if let Ok(mut cfg) = serde_json::from_value::<ExternalMcpServerConfig>(val) {
            cfg.allow_tools = clean_rule_list(cfg.allow_tools);
            cfg.deny_tools = clean_rule_list(cfg.deny_tools);
            cfg.auto_tools = clean_rule_list(cfg.auto_tools);
            cfg.policy = match cfg.policy.trim().to_ascii_lowercase().as_str() {
                "auto" => "auto".to_string(),
                "deny" => "deny".to_string(),
                _ => "ask".to_string(),
            };
            out.insert(name, cfg);
        }
    }
    out
}

#[allow(dead_code)]
pub fn load_mcp_servers() -> HashMap<String, ExternalMcpServerConfig> {
    let raw_val: Option<Value> = std::env::var("EASY_MCP_SERVERS")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .and_then(|s| serde_json::from_str(&s).ok())
        .or_else(|| load_config().get("mcpServers").cloned());
    parse_mcp_servers_value(raw_val)
}

pub fn load_mcp_servers_for_project(project_root: &Path) -> HashMap<String, ExternalMcpServerConfig> {
    let raw_val: Option<Value> = std::env::var("EASY_MCP_SERVERS")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .and_then(|s| serde_json::from_str(&s).ok())
        .or_else(|| effective_config_for_project(project_root).get("mcpServers").cloned());
    parse_mcp_servers_value(raw_val)
}

#[allow(dead_code)]
pub fn current_mcp_servers() -> Arc<HashMap<String, ExternalMcpServerConfig>> {
    if std::env::var("EASY_MCP_SERVERS")
        .ok()
        .is_some_and(|s| !s.trim().is_empty())
    {
        return Arc::new(load_mcp_servers());
    }
    type CacheEntry = (
        PathBuf,
        Option<SystemTime>,
        u64,
        Arc<HashMap<String, ExternalMcpServerConfig>>,
    );
    static CACHE: OnceLock<Mutex<Option<CacheEntry>>> = OnceLock::new();
    let cfg_path = config_file();
    let mtime = fs::metadata(&cfg_path).and_then(|m| m.modified()).ok();
    let epoch = CONFIG_GEN.load(Ordering::SeqCst);
    let mut guard = CACHE.get_or_init(|| Mutex::new(None)).lock().unwrap();
    if let Some((ref p, cached_m, cached_g, ref map)) = *guard {
        if *p == cfg_path && cached_m == mtime && cached_g == epoch {
            return Arc::clone(map);
        }
    }
    let fresh = Arc::new(load_mcp_servers());
    *guard = Some((cfg_path, mtime, epoch, Arc::clone(&fresh)));
    fresh
}

pub fn current_mcp_servers_for_project(
    project_root: &Path,
) -> Arc<HashMap<String, ExternalMcpServerConfig>> {
    if std::env::var("EASY_MCP_SERVERS")
        .ok()
        .is_some_and(|s| !s.trim().is_empty())
    {
        return Arc::new(load_mcp_servers_for_project(project_root));
    }
    type CacheEntry = (
        PathBuf,
        Option<SystemTime>,
        u64,
        Arc<HashMap<String, ExternalMcpServerConfig>>,
    );
    static CACHE: OnceLock<Mutex<HashMap<String, CacheEntry>>> = OnceLock::new();
    let cfg_path = config_file();
    let mtime = fs::metadata(&cfg_path).and_then(|m| m.modified()).ok();
    let epoch = CONFIG_GEN.load(Ordering::SeqCst);
    let key = normalize_project_key(project_root);
    let mut guard = CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap();
    if let Some((p, cached_m, cached_g, map)) = guard.get(&key) {
        if *p == cfg_path && *cached_m == mtime && *cached_g == epoch {
            return Arc::clone(map);
        }
    }
    let fresh = Arc::new(load_mcp_servers_for_project(project_root));
    guard.insert(key, (cfg_path, mtime, epoch, Arc::clone(&fresh)));
    fresh
}

fn parse_lsp_servers_value(raw_val: Option<Value>) -> HashMap<String, LspServerConfig> {
    let Some(Value::Object(obj)) = raw_val else {
        return HashMap::new();
    };
    let mut out = HashMap::new();
    for (name, val) in obj {
        let valid = !name.trim().is_empty()
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'));
        if !valid {
            continue;
        }
        if let Ok(mut cfg) = serde_json::from_value::<LspServerConfig>(val) {
            cfg.command = cfg.command.trim().to_string();
            cfg.cwd = cfg.cwd.trim().to_string();
            cfg.extensions = clean_rule_list(cfg.extensions)
                .into_iter()
                .map(|e| {
                    let low = e.to_ascii_lowercase();
                    if low.starts_with('.') {
                        low
                    } else {
                        format!(".{low}")
                    }
                })
                .collect();
            cfg.language_ids = clean_rule_list(cfg.language_ids)
                .into_iter()
                .map(|l| l.to_ascii_lowercase())
                .collect();
            if cfg.timeout_ms == 0 {
                cfg.timeout_ms = default_lsp_timeout_ms();
            }
            out.insert(name, cfg);
        }
    }
    out
}

pub fn load_lsp_servers() -> HashMap<String, LspServerConfig> {
    let raw_val: Option<Value> = std::env::var("EASY_MCP_LSP_SERVERS")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .and_then(|s| serde_json::from_str(&s).ok())
        .or_else(|| load_config().get("lspServers").cloned());
    parse_lsp_servers_value(raw_val)
}

pub fn load_lsp_servers_for_project(project_root: &Path) -> HashMap<String, LspServerConfig> {
    let raw_val: Option<Value> = std::env::var("EASY_MCP_LSP_SERVERS")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .and_then(|s| serde_json::from_str(&s).ok())
        .or_else(|| effective_config_for_project(project_root).get("lspServers").cloned());
    parse_lsp_servers_value(raw_val)
}

pub fn current_lsp_servers_for_project(
    project_root: &Path,
) -> Arc<HashMap<String, LspServerConfig>> {
    if std::env::var("EASY_MCP_LSP_SERVERS")
        .ok()
        .is_some_and(|s| !s.trim().is_empty())
    {
        return Arc::new(load_lsp_servers_for_project(project_root));
    }
    type CacheEntry = (
        PathBuf,
        Option<SystemTime>,
        u64,
        Arc<HashMap<String, LspServerConfig>>,
    );
    static CACHE: OnceLock<Mutex<HashMap<String, CacheEntry>>> = OnceLock::new();
    let cfg_path = config_file();
    let mtime = fs::metadata(&cfg_path).and_then(|m| m.modified()).ok();
    let epoch = CONFIG_GEN.load(Ordering::SeqCst);
    let key = normalize_project_key(project_root);
    let mut guard = CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap();
    if let Some((p, cached_m, cached_g, map)) = guard.get(&key) {
        if *p == cfg_path && *cached_m == mtime && *cached_g == epoch {
            return Arc::clone(map);
        }
    }
    let fresh = Arc::new(load_lsp_servers_for_project(project_root));
    guard.insert(key, (cfg_path, mtime, epoch, Arc::clone(&fresh)));
    fresh
}

#[allow(dead_code)]
pub fn current_rules() -> Arc<RulesConfig> {
    if std::env::var("EASY_MCP_RULES")
        .ok()
        .is_some_and(|s| !s.trim().is_empty())
    {
        return Arc::new(load_rules());
    }
    type CacheEntry = (PathBuf, Option<SystemTime>, u64, Arc<RulesConfig>);
    static CACHE: OnceLock<Mutex<Option<CacheEntry>>> = OnceLock::new();
    let cfg_path = config_file();
    let mtime = fs::metadata(&cfg_path).and_then(|m| m.modified()).ok();
    let epoch = CONFIG_GEN.load(Ordering::SeqCst);
    let mut guard = CACHE.get_or_init(|| Mutex::new(None)).lock().unwrap();
    if let Some((ref p, cached_m, cached_g, ref rules)) = *guard {
        if *p == cfg_path && cached_m == mtime && cached_g == epoch {
            return Arc::clone(rules);
        }
    }
    let fresh = Arc::new(load_rules());
    *guard = Some((cfg_path, mtime, epoch, Arc::clone(&fresh)));
    fresh
}

pub fn current_rules_for_project(project_root: &Path) -> Arc<RulesConfig> {
    if std::env::var("EASY_MCP_RULES")
        .ok()
        .is_some_and(|s| !s.trim().is_empty())
    {
        return Arc::new(load_rules_for_project(project_root));
    }
    type CacheEntry = (PathBuf, Option<SystemTime>, u64, Arc<RulesConfig>);
    static CACHE: OnceLock<Mutex<HashMap<String, CacheEntry>>> = OnceLock::new();
    let cfg_path = config_file();
    let mtime = fs::metadata(&cfg_path).and_then(|m| m.modified()).ok();
    let epoch = CONFIG_GEN.load(Ordering::SeqCst);
    let key = normalize_project_key(project_root);
    let mut guard = CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap();
    if let Some((p, cached_m, cached_g, rules)) = guard.get(&key) {
        if *p == cfg_path && *cached_m == mtime && *cached_g == epoch {
            return Arc::clone(rules);
        }
    }
    let fresh = Arc::new(load_rules_for_project(project_root));
    guard.insert(key, (cfg_path, mtime, epoch, Arc::clone(&fresh)));
    fresh
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdminRecord {
    pub pid: u32,
    pub port: u16,
    pub admin: String,
    // Defaults: records written by server.js lack these fields; they must still parse so dead ones get cleaned up.
    #[serde(default)]
    pub project: String,
    #[serde(default)]
    pub sandbox: bool,
    #[serde(rename = "startedAt", default)]
    pub started_at: String,
}

fn default_autostart_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PermanentInstance {
    pub id: String,
    pub slug: String,
    pub folder: String,
    pub port: u16,
    pub token: String,
    #[serde(default = "default_autostart_true")]
    pub autostart: bool,
}

pub fn slugify_folder(input: &str) -> String {
    let trimmed = input.trim().trim_end_matches(['/', '\\']);
    let leaf = trimmed
        .rsplit(['/', '\\'])
        .find(|s| !s.is_empty())
        .unwrap_or(trimmed);
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in leaf.chars() {
        let mapped = match ch.to_lowercase().next().unwrap_or(ch) {
            'a'..='z' | '0'..='9' => Some(ch.to_ascii_lowercase()),
            '\u{00e0}'..='\u{00e5}' => Some('a'),
            '\u{00e7}' => Some('c'),
            '\u{00e8}'..='\u{00eb}' => Some('e'),
            '\u{00ec}'..='\u{00ef}' => Some('i'),
            '\u{00f1}' => Some('n'),
            '\u{00f2}'..='\u{00f6}' => Some('o'),
            '\u{00f9}'..='\u{00fc}' => Some('u'),
            '\u{00fd}' | '\u{00ff}' => Some('y'),
            _ => None,
        };
        if let Some(c) = mapped {
            out.push(c);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 40 {
            break;
        }
    }
    let clean = out.trim_matches('-').to_string();
    if clean.is_empty() || matches!(clean.as_str(), "mcp" | "sse" | "messages" | "api" | "dashboard") {
        "project".to_string()
    } else {
        clean
    }
}

pub fn unique_slug(desired: &str, existing: &[PermanentInstance]) -> String {
    let base = slugify_folder(desired);
    if !existing.iter().any(|i| i.slug.eq_ignore_ascii_case(&base)) {
        return base;
    }
    for n in 2..=9999 {
        let cand = format!("{base}-{n}");
        if !existing.iter().any(|i| i.slug.eq_ignore_ascii_case(&cand)) {
            return cand;
        }
    }
    format!("{base}-{}", random_hex(3))
}

pub fn next_permanent_port(existing: &[PermanentInstance]) -> u16 {
    for p in 9501..=10500 {
        if p == 9511 {
            continue;
        }
        if existing.iter().any(|i| i.port == p) {
            continue;
        }
        if std::net::TcpListener::bind(("127.0.0.1", p)).is_ok() {
            return p;
        }
    }
    9501
}

pub fn load_permanent_instances() -> Vec<PermanentInstance> {
    let path = permanent_instances_file();
    let Ok(txt) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<PermanentInstance>>(&txt).unwrap_or_default()
}

pub fn save_permanent_instances(list: &[PermanentInstance]) -> Result<()> {
    let path = permanent_instances_file();
    let bytes = serde_json::to_vec_pretty(list)?;
    write_atomic(&path, &bytes, true)
}

/// Path for display: drops the Windows verbatim prefix (`\\?\`) that `fs::canonicalize` adds.
pub fn display_path(p: &Path) -> String {
    let s = p.to_string_lossy();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

pub fn expand_env_vars(input: &str) -> String {
    let mut out = input.to_string();
    // 1. Expand Windows-style %VAR%
    let mut cursor = 0;
    while let Some(rel_start) = out[cursor..].find('%') {
        let start = cursor + rel_start;
        if let Some(rel_end) = out[start + 1..].find('%') {
            let end = start + 1 + rel_end;
            let var_name = &out[start + 1..end];
            if !var_name.is_empty() && var_name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                if let Ok(val) = std::env::var(var_name) {
                    out.replace_range(start..=end, &val);
                    cursor = start + val.len();
                    continue;
                }
            }
            cursor = end + 1;
            continue;
        }
        break;
    }
    // 2. Expand POSIX-style ${VAR} and $VAR
    let mut posix = String::with_capacity(out.len());
    let bytes = out.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'$' && i + 1 < bytes.len() {
            if bytes[i + 1] == b'{' {
                if let Some(rel_close) = out[i + 2..].find('}') {
                    let var_name = &out[i + 2..i + 2 + rel_close];
                    if !var_name.is_empty()
                        && var_name
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || c == '_')
                    {
                        if let Ok(val) = std::env::var(var_name) {
                            posix.push_str(&val);
                            i = i + 2 + rel_close + 1;
                            continue;
                        }
                    }
                }
            } else if bytes[i + 1].is_ascii_alphabetic() || bytes[i + 1] == b'_' {
                let mut end = i + 2;
                while end < bytes.len()
                    && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_')
                {
                    end += 1;
                }
                let var_name = &out[i + 1..end];
                if let Ok(val) = std::env::var(var_name) {
                    posix.push_str(&val);
                    i = end;
                    continue;
                }
            }
        }
        let ch = out[i..].chars().next().unwrap();
        posix.push(ch);
        i += ch.len_utf8();
    }
    out = posix;
    // 3. Expand leading ~, ~/ or ~\ using user_home() (respects HOME/USERPROFILE overrides)
    if out == "~" {
        return user_home().to_string_lossy().into_owned();
    }
    if let Some(rest) = out.strip_prefix("~/").or_else(|| out.strip_prefix("~\\")) {
        return user_home().join(rest).to_string_lossy().into_owned();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugify_folder_normalizes_and_avoids_reserved() {
        assert_eq!(slugify_folder(r"C:\projects\My Project 2026\"), "my-project-2026");
        assert_eq!(slugify_folder("/srv/projects/Cafe\u{00e9}"), "cafee");
        assert_eq!(slugify_folder("mcp"), "project");
        assert_eq!(slugify_folder("///"), "project");
    }

    #[test]
    fn unique_slug_appends_numeric_suffix_on_collision() {
        let existing = vec![
            PermanentInstance {
                id: "1".into(),
                slug: "app".into(),
                folder: "/a/app".into(),
                port: 9501,
                token: "t1".into(),
                autostart: true,
            },
            PermanentInstance {
                id: "2".into(),
                slug: "app-2".into(),
                folder: "/b/app".into(),
                port: 9502,
                token: "t2".into(),
                autostart: true,
            },
        ];
        assert_eq!(unique_slug("/c/app", &existing), "app-3");
        assert_eq!(unique_slug("/c/other", &existing), "other");
    }

    #[test]
    fn trust_mode_normalizes_known_and_defaults_to_standard() {
        assert_eq!(normalize_trust_mode("undoable"), "undoable");
        assert_eq!(normalize_trust_mode("FULL"), "full");
        assert_eq!(normalize_trust_mode("standard"), "standard");
        assert_eq!(normalize_trust_mode("invalid"), "standard");
        assert_eq!(normalize_trust_mode(""), "standard");
    }

    #[test]
    fn merge_project_config_inherits_global_and_overrides_fields() {
        let global: Map<String, Value> = serde_json::from_value(serde_json::json!({
            "readOnly": false,
            "disableShell": true,
            "trustMode": "standard",
            "budgetAppelMs": 15000,
            "rules": {
                "blockUnsafeGit": true,
                "blockedPaths": [".env"],
                "extraInstructions": "Global note",
                "tasks": [
                    { "name": "lint", "program": "npm", "args": ["run", "lint"], "policy": "ask" },
                    { "name": "test", "program": "npm", "args": ["test"], "policy": "ask" }
                ]
            },
            "mcpServers": {
                "gh": { "enabled": true, "command": "gh-mcp", "policy": "ask" }
            }
        }))
        .unwrap();

        let proj: Map<String, Value> = serde_json::from_value(serde_json::json!({
            "trustMode": "undoable",
            "rules": {
                "blockedPaths": [".env", "secrets/**"],
                "tasks": [
                    { "name": "test", "program": "cargo", "args": ["test"], "policy": "auto" },
                    { "name": "build", "program": "cargo", "args": ["build"], "policy": "ask" }
                ]
            },
            "mcpServers": {
                "gh": { "enabled": false }
            }
        }))
        .unwrap();

        let merged = merge_project_config(&global, &proj);
        assert_eq!(merged["readOnly"], serde_json::json!(false));
        assert_eq!(merged["disableShell"], serde_json::json!(true));
        assert_eq!(merged["trustMode"], serde_json::json!("undoable"));
        assert_eq!(merged["budgetAppelMs"], serde_json::json!(15000));
        assert_eq!(merged["rules"]["blockUnsafeGit"], serde_json::json!(true));
        assert_eq!(merged["rules"]["extraInstructions"], serde_json::json!("Global note"));
        assert_eq!(merged["rules"]["blockedPaths"], serde_json::json!([".env", "secrets/**"]));

        let tasks = merged["rules"]["tasks"].as_array().unwrap();
        assert_eq!(tasks.len(), 3);
        let test_task = tasks.iter().find(|t| t["name"] == "test").unwrap();
        assert_eq!(test_task["program"], serde_json::json!("cargo"));
        assert_eq!(test_task["policy"], serde_json::json!("auto"));

        assert_eq!(merged["mcpServers"]["gh"]["enabled"], serde_json::json!(false));
        assert_eq!(merged["mcpServers"]["gh"]["command"], serde_json::json!("gh-mcp"));
    }

    #[test]
    fn remove_nested_value_prunes_empty_parent_objects() {
        let mut obj: Map<String, Value> = serde_json::from_value(serde_json::json!({
            "rules": { "extraInstructions": "only me" },
            "sandbox": { "moteur": "wsl-bwrap", "worktreeParSeance": true },
            "readOnly": true
        }))
        .unwrap();
        assert!(remove_nested_value(&mut obj, "rules.extraInstructions"));
        assert!(!obj.contains_key("rules"));
        assert_eq!(count_project_overrides(&obj), 3);
        let badges = project_override_badges(&obj);
        assert!(badges.contains(&"ro".to_string()));
        assert!(badges.contains(&"sandbox".to_string()));
        assert!(badges.contains(&"worktree".to_string()));
        assert!(effective_worktree_isolation(&obj));
        assert!(remove_nested_value(&mut obj, "sandbox.moteur"));
        assert!(remove_nested_value(&mut obj, "sandbox.worktreeParSeance"));
        assert!(!obj.contains_key("sandbox"));
        assert_eq!(count_project_overrides(&obj), 1);
    }

    #[test]
    fn expand_env_vars_supports_posix_windows_and_tilde() {
        let home_str = user_home().to_string_lossy().into_owned();
        assert_eq!(expand_env_vars("~"), home_str);
        assert_eq!(
            expand_env_vars("~/projects/demo"),
            user_home().join("projects/demo").to_string_lossy()
        );
        // PATH is always set on Windows, Linux, and macOS
        let path_val = std::env::var("PATH").unwrap_or_default();
        assert_eq!(expand_env_vars("${PATH}/x"), format!("{path_val}/x"));
        assert_eq!(expand_env_vars("$PATH/y"), format!("{path_val}/y"));
        assert_eq!(expand_env_vars("%PATH%/z"), format!("{path_val}/z"));
        assert_eq!(expand_env_vars("$UNSET_REBOUND_VAR_999/a"), "$UNSET_REBOUND_VAR_999/a");
    }
}
