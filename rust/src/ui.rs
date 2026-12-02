use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime};

use anyhow::Result;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::{Json, Router};
use chrono::Local;
use serde_json::{json, Map, Value};
use tokio::net::TcpListener;
use tokio::process::Command;

use crate::config::{
    add_recent_project, config_file, easy_mcp_home, find_repo_root, load_config, load_json_object,
    load_or_create_token, load_permanent_instances, load_recent_projects, next_permanent_port,
    random_hex, save_permanent_instances, supervisor_log_file, supervisor_state_file,
    ui_server_file, unique_slug, write_atomic, AdminRecord, PermanentInstance, APP_VERSION,
};
use crate::platform::{
    command_exists, copy_to_clipboard, detect_system_language, free_memory_gb, is_process_alive,
    open_app_window, open_file_in_editor, open_folder_in_explorer, pick_path_native,
};
use crate::sandbox::{get_funnel_mcp_link, start_sandbox, stop_sandbox};
use crate::security::safe_equal;
use crate::supervisor::{
    append_supervisor_log, decide_supervisor, ensure_startup_entry, load_supervisor_settings,
    parse_local_datetime, read_activity, read_box_state, read_keep_until,
};
use crate::tunnel::{
    ensure_funnel_path, parse_funnel_routes, remove_funnel_path, tailscale_bin, tailscale_dns_name,
};
use crate::updater::{
    check_for_update, install_update, load_cached_update, UpdateInfo,
};

// Embedded HTML/CSS/JS/JSON assets (overridden by live files in `interface/` when present on disk)
const EMBED_INDEX_HTML: &[u8] = include_bytes!("../../interface/index.html");
const EMBED_APP_JS: &[u8] = include_bytes!("../../interface/app.js");
const EMBED_SCENE_JS: &[u8] = include_bytes!("../../interface/scene-logique.js");
const EMBED_APP_CSS: &[u8] = include_bytes!("../../interface/app.css");
const EMBED_THEMES_CSS: &[u8] = include_bytes!("../../interface/themes.css");
const EMBED_TEXTES_JSON: &[u8] = include_bytes!("../../interface/textes.json");
const EMBED_ICONE_PNG: &[u8] = include_bytes!("../../interface/icone.png");
const EMBED_ICONE_SVG: &[u8] = include_bytes!("../../interface/icone.svg");
const EMBED_FAVICON_ICO: &[u8] = include_bytes!("../icone.ico");
const EMBED_THEMES_JSON: &[u8] = include_bytes!("../../reglages/themes.json");

#[derive(Debug, Default)]
struct OpState {
    name: String,
    running: bool,
    last_error: bool,
    msg_n: u64,
    msg_text: String,
    msg_err: bool,
}

impl OpState {
    fn set_msg(&mut self, text: String, err: bool) {
        self.msg_n += 1;
        self.msg_text = text;
        self.msg_err = err;
    }
}

#[derive(Debug)]
struct PickerJob {
    done: bool,
    path: String,
}

#[derive(Debug)]
struct FilmJob {
    dir: PathBuf,
    done: bool,
    ok: bool,
    encoder: String,
    error: String,
}

#[derive(Clone)]
struct CachedAsset {
    mtime: Option<SystemTime>,
    bytes: Bytes,
}

#[derive(Clone)]
struct UiState {
    port: u16,
    token: String,
    repo_root: PathBuf,
    textes: Arc<Value>,
    themes: Arc<Vec<Value>>,
    prefs: Arc<RwLock<Map<String, Value>>>,
    assets: Arc<Mutex<HashMap<&'static str, CachedAsset>>>,
    op: Arc<Mutex<OpState>>,
    pickers: Arc<Mutex<HashMap<String, PickerJob>>>,
    films: Arc<Mutex<HashMap<String, FilmJob>>>,
    funnel_host: Arc<RwLock<String>>,
    funnel_routes: Arc<RwLock<Vec<(u16, String, u16)>>>,
    update_info: Arc<RwLock<UpdateInfo>>,
    instances_cache: Arc<Mutex<Option<(Instant, Vec<AdminRecord>)>>>,
    has_ffmpeg: bool,
    shutdown_notify: Arc<tokio::sync::Notify>,
    http_client: reqwest::Client,
}

impl UiState {
    fn ui_prefs_path() -> PathBuf {
        easy_mcp_home().join("interface.json")
    }

    fn get_ui_prefs(&self) -> Map<String, Value> {
        self.prefs.read().unwrap().clone()
    }

    fn set_ui_pref(&self, key: &str, val: Value) {
        let mut patch = Map::new();
        patch.insert(key.to_string(), val);
        self.set_ui_prefs_batch(patch);
    }

    fn set_ui_prefs_batch(&self, patch: Map<String, Value>) {
        if patch.is_empty() {
            return;
        }
        let obj = {
            let mut w = self.prefs.write().unwrap();
            for (k, v) in patch {
                if v.is_null() {
                    w.remove(&k);
                } else {
                    w.insert(k, v);
                }
            }
            w.clone()
        };
        if let Ok(bytes) = serde_json::to_vec_pretty(&Value::Object(obj)) {
            let _ = write_atomic(&Self::ui_prefs_path(), &bytes, false);
        }
    }

    fn current_lang(&self) -> String {
        if let Some(l) = self.prefs.read().unwrap().get("langue").and_then(|v| v.as_str()) {
            if l == "fr" || l == "en" {
                return l.to_string();
            }
        }
        detect_system_language().to_string()
    }

    fn t(&self, key: &str, vars: &[(&str, String)]) -> String {
        let lang = self.current_lang();
        let raw = self
            .textes
            .get(&lang)
            .and_then(|d| d.get(key))
            .or_else(|| self.textes.get("en").and_then(|d| d.get(key)))
            .and_then(|v| v.as_str())
            .unwrap_or(key);
        let mut s = raw.to_string();
        for (k, v) in vars {
            s = s.replace(&format!("{{{k}}}"), v);
        }
        s
    }

    fn load_asset(&self, name: &'static str, fallback: &'static [u8]) -> Bytes {
        let disk = self.repo_root.join("interface").join(name);
        let cur_mtime = fs::metadata(&disk).and_then(|m| m.modified()).ok();
        let mut cache = self.assets.lock().unwrap();
        if let Some(entry) = cache.get(name) {
            if entry.mtime == cur_mtime {
                return entry.bytes.clone();
            }
        }
        let bytes = match cur_mtime {
            Some(_) => fs::read(&disk)
                .map(Bytes::from)
                .unwrap_or_else(|_| Bytes::from_static(fallback)),
            None => Bytes::from_static(fallback),
        };
        cache.insert(
            name,
            CachedAsset {
                mtime: cur_mtime,
                bytes: bytes.clone(),
            },
        );
        bytes
    }

    fn list_instances(&self) -> Vec<AdminRecord> {
        let now = Instant::now();
        {
            let guard = self.instances_cache.lock().unwrap();
            if let Some((ts, cached)) = guard.as_ref() {
                if now.duration_since(*ts) < Duration::from_millis(900) {
                    return cached.clone();
                }
            }
        }
        let fresh = list_running_instances();
        *self.instances_cache.lock().unwrap() = Some((now, fresh.clone()));
        fresh
    }

    fn invalidate_instances_cache(&self) {
        *self.instances_cache.lock().unwrap() = None;
    }

    fn pick_instance(&self, target_port: u16) -> Option<AdminRecord> {
        let all = self.list_instances();
        if target_port > 0 {
            if let Some(found) = all.iter().find(|r| r.port == target_port) {
                return Some(found.clone());
            }
        }
        all.into_iter().next()
    }

    async fn call_mcp_admin(
        &self,
        route: &str,
        body: Option<Value>,
        target_port: u16,
    ) -> Result<Option<Value>> {
        let Some(inst) = self.pick_instance(target_port) else {
            return Ok(None);
        };
        let url = format!("http://127.0.0.1:{}/api/{route}", inst.port);
        let req = match body {
            Some(b) => self
                .http_client
                .post(&url)
                .header("X-Easy-Mcp-Admin", &inst.admin)
                .json(&b),
            None => self
                .http_client
                .get(&url)
                .header("X-Easy-Mcp-Admin", &inst.admin),
        };
        let resp = req.timeout(Duration::from_secs(5)).send().await?;
        let val: Value = resp.json().await?;
        Ok(Some(val))
    }
}

const WINDOW_CHECK_SECS: u64 = 10;
const NO_WINDOW_EXIT_SECS: u64 = 45;

pub fn list_running_instances() -> Vec<AdminRecord> {
    let mut out = Vec::new();
    let dir = easy_mcp_home();
    if let Ok(rd) = fs::read_dir(&dir) {
        for ent in rd.flatten() {
            let fname = ent.file_name().to_string_lossy().into_owned();
            if fname.starts_with("admin-") && fname.ends_with(".json") {
                if let Ok(txt) = fs::read_to_string(ent.path()) {
                    if let Ok(rec) = serde_json::from_str::<AdminRecord>(&txt) {
                        if !rec.admin.is_empty() && is_process_alive(rec.pid) {
                            out.push(rec);
                        } else {
                            let _ = fs::remove_file(ent.path());
                        }
                    }
                }
            }
        }
    }
    out.sort_by(|a, b| (!a.sandbox).cmp(&(!b.sandbox)).then(a.port.cmp(&b.port)));
    out
}

pub fn translate_ui_text(lang: &str, key: &str, vars: &[(&str, String)]) -> String {
    let textes: Value = serde_json::from_slice(EMBED_TEXTES_JSON).unwrap_or_else(|_| json!({}));
    let mut s = textes
        .get(lang)
        .and_then(|m| m.get(key))
        .and_then(|v| v.as_str())
        .or_else(|| textes.get("en").and_then(|m| m.get(key)).and_then(|v| v.as_str()))
        .unwrap_or(key)
        .to_string();
    for (k, v) in vars {
        s = s.replace(&format!("{{{k}}}"), v);
    }
    s
}

/// Stops all running MCP instances (and their permanent Funnel routes) as well as the Docker/WSL sandbox.
pub async fn shutdown_all_services() {
    let instances = list_running_instances();
    let has_sandbox = read_box_state().is_some() || instances.iter().any(|i| i.sandbox);
    let perms = load_permanent_instances();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    // 1. Gracefully stop all non-sandbox MCP instances and remove their Funnel routes.
    for inst in instances.iter().filter(|i| !i.sandbox) {
        let url = format!("http://127.0.0.1:{}/api/shutdown", inst.port);
        let _ = client
            .post(&url)
            .header("X-Easy-Mcp-Admin", &inst.admin)
            .json(&json!({}))
            .send()
            .await;
        if let Some(perm) = perms.iter().find(|p| p.port == inst.port) {
            let slug = perm.slug.clone();
            let _ = tokio::task::spawn_blocking(move || remove_funnel_path(&slug)).await;
        }
    }

    // 2. Stop the Docker/WSL sandbox (Funnel, containers, Drive sync, Docker Desktop & WSL).
    if has_sandbox {
        let _ = stop_sandbox(false).await;
    }

    // 3. Fallback: kill any remaining MCP process that did not exit cleanly.
    tokio::time::sleep(Duration::from_millis(300)).await;
    for inst in &instances {
        if is_process_alive(inst.pid) {
            crate::platform::kill_process_tree(inst.pid);
        }
    }
    append_supervisor_log("Native UI closed without tray: stopped all MCP instances and sandbox");
}

/// `<title>` of the embedded page: the app window carries it, so the watchdog follows a rename.
fn page_title() -> String {
    let html = String::from_utf8_lossy(EMBED_INDEX_HTML);
    regex::Regex::new(r"<title>([^<]+)</title>")
        .unwrap()
        .captures(&html)
        .map(|c| c[1].trim().to_string())
        .unwrap_or_else(|| "rebound-mcp".to_string())
}

pub async fn run_ui_server(no_browser: bool) -> Result<()> {
    run_ui_server_inner(no_browser, None).await
}

pub async fn start_ui_backend_bg() -> Result<(u16, String)> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let _ = run_ui_server_inner(true, Some(tx)).await;
    });
    rx.await
        .map_err(|_| anyhow::anyhow!("UI backend failed to start"))
}

async fn run_ui_server_inner(
    no_browser: bool,
    ready_tx: Option<tokio::sync::oneshot::Sender<(u16, String)>>,
) -> Result<()> {
    // Single-instance check
    let srv_file = ui_server_file();
    if let Ok(raw) = fs::read_to_string(&srv_file) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            let pid = v.get("pid").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
            let port = v.get("port").and_then(|x| x.as_u64()).unwrap_or(0) as u16;
            let tok = v.get("token").and_then(|x| x.as_str()).unwrap_or("");
            if port > 0 && !tok.is_empty() && is_process_alive(pid) {
                if let Some(tx) = ready_tx {
                    let _ = tx.send((port, tok.to_string()));
                    return Ok(());
                }
                let url = format!("http://127.0.0.1:{port}/?t={tok}");
                if no_browser {
                    println!("{url}");
                } else {
                    open_app_window(&url, None, None);
                }
                return Ok(());
            }
        }
    }

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let token = random_hex(24);
    let repo_root = find_repo_root();

    let textes_bytes = fs::read(repo_root.join("interface").join("textes.json"))
        .unwrap_or_else(|_| EMBED_TEXTES_JSON.to_vec());
    let textes: Value = serde_json::from_slice(&textes_bytes).unwrap_or_else(|_| json!({}));

    let themes_bytes = fs::read(repo_root.join("reglages").join("themes.json"))
        .unwrap_or_else(|_| EMBED_THEMES_JSON.to_vec());
    let themes_val: Value = serde_json::from_slice(&themes_bytes).unwrap_or_else(|_| json!({}));
    let themes = themes_val
        .get("themes")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let http_client = reqwest::Client::builder()
        .pool_idle_timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(2)
        .tcp_nodelay(true)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    let initial_update = load_cached_update().unwrap_or_else(|| UpdateInfo {
        current_version: APP_VERSION.to_string(),
        ..Default::default()
    });
    let stop = Arc::new(tokio::sync::Notify::new());

    let state = UiState {
        port,
        token: token.clone(),
        repo_root,
        textes: Arc::new(textes),
        themes: Arc::new(themes),
        prefs: Arc::new(RwLock::new(load_json_object(&UiState::ui_prefs_path()))),
        assets: Arc::new(Mutex::new(HashMap::new())),
        op: Arc::new(Mutex::new(OpState::default())),
        pickers: Arc::new(Mutex::new(HashMap::new())),
        films: Arc::new(Mutex::new(HashMap::new())),
        funnel_host: Arc::new(RwLock::new(String::new())),
        funnel_routes: Arc::new(RwLock::new(Vec::new())),
        update_info: Arc::new(RwLock::new(initial_update)),
        instances_cache: Arc::new(Mutex::new(None)),
        has_ffmpeg: command_exists("ffmpeg") && command_exists("ffprobe"),
        shutdown_notify: stop.clone(),
        http_client,
    };

    // Resolve Tailscale DNS name once in background, autostart permanent folders,
    // repair missing Funnel path routes for already-running permanents, and run 24h update check.
    {
        let st = state.clone();
        tokio::spawn(async move {
            if let Some(dns) = tailscale_dns_name().await {
                *st.funnel_host.write().unwrap() = dns;
            }
            refresh_funnel_routes(&st).await;
            let running_ports: std::collections::HashSet<u16> =
                st.list_instances().into_iter().map(|r| r.port).collect();
            let mut spawned_any = false;
            for inst in load_permanent_instances() {
                if running_ports.contains(&inst.port) {
                    let has_route = {
                        let routes = st.funnel_routes.read().unwrap();
                        routes.iter().any(|(_, mount, lp)| {
                            *lp == inst.port && mount == &format!("/{}", inst.slug)
                        })
                    };
                    if !has_route {
                        let _ = ensure_funnel_path(inst.port, &inst.slug).await;
                    }
                } else if inst.autostart && Path::new(&inst.folder).is_dir() {
                    if spawn_permanent_instance(&inst) {
                        spawned_any = true;
                    }
                }
            }
            if spawned_any {
                tokio::time::sleep(Duration::from_millis(2500)).await;
            }
            refresh_funnel_routes(&st).await;
            let info = check_for_update(&st.http_client, false).await;
            *st.update_info.write().unwrap() = info;
            loop {
                tokio::time::sleep(Duration::from_secs(15)).await;
                if !load_permanent_instances().is_empty() {
                    refresh_funnel_routes(&st).await;
                }
            }
        });
    }

    let info = json!({ "pid": std::process::id(), "port": port, "token": token });
    let _ = write_atomic(&srv_file, serde_json::to_string(&info)?.as_bytes(), false);
    append_supervisor_log(&format!("Rust web UI listening on port {port}"));

    let url = format!("http://127.0.0.1:{port}/?t={token}");
    if let Some(tx) = ready_tx {
        let _ = tx.send((port, token.clone()));
    } else if no_browser {
        println!("{url}");
    } else {
        let prefs = state.get_ui_prefs();
        let (size, pos) = prefs
            .get("fenetre")
            .and_then(|v| v.as_object())
            .map(|f| {
                let w = f.get("largeur").and_then(|x| x.as_i64()).unwrap_or(980) as i32;
                let h = f.get("hauteur").and_then(|x| x.as_i64()).unwrap_or(1000) as i32;
                let x = f.get("x").and_then(|x| x.as_i64()).map(|n| n as i32);
                let y = f.get("y").and_then(|x| x.as_i64()).map(|n| n as i32);
                (Some((w, h)), x.zip(y))
            })
            .unwrap_or((None, None));
        open_app_window(&url, size, pos);
    }

    let app = Router::new()
        .fallback(any(handle_ui_request))
        .with_state(state);

    // The console is hidden when launched from the shortcut, so the window is the only way to quit:
    // stop once no visible window titled like the page exists (same rule as interface/serveur.ps1).
    if !no_browser {
        let title = page_title();
        let s = stop.clone();
        tokio::spawn(async move {
            let mut seen = std::time::Instant::now();
            loop {
                tokio::time::sleep(Duration::from_secs(WINDOW_CHECK_SECS)).await;
                if crate::platform::visible_window_starts_with(&title) {
                    seen = std::time::Instant::now();
                } else if seen.elapsed() > Duration::from_secs(NO_WINDOW_EXIT_SECS) {
                    append_supervisor_log("Rust web UI stopped (window closed)");
                    s.notify_one();
                    break;
                }
            }
        });
    }

    let srv_file_cleanup = srv_file.clone();
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = stop.notified() => {}
            }
            let _ = fs::remove_file(&srv_file_cleanup);
        })
        .await?;

    let _ = fs::remove_file(&srv_file);
    Ok(())
}

async fn refresh_funnel_routes(state: &UiState) {
    let out = Command::new(tailscale_bin())
        .args(["funnel", "status"])
        .output()
        .await
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    let parsed = parse_funnel_routes(&out);
    *state.funnel_routes.write().unwrap() = parsed;
}

fn ui_security_headers(resp: &mut Response, embed_origins: &str) {
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    resp.headers_mut()
        .insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    let ancestors = if embed_origins.trim().is_empty() {
        "frame-ancestors 'self'".to_string()
    } else {
        format!("frame-ancestors 'self' {}", embed_origins.trim())
    };
    let csp = format!(
        "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-src http://127.0.0.1:* http://localhost:*; media-src 'self' blob:; {ancestors}"
    );
    if let Ok(val) = csp.parse() {
        resp.headers_mut().insert(header::CONTENT_SECURITY_POLICY, val);
    }
}

fn configured_embed_origins() -> String {
    let cfg = load_config();
    let Some(arr) = cfg
        .get("ui")
        .and_then(|v| v.get("embedOrigins"))
        .and_then(|v| v.as_array())
    else {
        return String::new();
    };
    arr.iter()
        .filter_map(|v| v.as_str().map(str::trim))
        .filter(|s| !s.is_empty() && !s.contains(';') && !s.contains('\r') && !s.contains('\n'))
        .collect::<Vec<_>>()
        .join(" ")
}

async fn handle_ui_request(
    State(state): State<UiState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let expected_ip = format!("127.0.0.1:{}", state.port);
    let expected_lh = format!("localhost:{}", state.port);
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if host != expected_ip && host != expected_lh {
        return (StatusCode::FORBIDDEN, Json(json!({ "erreur": "host denied" }))).into_response();
    }
    let embed_origins = configured_embed_origins();

    let path = uri.path();
    if method == Method::GET {
        if path == "/favicon.ico" {
            let disk = state.repo_root.join("rust").join("icone.ico");
            let bytes = fs::read(&disk)
                .map(Bytes::from)
                .unwrap_or_else(|_| Bytes::from_static(EMBED_FAVICON_ICO));
            let mut resp = (StatusCode::OK, [(header::CONTENT_TYPE, "image/x-icon")], bytes).into_response();
            ui_security_headers(&mut resp, &embed_origins);
            return resp;
        }
        let asset = match path {
            "/" => Some(("index.html", EMBED_INDEX_HTML, "text/html; charset=utf-8")),
            "/app.js" => Some(("app.js", EMBED_APP_JS, "text/javascript; charset=utf-8")),
            "/scene-logique.js" => Some(("scene-logique.js", EMBED_SCENE_JS, "text/javascript; charset=utf-8")),
            "/app.css" => Some(("app.css", EMBED_APP_CSS, "text/css; charset=utf-8")),
            "/themes.css" => Some(("themes.css", EMBED_THEMES_CSS, "text/css; charset=utf-8")),
            "/textes.json" => Some(("textes.json", EMBED_TEXTES_JSON, "application/json; charset=utf-8")),
            "/icone.png" => Some(("icone.png", EMBED_ICONE_PNG, "image/png")),
            "/icone.svg" => Some(("icone.svg", EMBED_ICONE_SVG, "image/svg+xml; charset=utf-8")),
            _ => None,
        };
        if let Some((name, fallback, mime)) = asset {
            let bytes = state.load_asset(name, fallback);
            let mut resp = (StatusCode::OK, [(header::CONTENT_TYPE, mime)], bytes).into_response();
            ui_security_headers(&mut resp, &embed_origins);
            return resp;
        }
    }

    if !path.starts_with("/api/") {
        return (StatusCode::NOT_FOUND, Json(json!({ "erreur": "not found" }))).into_response();
    }

    let tok = headers
        .get("x-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !safe_equal(tok, &state.token) {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "erreur": "invalid token" }))).into_response();
    }

    let mut resp = match path {
        "/api/etat" => handle_ui_etat(&state),
        "/api/config" => handle_ui_config(&state),
        "/api/reglages" => handle_ui_save_settings(&state, &body),
        "/api/mcp" => handle_ui_mcp(&state, &query).await,
        "/api/scene" => handle_ui_scene(&state, &query).await,
        "/api/scene-file" => handle_ui_scene_file(&state, &query).await,
        "/api/mcp-reglage" => handle_ui_mcp_setting(&state, &body).await,
        "/api/mcp-arreter" => handle_ui_mcp_stop_job(&state, &body).await,
        "/api/mcp-annuler" => handle_ui_mcp_undo(&state, &body).await,
        "/api/access-decide" => handle_ui_access_decide(&state, &body).await,
        "/api/film" if method == Method::POST => handle_ui_film_start(&state, body),
        "/api/film-etat" => handle_ui_film_status(&state, &body),
        "/api/film-fichier" => handle_ui_film_download(&state, &query),
        "/api/memoire" => handle_ui_memory(&state, &body),
        "/api/prefs" => handle_ui_prefs(&state, &method, &body),
        "/api/favoris" => handle_ui_favoris(&state, &method, &body),
        "/api/snippets" => handle_ui_snippets(&state, &query).await,
        "/api/update" => Json(state.update_info.read().unwrap().clone()).into_response(),
        "/api/update/check" => handle_ui_update_check(&state).await,
        "/api/update/install" => handle_ui_update_install(&state).await,
        "/api/action" => handle_ui_action(&state, &body).await,
        "/api/parcourir" => handle_ui_pick_start(&state, &body),
        "/api/parcourir-resultat" => handle_ui_pick_result(&state, &body),
        "/api/theme" => handle_ui_theme(&state, &body),
        "/api/langue" => handle_ui_lang(&state, &body),
        _ => (StatusCode::NOT_FOUND, Json(json!({ "erreur": "not found" }))).into_response(),
    };
    ui_security_headers(&mut resp, &embed_origins);
    resp
}

fn handle_ui_etat(state: &UiState) -> Response {
    let reg = load_supervisor_settings();
    let box_state = read_box_state();
    let act = read_activity(reg.port);
    let alive = act.as_ref().is_some_and(|a| is_process_alive(a.pid));
    let keep = read_keep_until();
    let op_g = state.op.lock().unwrap();
    let op_name = if op_g.running { op_g.name.as_str() } else { "" };
    let now = Local::now();
    let d = decide_supervisor(
        now,
        op_name,
        box_state.as_ref(),
        act.as_ref(),
        alive,
        &reg,
        keep,
        None,
    );

    let mut details = Vec::new();
    if let Some(bs) = &box_state {
        let sync_note = if bs.synchro {
            state.t("srv.detail.drive_sync", &[])
        } else {
            String::new()
        };
        details.push(format!(
            "{}{sync_note}",
            state.t("srv.detail.shared_folder", &[("dir", bs.dossier.clone())])
        ));
        if let Some(dt) = parse_local_datetime(&bs.started_at) {
            details.push(state.t(
                "srv.detail.started_at",
                &[("time", dt.format("%H:%M").to_string())],
            ));
        }
    }
    if d.state == "allume" && reg.auto_off {
        if let Some(rem) = d.remaining_minutes {
            details.push(state.t(
                "srv.detail.auto_off",
                &[("min", (rem.ceil().max(0.0) as i64).to_string())],
            ));
        }
    }
    if let Some(k) = keep {
        if k > now {
            details.push(state.t(
                "srv.detail.kept_until",
                &[("time", k.format("%H:%M").to_string())],
            ));
        }
    }
    details.push(state.t(
        "srv.detail.free_mem",
        &[("gb", format!("{:.1}", free_memory_gb()))],
    ));

    let free = !op_g.running;
    let instances = state.list_instances();
    let visual = match d.state {
        "abandonne" => "nettoyage",
        "eteint" if op_g.last_error => "erreur",
        other => other,
    };

    let upd = state.update_info.read().unwrap().clone();

    Json(json!({
        "etat": visual,
        "details": details,
        "msg": { "n": op_g.msg_n, "texte": op_g.msg_text, "erreur": op_g.msg_err },
        "update": upd,
        "boutons": {
            "allumer": box_state.is_none() && free,
            "eteindre": box_state.is_some() && free,
            "garder": d.state == "allume",
            "lien": d.state == "allume" || !instances.is_empty(),
            "cle": box_state.is_none() && free,
            "journal": true,
            "restaurer": true,
            "icone": false,
            "simple": true
        }
    }))
    .into_response()
}

fn handle_ui_config(state: &UiState) -> Response {
    let easy = load_json_object(&config_file());
    let bac_path = state.repo_root.join("bac-a-sable").join("config.json");
    let bac = load_json_object(&bac_path);
    let get_val = |obj: &Map<String, Value>, dotted: &str| -> String {
        let mut cur = obj.get(dotted.split('.').next().unwrap_or(""));
        for part in dotted.split('.').skip(1) {
            cur = cur.and_then(|v| v.get(part));
        }
        match cur {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Bool(b)) => if *b { "True" } else { "False" }.to_string(),
            Some(Value::Number(n)) => n.to_string(),
            Some(Value::Array(arr)) => arr
                .iter()
                .filter_map(|v| v.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(", "),
            _ => String::new(),
        }
    };

    let cpus = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let field = |k: &str, grp: &str, lbl: &str, help: &str, ty: &str, val: String, extra: Value| {
        let mut m = Map::new();
        m.insert("k".into(), json!(k));
        m.insert("groupe".into(), json!(state.t(grp, &[])));
        m.insert("libelle".into(), json!(state.t(lbl, &[])));
        m.insert("aide".into(), json!(help));
        m.insert("type".into(), json!(ty));
        m.insert("valeur".into(), json!(val));
        if let Some(ex) = extra.as_object() {
            for (ek, ev) in ex {
                m.insert(ek.clone(), ev.clone());
            }
        }
        Value::Object(m)
    };

    let champs = vec![
        field("easy:registre", "cfg.group.easy", "cfg.registry.label", &state.t("cfg.registry.help", &[]), "fichier", get_val(&easy, "registre"), json!({})),
        field("easy:driveGemini", "cfg.group.easy", "cfg.drive_gemini.label", &state.t("cfg.drive_gemini.help", &[]), "texte", get_val(&easy, "driveGemini"), json!({})),
        field("easy:lecture", "cfg.group.easy", "cfg.read_folders.label", &state.t("cfg.read_folders.help", &[]), "dossiers-map", {
            let mut clean = Map::new();
            if let Some(obj) = easy.get("lecture").and_then(|v| v.as_object()) {
                for (k, v) in obj {
                    if let Some(s) = v.as_str().filter(|s| !s.trim().is_empty()) {
                        clean.insert(k.clone(), Value::String(s.to_string()));
                    }
                }
            }
            serde_json::to_string(&Value::Object(clean)).unwrap_or_else(|_| "{}".into())
        }, json!({})),
        field("easy:tunnel", "cfg.group.easy", "cfg.tunnel.label", &state.t("cfg.tunnel.help", &[]), "choix", { let v = get_val(&easy, "tunnel"); if v.is_empty() { "cloudflare".into() } else { v } }, json!({
            "choix": [
                { "v": "funnel", "l": state.t("cfg.tunnel.funnel", &[]) },
                { "v": "cloudflare", "l": state.t("cfg.tunnel.cloudflare", &[]) },
                { "v": "none", "l": state.t("cfg.tunnel.none", &[]) }
            ]
        })),
        field("easy:portFunnel", "cfg.group.easy", "cfg.funnel_port.label", &state.t("cfg.funnel_port.help", &[]), "choix", { let v = get_val(&easy, "portFunnel"); if v.is_empty() { "auto".into() } else { v } }, json!({
            "choix": [
                { "v": "auto", "l": state.t("cfg.funnel_port.auto", &[]) },
                { "v": "443", "l": state.t("cfg.funnel_port.443", &[]) },
                { "v": "8443", "l": state.t("cfg.funnel_port.8443", &[]) },
                { "v": "10000", "l": state.t("cfg.funnel_port.10000", &[]) }
            ]
        })),
        field("easy:budgetAppelMs", "cfg.group.easy", "cfg.budget_ms.label", &state.t("cfg.budget_ms.help", &[]), "nombre", { let v = get_val(&easy, "budgetAppelMs"); if v.is_empty() { "15000".into() } else { v } }, json!({ "min": 3000, "max": 60000 })),
        field("easy:historyMaxChanges", "cfg.group.easy", "cfg.history_max.label", &state.t("cfg.history_max.help", &[]), "nombre", { let v = get_val(&easy, "historyMaxChanges"); if v.is_empty() { "1000".into() } else { v } }, json!({ "min": 10, "max": 10000 })),
        field("easy:disableShell", "cfg.group.easy", "cfg.disable_shell.label", &state.t("cfg.disable_shell.help", &[]), "oui-non", { let v = get_val(&easy, "disableShell"); if v.is_empty() { "True".into() } else { v } }, json!({})),
        field("easy:readOnly", "cfg.group.easy", "cfg.read_only.label", &state.t("cfg.read_only.help", &[]), "oui-non", { let v = get_val(&easy, "readOnly"); if v.is_empty() { "False".into() } else { v } }, json!({})),
        field("easy:trustMode", "cfg.group.easy", "cfg.trust_mode.label", &state.t("cfg.trust_mode.help", &[]), "choix", { let v = get_val(&easy, "trustMode"); if v.is_empty() { "standard".into() } else { v } }, json!({
            "choix": [
                { "v": "standard", "l": state.t("cfg.trust_mode.standard", &[]) },
                { "v": "undoable", "l": state.t("cfg.trust_mode.undoable", &[]) },
                { "v": "full", "l": state.t("cfg.trust_mode.full", &[]) }
            ]
        })),
        field("easy:allowOauth", "cfg.group.easy", "cfg.allow_oauth.label", &state.t("cfg.allow_oauth.help", &[]), "oui-non", { let v = get_val(&easy, "allowOauth"); if v.is_empty() { "False".into() } else { v } }, json!({})),
        field("easy:rules.autoDiscoverSkills", "cfg.group.rules", "cfg.auto_skills.label", &state.t("cfg.auto_skills.help", &[]), "oui-non", { let v = get_val(&easy, "rules.autoDiscoverSkills"); if v.is_empty() { "True".into() } else { v } }, json!({})),
        field("easy:rules.blockUnsafeGit", "cfg.group.rules", "cfg.unsafe_git.label", &state.t("cfg.unsafe_git.help", &[]), "oui-non", { let v = get_val(&easy, "rules.blockUnsafeGit"); if v.is_empty() { "True".into() } else { v } }, json!({})),
        field("easy:rules.skillDirs", "cfg.group.rules", "cfg.skill_dirs.label", &state.t("cfg.skill_dirs.help", &[]), "liste", get_val(&easy, "rules.skillDirs"), json!({})),
        field("easy:rules.blockedPaths", "cfg.group.rules", "cfg.blocked_paths.label", &state.t("cfg.blocked_paths.help", &[]), "liste", get_val(&easy, "rules.blockedPaths"), json!({})),
        field("easy:rules.readOnlyFiles", "cfg.group.rules", "cfg.readonly_files.label", &state.t("cfg.readonly_files.help", &[]), "liste", get_val(&easy, "rules.readOnlyFiles"), json!({})),
        field("easy:rules.warnOnRead", "cfg.group.rules", "cfg.warn_on_read.label", &state.t("cfg.warn_on_read.help", &[]), "liste", get_val(&easy, "rules.warnOnRead"), json!({})),
        field("easy:rules.blockedCommands", "cfg.group.rules", "cfg.blocked_commands.label", &state.t("cfg.blocked_commands.help", &[]), "liste", get_val(&easy, "rules.blockedCommands"), json!({})),
        field("easy:rules.preToolHook", "cfg.group.rules", "cfg.pre_hook.label", &state.t("cfg.pre_hook.help", &[]), "texte", get_val(&easy, "rules.preToolHook"), json!({})),
        field("easy:rules.postToolHook", "cfg.group.rules", "cfg.post_hook.label", &state.t("cfg.post_hook.help", &[]), "texte", get_val(&easy, "rules.postToolHook"), json!({})),
        field("easy:rules.instructionsFile", "cfg.group.rules", "cfg.instructions_file.label", &state.t("cfg.instructions_file.help", &[]), "fichier", get_val(&easy, "rules.instructionsFile"), json!({})),
        field("easy:rules.extraInstructions", "cfg.group.rules", "cfg.extra_instructions.label", &state.t("cfg.extra_instructions.help", &[]), "texte-long", get_val(&easy, "rules.extraInstructions"), json!({})),
        field("bac:superviseur.extinctionAuto", "cfg.group.auto", "cfg.auto_off.label", &state.t("cfg.auto_off.help", &[]), "oui-non", { let v = get_val(&bac, "superviseur.extinctionAuto"); if v.is_empty() { "True".into() } else { v } }, json!({})),
        field("bac:superviseur.delaiMinutes", "cfg.group.auto", "cfg.idle_min.label", &state.t("cfg.idle_min.help", &[]), "nombre", { let v = get_val(&bac, "superviseur.delaiMinutes"); if v.is_empty() { "15".into() } else { v } }, json!({ "min": 2, "max": 240 })),
        field("bac:superviseur.demarrageWindows", "cfg.group.auto", "cfg.win_startup.label", &state.t("cfg.win_startup.help", &[]), "oui-non", { let v = get_val(&bac, "superviseur.demarrageWindows"); if v.is_empty() { "True".into() } else { v } }, json!({})),
        field("easy:ui.trayIcon", "cfg.group.auto", "cfg.tray_icon.label", &state.t("cfg.tray_icon.help", &[]), "oui-non", { let v = get_val(&easy, "ui.trayIcon"); if v.is_empty() { "True".into() } else { v } }, json!({})),
        field("bac:dossierTravail", "cfg.group.sandbox", "cfg.work_dir.label", &state.t("cfg.work_dir.help", &[]), "dossier", get_val(&bac, "dossierTravail"), json!({})),
        field("bac:outils", "cfg.group.sandbox", "cfg.tools_dir.label", &state.t("cfg.tools_dir.help", &[]), "dossier", get_val(&bac, "outils"), json!({})),
        field("bac:drive.distant", "cfg.group.sandbox", "cfg.rclone_remote.label", &state.t("cfg.rclone_remote.help", &[]), "texte", get_val(&bac, "drive.distant"), json!({})),
        field("bac:drive.sauvegardes", "cfg.group.sandbox", "cfg.backups_dir.label", &state.t("cfg.backups_dir.help", &[]), "dossier", get_val(&bac, "drive.sauvegardes"), json!({})),
        field("bac:drive.maxSuppressions", "cfg.group.sandbox", "cfg.max_deletes.label", &state.t("cfg.max_deletes.help", &[]), "nombre", { let v = get_val(&bac, "drive.maxSuppressions"); if v.is_empty() { "50".into() } else { v } }, json!({ "min": 0, "max": 100000 })),
        field("bac:cpus", "cfg.group.sandbox", "cfg.cpus.label", &state.t("cfg.cpus.help", &[("cpus", cpus.to_string())]), "nombre", { let v = get_val(&bac, "cpus"); if v.is_empty() { "4".into() } else { v } }, json!({ "min": 1, "max": cpus })),
        field("bac:memoire", "cfg.group.sandbox", "cfg.memory.label", &state.t("cfg.memory.help", &[]), "texte", { let v = get_val(&bac, "memoire"); if v.is_empty() { "6g".into() } else { v } }, json!({})),
        field("bac:port", "cfg.group.sandbox", "cfg.port.label", &state.t("cfg.port.help", &[]), "nombre", { let v = get_val(&bac, "port"); if v.is_empty() { "9494".into() } else { v } }, json!({ "min": 1024, "max": 65535 })),
        field("bac:image", "cfg.group.sandbox", "cfg.image.label", &state.t("cfg.image.help", &[]), "texte", { let v = get_val(&bac, "image"); if v.is_empty() { "node:22-bookworm".into() } else { v } }, json!({})),
        field("bac:conteneurTravail", "cfg.group.sandbox", "cfg.work_container.label", &state.t("cfg.work_container.help", &[]), "texte", { let v = get_val(&bac, "conteneurTravail"); if v.is_empty() { "bas-travail".into() } else { v } }, json!({})),
        field("bac:conteneurGarde", "cfg.group.sandbox", "cfg.guard_container.label", &state.t("cfg.guard_container.help", &[]), "texte", { let v = get_val(&bac, "conteneurGarde"); if v.is_empty() { "bas-garde".into() } else { v } }, json!({})),
        field("bac:volumeCaches", "cfg.group.sandbox", "cfg.caches_volume.label", &state.t("cfg.caches_volume.help", &[]), "texte", { let v = get_val(&bac, "volumeCaches"); if v.is_empty() { "bas-caches".into() } else { v } }, json!({})),
    ];

    let prefs = state.get_ui_prefs();
    let chosen_theme = prefs
        .get("theme")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| {
            state
                .themes
                .first()
                .and_then(|t| t["id"].as_str())
                .unwrap_or("neon-planetaire")
                .to_string()
        });
    let last_dir = prefs
        .get("dernierDossier")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let reg = load_supervisor_settings();
    let mut recents = load_recent_projects();
    if !reg.work_dir.is_empty() && !recents.contains(&reg.work_dir) {
        recents.push(reg.work_dir);
    }

    let favoris: Vec<String> = prefs
        .get("favoris")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    let update = state.update_info.read().unwrap().clone();
    let host_tasks: Vec<Value> = crate::config::load_rules()
        .tasks
        .into_iter()
        .map(|t| {
            json!({
                "name": t.name,
                "program": t.program,
                "args": t.args.join(" "),
                "policy": t.policy,
            })
        })
        .collect();

    Json(json!({
        "version": APP_VERSION,
        "champs": champs,
        "themes": *state.themes,
        "theme": chosen_theme,
        "langue": state.current_lang(),
        "dossier": last_dir,
        "ffmpeg": state.has_ffmpeg,
        "recents": recents,
        "favoris": favoris,
        "prefs": prefs,
        "update": update,
        "hostTasks": host_tasks,
    }))
    .into_response()
}

fn set_nested(obj: &mut Map<String, Value>, dotted: &str, val: Value) {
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
        set_nested(sub, &parts[1..].join("."), val);
    }
}

fn handle_ui_save_settings(state: &UiState, body: &Bytes) -> Response {
    let payload: Map<String, Value> = serde_json::from_slice(body).unwrap_or_default();
    let mut easy = load_json_object(&config_file());
    let bac_path = state.repo_root.join("bac-a-sable").join("config.json");
    let mut bac = load_json_object(&bac_path);
    let mut touched_easy = false;
    let mut touched_bac = false;
    let mut startup_extra = String::new();

    let mut errors: Vec<String> = Vec::new();
    for (k, v) in payload {
        if k == "easy:lecture" {
            let map_val: Result<Map<String, Value>, _> = match v {
                Value::Object(m) => Ok(m),
                Value::String(s) if s.trim().is_empty() => Ok(Map::new()),
                Value::String(s) => serde_json::from_str::<Map<String, Value>>(&s),
                _ => Ok(Map::new()),
            };
            let lbl = state.t("cfg.read_folders.label", &[]);
            match map_val {
                Err(e) => errors.push(state.t("err.field_custom", &[("label", lbl), ("err", e.to_string())])),
                Ok(raw_map) => {
                    let mut clean = Map::new();
                    for (alias, pv) in raw_map {
                        let a = alias.trim().to_string();
                        let p_raw = pv.as_str().unwrap_or("").trim().to_string();
                        if a.is_empty() && p_raw.is_empty() {
                            continue;
                        }
                        let valid_alias = !a.is_empty()
                            && a.len() <= 40
                            && a.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-');
                        if !valid_alias {
                            errors.push(state.t("err.field_alias_invalid", &[("label", lbl.clone()), ("alias", a)]));
                            continue;
                        }
                        let expanded = crate::config::expand_env_vars(&p_raw);
                        if expanded.is_empty() || !std::path::Path::new(&expanded).is_dir() {
                            errors.push(state.t("err.field_dir_not_found", &[("label", lbl.clone()), ("path", expanded)]));
                            continue;
                        }
                        let resolved = fs::canonicalize(&expanded)
                            .map(|p| {
                                let s = p.to_string_lossy().into_owned();
                                s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
                            })
                            .unwrap_or(expanded);
                        clean.insert(a, Value::String(resolved));
                    }
                    if errors.is_empty() {
                        easy.insert("lecture".to_string(), Value::Object(clean));
                        touched_easy = true;
                    }
                }
            }
            continue;
        }
        let s = match v {
            Value::String(st) => st,
            Value::Bool(b) => if b { "True" } else { "False" }.to_string(),
            Value::Number(n) => n.to_string(),
            _ => continue,
        };
        let parsed_val = if s == "True" || s == "true" {
            Value::Bool(true)
        } else if s == "False" || s == "false" {
            Value::Bool(false)
        } else if let Ok(n) = s.parse::<i64>() {
            json!(n)
        } else {
            json!(s)
        };
        if let Some(rest) = k.strip_prefix("easy:") {
            if matches!(rest, "rules.skillDirs" | "rules.blockedPaths" | "rules.readOnlyFiles" | "rules.warnOnRead" | "rules.blockedCommands") {
                let items: Vec<Value> = s
                    .split([',', ';'])
                    .map(|x| x.trim())
                    .filter(|x| !x.is_empty())
                    .map(|x| Value::String(x.to_string()))
                    .collect();
                set_nested(&mut easy, rest, Value::Array(items));
                touched_easy = true;
                continue;
            }
            if rest == "portFunnel" {
                let raw = s.trim();
                if !matches!(raw, "auto" | "443" | "8443" | "10000") {
                    let lbl = state.t("cfg.funnel_port.label", &[]);
                    errors.push(state.t("err.field_unknown_choice", &[("label", lbl), ("val", raw.to_string())]));
                    continue;
                }
                set_nested(&mut easy, rest, Value::String(raw.to_string()));
                touched_easy = true;
                continue;
            }
            if rest == "trustMode" {
                let raw = s.trim();
                if !matches!(raw, "standard" | "undoable" | "full") {
                    let lbl = state.t("cfg.trust_mode.label", &[]);
                    errors.push(state.t("err.field_unknown_choice", &[("label", lbl), ("val", raw.to_string())]));
                    continue;
                }
                set_nested(&mut easy, rest, Value::String(raw.to_string()));
                touched_easy = true;
                continue;
            }
            if rest == "budgetAppelMs" {
                let n = s.trim().parse::<i64>().unwrap_or(-1);
                if !(3000..=60000).contains(&n) {
                    let lbl = state.t("cfg.budget_ms.label", &[]);
                    errors.push(state.t("err.field_int_range", &[("label", lbl), ("min", "3000".into()), ("max", "60000".into())]));
                    continue;
                }
                set_nested(&mut easy, rest, json!(n));
                touched_easy = true;
                continue;
            }
            if rest == "historyMaxChanges" {
                let n = s.trim().parse::<i64>().unwrap_or(-1);
                if !(10..=10000).contains(&n) {
                    let lbl = state.t("cfg.history_max.label", &[]);
                    errors.push(state.t("err.field_int_range", &[("label", lbl), ("min", "10".into()), ("max", "10000".into())]));
                    continue;
                }
                set_nested(&mut easy, rest, json!(n));
                touched_easy = true;
                continue;
            }
            if rest == "rules.instructionsFile" {
                let raw = s.trim();
                if !raw.is_empty() {
                    let expanded = crate::config::expand_env_vars(raw);
                    if !std::path::Path::new(&expanded).is_file() {
                        let lbl = state.t("cfg.instructions_file.label", &[]);
                        errors.push(state.t("err.field_file_not_found", &[("label", lbl), ("path", expanded)]));
                        continue;
                    }
                }
            }
            set_nested(&mut easy, rest, parsed_val);
            touched_easy = true;
        } else if let Some(rest) = k.strip_prefix("bac:") {
            if rest == "outils" {
                let raw = s.trim();
                if !raw.is_empty() {
                    let expanded = crate::config::expand_env_vars(raw);
                    if !std::path::Path::new(&expanded).is_dir() {
                        let lbl = state.t("cfg.tools_dir.label", &[]);
                        errors.push(state.t("err.field_dir_not_found", &[("label", lbl), ("path", expanded)]));
                        continue;
                    }
                }
                set_nested(&mut bac, rest, Value::String(raw.to_string()));
                touched_bac = true;
                continue;
            }
            if matches!(rest, "conteneurTravail" | "conteneurGarde" | "volumeCaches") {
                let raw = s.trim();
                let valid = !raw.is_empty()
                    && raw.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
                    && raw.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
                if !valid {
                    let (lk, hk) = match rest {
                        "conteneurTravail" => ("cfg.work_container.label", "cfg.work_container.help"),
                        "conteneurGarde" => ("cfg.guard_container.label", "cfg.guard_container.help"),
                        _ => ("cfg.caches_volume.label", "cfg.caches_volume.help"),
                    };
                    errors.push(state.t("err.field_pattern", &[("label", state.t(lk, &[])), ("help", state.t(hk, &[]))]));
                    continue;
                }
                set_nested(&mut bac, rest, Value::String(raw.to_string()));
                touched_bac = true;
                continue;
            }
            if rest == "superviseur.demarrageWindows" {
                let res = ensure_startup_entry(parsed_val.as_bool().unwrap_or(false));
                startup_extra = format!(" ({res})");
            }
            set_nested(&mut bac, rest, parsed_val);
            touched_bac = true;
        }
    }
    if !errors.is_empty() {
        return Json(json!({ "ok": false, "erreurs": errors })).into_response();
    }

    if touched_easy {
        let cfg_p = config_file();
        if cfg_p.is_file() {
            let _ = fs::copy(&cfg_p, cfg_p.with_extension("json.bak"));
        }
        if let Ok(bytes) = serde_json::to_vec_pretty(&Value::Object(easy)) {
            let _ = write_atomic(&cfg_p, &bytes, false);
            crate::config::invalidate_config_caches();
        }
    }
    if touched_bac {
        if bac_path.is_file() {
            let _ = fs::copy(&bac_path, bac_path.with_extension("json.bak"));
        }
        if let Ok(bytes) = serde_json::to_vec_pretty(&Value::Object(bac)) {
            let _ = write_atomic(&bac_path, &bytes, false);
        }
    }

    Json(json!({
        "ok": true,
        "message": state.t("srv.save.ok", &[("extra", startup_extra)])
    }))
    .into_response()
}

async fn handle_ui_mcp(state: &UiState, query: &HashMap<String, String>) -> Response {
    let target_port = query
        .get("port")
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let sess = query.get("session").map(|s| s.as_str()).unwrap_or("");
    let mut all = state.list_instances();
    let permanentes = build_permanentes_json(state, &all);
    if all.is_empty() {
        return Json(json!({ "enMarche": false, "instances": [], "permanentes": permanentes })).into_response();
    }
    if target_port > 0 {
        if let Some(pos) = all.iter().position(|r| r.port == target_port) {
            let preferred = all.remove(pos);
            all.insert(0, preferred);
        }
    }
    let route = if sess.is_empty() {
        "dashboard".to_string()
    } else {
        format!(
            "dashboard?session={}",
            percent_encoding::utf8_percent_encode(sess, percent_encoding::NON_ALPHANUMERIC)
        )
    };
    let mut picked: Option<(AdminRecord, Value)> = None;
    let mut last_err = String::new();
    for cand in all.clone() {
        match state.call_mcp_admin(&route, None, cand.port).await {
            Ok(Some(v)) => {
                picked = Some((cand, v));
                break;
            }
            Ok(None) => {}
            Err(e) => {
                last_err = e.to_string();
                let p = crate::config::admin_file(cand.port);
                if let Ok(meta) = fs::metadata(&p) {
                    if meta.modified().ok().and_then(|m| m.elapsed().ok()).is_some_and(|el| el.as_secs() > 15) {
                        let _ = fs::remove_file(&p);
                        all.retain(|r| r.port != cand.port);
                        state.invalidate_instances_cache();
                    }
                }
            }
        }
    }
    let Some((target, d)) = picked else {
        if all.is_empty() {
            return Json(json!({ "enMarche": false, "instances": [], "permanentes": permanentes })).into_response();
        }
        return Json(json!({
            "enMarche": false,
            "instances": [],
            "permanentes": permanentes,
            "erreur": state.t("srv.err.mcp_down", &[("err", last_err)])
        }))
        .into_response();
    };

    let inst: Vec<Value> = all
        .iter()
        .map(|r| {
            json!({
                "port": r.port,
                "dossier": r.project,
                "sandbox": r.sandbox,
                "actif": r.port == target.port,
            })
        })
        .collect();

    let fmt_time = |iso: &str| {
        parse_local_datetime(iso)
            .map(|dt| dt.format("%H:%M:%S").to_string())
            .unwrap_or_else(|| iso.to_string())
    };

    let derniers: Vec<Value> = d["recentCalls"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .take(20)
        .map(|c| {
            json!({
                "id": c["id"],
                "heure": fmt_time(c["ts"].as_str().unwrap_or("")),
                "outil": c["tool"],
                "ok": c["ok"],
                "ms": c["ms"],
                "cible": c["cible"],
                "isBatch": c["isBatch"].as_bool().unwrap_or(false),
                "sessionId": c["sessionId"],
            })
        })
        .collect();

    let en_cours: Vec<Value> = d["activeCalls"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|c| {
            json!({
                "id": c["id"],
                "outil": c["tool"],
                "cible": c["cible"],
                "debut": c["debut"],
                "isBatch": c["isBatch"].as_bool().unwrap_or(false),
                "sessionId": c["sessionId"],
            })
        })
        .collect();

    let changements: Vec<Value> = d["changes"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|c| {
            json!({
                "id": c["id"],
                "heure": fmt_time(c["ts"].as_str().unwrap_or("")),
                "resume": c["summary"],
                "annule": c["undone"],
                "sessionId": c["sessionId"],
            })
        })
        .collect();

    let taches: Vec<Value> = d["jobs"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|j| j["status"].as_str() == Some("running"))
        .map(|j| json!({ "id": j["id"], "commande": j["command"] }))
        .collect();

    Json(json!({
        "enMarche": true,
        "port": target.port,
        "sandbox": d["sandbox"],
        "instances": inst,
        "permanentes": permanentes,
        "sessions": d["sessions"],
        "dossier": d["project"],
        "lien": d["mcpUrl"],
        "lienSse": d["sseUrl"],
        "tunnel": d["tunnelMode"],
        "tunnelErreur": d["tunnelError"],
        "minutes": d["uptimeSec"].as_u64().unwrap_or(0) / 60,
        "appels": d["totalCalls"],
        "erreurs": d["totalErrors"],
        "lectureSeule": d["readOnly"],
        "shell": !d["disableShell"].as_bool().unwrap_or(true),
        "horsDossier": d["skipJail"],
        "trustMode": d["trustMode"],
        "toolsHash": d["toolsHash"],
        "taches": taches,
        "derniers": derniers,
        "enCours": en_cours,
        "changements": changements,
    }))
    .into_response()
}

async fn handle_ui_scene(state: &UiState, query: &HashMap<String, String>) -> Response {
    let target_port = query
        .get("port")
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let Some(inst) = state.pick_instance(target_port) else {
        return Json(json!({ "seq": 0, "evenements": [], "absent": true })).into_response();
    };
    let depuis = query.get("depuis").map(|s| s.as_str()).unwrap_or("0");
    let arbre = if query.get("arbre").map(|s| s == "1").unwrap_or(false) {
        "1"
    } else {
        "0"
    };
    let pre = if query.get("pre").map(|s| s == "1").unwrap_or(false) {
        "1"
    } else {
        "0"
    };
    let mut url = format!("http://127.0.0.1:{}/api/scene?depuis={depuis}&arbre={arbre}&pre={pre}", inst.port);
    if let Some(sess) = query.get("session").filter(|s| !s.is_empty()) {
        url.push_str("&session=");
        url.push_str(
            &percent_encoding::utf8_percent_encode(sess, percent_encoding::NON_ALPHANUMERIC)
                .to_string(),
        );
    }
    match state
        .http_client
        .get(&url)
        .header("X-Easy-Mcp-Admin", &inst.admin)
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        Ok(resp) => match resp.bytes().await {
            Ok(bytes) => (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
                bytes,
            )
                .into_response(),
            Err(e) => Json(json!({ "seq": 0, "evenements": [], "erreur": e.to_string() })).into_response(),
        },
        Err(e) => Json(json!({ "seq": 0, "evenements": [], "erreur": e.to_string() })).into_response(),
    }
}

async fn handle_ui_scene_file(state: &UiState, query: &HashMap<String, String>) -> Response {
    let target_port = query
        .get("port")
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let Some(inst) = state.pick_instance(target_port) else {
        return Json(json!({ "ok": false, "texte": null })).into_response();
    };
    let path_q = query.get("path").map(|s| s.as_str()).unwrap_or("");
    if path_q.is_empty() {
        return Json(json!({ "ok": false, "texte": null })).into_response();
    }
    let encoded = percent_encoding::utf8_percent_encode(path_q, percent_encoding::NON_ALPHANUMERIC)
        .to_string();
    let mut url = format!("http://127.0.0.1:{}/api/scene-file?path={encoded}", inst.port);
    if let Some(off) = query.get("offset").and_then(|s| s.parse::<usize>().ok()) {
        url.push_str(&format!("&offset={off}"));
    }
    if let Some(lim) = query.get("limit").and_then(|s| s.parse::<usize>().ok()) {
        url.push_str(&format!("&limit={lim}"));
    }
    if query.get("raw").map(|s| s == "1" || s == "true").unwrap_or(false) {
        url.push_str("&raw=1");
    }
    match state
        .http_client
        .get(&url)
        .header("X-Easy-Mcp-Admin", &inst.admin)
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        Ok(resp) => match resp.bytes().await {
            Ok(bytes) => (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
                bytes,
            )
                .into_response(),
            Err(_) => Json(json!({ "ok": false, "texte": null })).into_response(),
        },
        Err(_) => Json(json!({ "ok": false, "texte": null })).into_response(),
    }
}

async fn handle_ui_mcp_setting(state: &UiState, body: &Bytes) -> Response {
    let b: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
    let port = b.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
    let mut patch = Map::new();
    for k in ["readOnly", "disableShell", "skipJail"] {
        if let Some(v) = b.get(k).and_then(|x| x.as_bool()) {
            patch.insert(k.into(), json!(v));
        }
    }
    if patch.is_empty() {
        return Json(json!({ "ok": false, "message": state.t("srv.err.mcp_unknown", &[]) })).into_response();
    }
    match state.call_mcp_admin("settings", Some(Value::Object(patch)), port).await {
        Ok(Some(_)) => Json(json!({ "ok": true, "message": state.t("srv.mcp_saved", &[]) })).into_response(),
        Ok(None) => Json(json!({ "ok": false, "message": state.t("srv.err.mcp_not_running", &[]) })).into_response(),
        Err(e) => Json(json!({ "ok": false, "message": state.t("srv.err.mcp_down", &[("err", e.to_string())]) })).into_response(),
    }
}

async fn handle_ui_mcp_stop_job(state: &UiState, body: &Bytes) -> Response {
    let b: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
    let port = b.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
    let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
    match state.call_mcp_admin("stop-job", Some(json!({ "id": id })), port).await {
        Ok(Some(r)) if r["success"].as_bool().unwrap_or(false) => {
            Json(json!({ "ok": true, "message": state.t("srv.job_stopped", &[]) })).into_response()
        }
        Ok(_) => Json(json!({ "ok": false, "message": state.t("srv.err.job_not_found", &[]) })).into_response(),
        Err(e) => Json(json!({ "ok": false, "message": state.t("srv.err.job_stop_failed", &[("err", e.to_string())]) })).into_response(),
    }
}

async fn handle_ui_mcp_undo(state: &UiState, body: &Bytes) -> Response {
    let b: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
    let port = b.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
    let id = b.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
    match state.call_mcp_admin("undo", Some(json!({ "id": id })), port).await {
        Ok(Some(r)) if r["success"].as_bool().unwrap_or(false) => {
            Json(json!({ "ok": true, "message": r["message"] })).into_response()
        }
        Ok(Some(r)) => Json(json!({ "ok": false, "message": r["error"] })).into_response(),
        Ok(None) => Json(json!({ "ok": false, "message": state.t("srv.err.mcp_not_running", &[]) })).into_response(),
        Err(e) => Json(json!({ "ok": false, "message": e.to_string() })).into_response(),
    }
}

async fn handle_ui_access_decide(state: &UiState, body: &Bytes) -> Response {
    let b: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
    let port = b.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
    let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let decision = b.get("decision").and_then(|v| v.as_str()).unwrap_or("deny");
    let note = b.get("note").and_then(|v| v.as_str()).unwrap_or("");
    match state
        .call_mcp_admin(
            "access-requests/decide",
            Some(json!({ "id": id, "decision": decision, "note": note })),
            port,
        )
        .await
    {
        Ok(Some(r)) if r["success"].as_bool().unwrap_or(false) => {
            Json(json!({ "ok": true, "request": r["request"] })).into_response()
        }
        Ok(Some(r)) => Json(json!({ "ok": false, "message": r["error"] })).into_response(),
        Ok(None) => Json(json!({ "ok": false, "message": state.t("srv.err.mcp_not_running", &[]) })).into_response(),
        Err(e) => Json(json!({ "ok": false, "message": e.to_string() })).into_response(),
    }
}

fn handle_ui_film_start(state: &UiState, body: Bytes) -> Response {
    let id = random_hex(12);
    let dir = std::env::temp_dir().join(format!("easy-mcp-film-{id}"));
    if fs::create_dir_all(&dir).is_err() || fs::write(dir.join("source"), &body).is_err() {
        return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "erreur": "write failed" }))).into_response();
    }
    state.films.lock().unwrap().insert(
        id.clone(),
        FilmJob {
            dir: dir.clone(),
            done: false,
            ok: false,
            encoder: String::new(),
            error: String::new(),
        },
    );

    let films = state.films.clone();
    let job_id = id.clone();
    tokio::spawn(async move {
        let res = encode_vfr_h264(&dir).await;
        if let Some(job) = films.lock().unwrap().get_mut(&job_id) {
            job.done = true;
            match res {
                Ok(enc) => {
                    job.ok = true;
                    job.encoder = enc;
                }
                Err(e) => {
                    job.ok = false;
                    job.error = e.to_string();
                    let _ = fs::remove_dir_all(&job.dir);
                }
            }
        }
    });

    Json(json!({ "id": id })).into_response()
}

/// Cross-platform VFR H.264 re-encoder (replaces `interface/film.ps1`).
/// Tries hardware encoders first (NVENC / AMF / QSV on Windows/Linux, VideoToolbox on macOS, VAAPI on Linux),
/// then falls back to `libx264`.
async fn encode_vfr_h264(dir: &Path) -> Result<String> {
    let source = dir.join("source");
    let output = dir.join("film.mp4");
    let probe = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height",
            "-of",
            "csv=p=0",
        ])
        .arg(&source)
        .output()
        .await?;
    let dims = String::from_utf8_lossy(&probe.stdout).trim().to_string();
    let mut parts = dims.split(',');
    let w: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let h: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    if w == 0 || h == 0 {
        anyhow::bail!("unreadable recording");
    }
    let w_even = (w + 1) & !1;
    let h_even = (h + 1) & !1;
    let vf = format!(
        "scale={w_even}:{h_even}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad={w_even}:{h_even}:-1:-1,format=yuv420p"
    );

    let mut encoders: Vec<(&str, Vec<&str>)> = Vec::new();
    #[cfg(target_os = "macos")]
    encoders.push(("h264_videotoolbox", vec!["-q:v", "65", "-profile:v", "high", "-g", "120"]));
    encoders.push(("h264_nvenc", vec!["-preset", "p5", "-rc", "vbr", "-cq", "26", "-b:v", "0", "-maxrate", "6M", "-bufsize", "12M", "-profile:v", "high", "-g", "120"]));
    encoders.push(("h264_amf", vec!["-quality", "balanced", "-rc", "cqp", "-qp_i", "26", "-qp_p", "28", "-profile:v", "high", "-g", "120"]));
    encoders.push(("h264_qsv", vec!["-preset", "medium", "-global_quality", "26", "-profile:v", "high", "-g", "120"]));
    encoders.push(("libx264", vec!["-preset", "veryfast", "-crf", "25", "-maxrate", "6M", "-bufsize", "12M", "-profile:v", "high", "-tune", "animation", "-g", "120"]));

    let mut last_err = String::new();
    for (enc, opts) in encoders {
        let mut cmd = Command::new("ffmpeg");
        cmd.args(["-v", "error", "-y", "-fflags", "+genpts", "-i"])
            .arg(&source)
            .args(["-an", "-vf", &vf, "-fps_mode", "vfr", "-c:v", enc])
            .args(&opts)
            .args(["-movflags", "+faststart"])
            .arg(&output);
        if let Ok(out) = cmd.output().await {
            if out.status.success() {
                return Ok(enc.to_string());
            }
            last_err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        }
    }
    anyhow::bail!("no video encoder worked: {last_err}")
}

fn handle_ui_film_status(state: &UiState, body: &Bytes) -> Response {
    let b: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
    let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let mut films = state.films.lock().unwrap();
    let Some(job) = films.get(id) else {
        return Json(json!({ "fini": true, "ok": false, "erreur": "unknown recording" })).into_response();
    };
    if !job.done {
        return Json(json!({ "fini": false })).into_response();
    }
    if job.ok {
        Json(json!({ "fini": true, "ok": true, "encodeur": job.encoder })).into_response()
    } else {
        let err = job.error.clone();
        films.remove(id);
        Json(json!({ "fini": true, "ok": false, "erreur": err })).into_response()
    }
}

fn handle_ui_film_download(state: &UiState, query: &HashMap<String, String>) -> Response {
    let id = query.get("id").map(|s| s.as_str()).unwrap_or("");
    let job = state.films.lock().unwrap().remove(id);
    let Some(j) = job else {
        return (StatusCode::NOT_FOUND, Json(json!({ "erreur": "unknown recording" }))).into_response();
    };
    let bytes = fs::read(j.dir.join("film.mp4")).unwrap_or_default();
    let _ = fs::remove_dir_all(&j.dir);
    (StatusCode::OK, [(header::CONTENT_TYPE, "video/mp4")], bytes).into_response()
}

fn handle_ui_memory(state: &UiState, body: &Bytes) -> Response {
    let b: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
    if let Some(d) = b.get("dossier").and_then(|v| v.as_str()) {
        state.set_ui_pref("dernierDossier", json!(d));
    }
    if let Some(f) = b.get("fenetre") {
        state.set_ui_pref("fenetre", f.clone());
    }
    Json(json!({ "ok": true })).into_response()
}

async fn handle_ui_action(state: &UiState, body: &Bytes) -> Response {
    let b: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
    let nom = b.get("nom").and_then(|v| v.as_str()).unwrap_or("");
    if !matches!(nom, "lien" | "journal" | "ouvrir-dossier" | "garder") {
        state.invalidate_instances_cache();
    }

    match nom {
        "allumer" => {
            let dir = b.get("dossier").and_then(|v| v.as_str()).unwrap_or("").trim();
            if dir.is_empty() || !Path::new(dir).is_dir() {
                return Json(json!({ "ok": false, "message": state.t("srv.err.folder_missing", &[]) })).into_response();
            }
            {
                let mut op = state.op.lock().unwrap();
                if op.running {
                    return Json(json!({ "ok": false, "message": state.t("srv.err.op_running", &[]) })).into_response();
                }
                op.running = true;
                op.name = "allumage".to_string();
            }
            add_recent_project(dir);
            let dir_owned = dir.to_string();
            let st = state.clone();
            tokio::spawn(async move {
                let res = start_sandbox(Some(&dir_owned)).await;
                let mut op = st.op.lock().unwrap();
                op.running = false;
                match res {
                    Ok(_) => {
                        op.last_error = false;
                        op.set_msg(st.t("srv.started_clipboard", &[]), false);
                    }
                    Err(e) => {
                        op.last_error = true;
                        op.set_msg(e.to_string(), true);
                    }
                }
            });
            Json(json!({ "ok": true, "message": state.t("srv.act.starting", &[]) })).into_response()
        }
        "eteindre" => {
            {
                let mut op = state.op.lock().unwrap();
                if op.running {
                    return Json(json!({ "ok": false, "message": state.t("srv.err.op_running", &[]) })).into_response();
                }
                op.running = true;
                op.name = "extinction".to_string();
            }
            let st = state.clone();
            tokio::spawn(async move {
                let res = stop_sandbox(false).await;
                let mut op = st.op.lock().unwrap();
                op.running = false;
                match res {
                    Ok(_) => {
                        op.last_error = false;
                        op.set_msg(st.t("srv.stopped", &[]), false);
                    }
                    Err(e) => {
                        op.last_error = true;
                        op.set_msg(e.to_string(), true);
                    }
                }
            });
            Json(json!({ "ok": true, "message": state.t("srv.act.stopping", &[]) })).into_response()
        }
        "garder" => {
            let until = Local::now() + chrono::Duration::hours(1);
            let data = json!({ "garderJusqua": until.format("%Y-%m-%dT%H:%M:%S").to_string() });
            let _ = write_atomic(
                &supervisor_state_file(),
                serde_json::to_string(&data).unwrap().as_bytes(),
                false,
            );
            Json(json!({
                "ok": true,
                "message": state.t("srv.act.kept", &[("time", until.format("%H:%M").to_string())])
            }))
            .into_response()
        }
        "lien" => {
            let port = b.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
            let mut link = state
                .call_mcp_admin("dashboard", None, port)
                .await
                .ok()
                .flatten()
                .and_then(|d| d["mcpUrl"].as_str().map(|s| s.to_string()));
            if link.is_none() {
                link = get_funnel_mcp_link();
            }
            if let Some(l) = link {
                copy_to_clipboard(&l);
                Json(json!({ "ok": true, "message": state.t("srv.act.link_copied", &[]) })).into_response()
            } else {
                Json(json!({ "ok": false, "message": state.t("srv.err.link_missing", &[]) })).into_response()
            }
        }
        "arreter-instance" => {
            let port = b.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
            let Some(inst) = state.pick_instance(port) else {
                return Json(json!({ "ok": false, "message": state.t("srv.err.mcp_not_running", &[]) })).into_response();
            };
            if inst.sandbox {
                return Json(json!({ "ok": false, "message": state.t("srv.err.use_stop_sandbox", &[]) })).into_response();
            }
            match state.call_mcp_admin("shutdown", Some(json!({})), inst.port).await {
                Ok(_) => {
                    // Clean up Tailscale Funnel path if this port belongs to a permanent project.
                    if let Some(perm) = load_permanent_instances().into_iter().find(|p| p.port == inst.port) {
                        let slug_owned = perm.slug;
                        tokio::task::spawn_blocking(move || remove_funnel_path(&slug_owned));
                    }
                    Json(json!({ "ok": true, "message": state.t("srv.act.instance_stopped", &[("port", inst.port.to_string())]) })).into_response()
                }
                Err(e) => Json(json!({ "ok": false, "message": e.to_string() })).into_response(),
            }
        }
        "simple" => {
            let dir = b.get("dossier").and_then(|v| v.as_str()).unwrap_or("").trim();
            if dir.is_empty() || !Path::new(dir).is_dir() {
                return Json(json!({ "ok": false, "message": state.t("srv.err.folder_missing", &[]) })).into_response();
            }
            let canon = fs::canonicalize(dir)
                .map(|p| crate::config::display_path(&p))
                .unwrap_or_else(|_| dir.to_string());
            // Reuse an existing permanent folder entry so its stable slug, port, token, and Funnel URL stay unchanged.
            if let Some(perm) = load_permanent_instances()
                .into_iter()
                .find(|i| i.folder.eq_ignore_ascii_case(&canon))
            {
                if state.list_instances().iter().any(|r| r.port == perm.port) {
                    return Json(json!({ "ok": true, "message": state.t("srv.act.perm_started", &[("slug", perm.slug)]) })).into_response();
                }
                if spawn_permanent_instance(&perm) {
                    add_recent_project(&canon);
                    return Json(json!({ "ok": true, "message": state.t("srv.act.perm_started", &[("slug", perm.slug)]) })).into_response();
                }
            }
            let port = find_free_port(9494);
            if let Ok(exe) = std::env::current_exe() {
                let _ = std::process::Command::new(exe)
                    .args(["serve", dir, "--port", &port.to_string(), "--no-open"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
                add_recent_project(dir);
                Json(json!({ "ok": true, "message": state.t("srv.act.simple_started", &[("dir", dir.to_string())]) })).into_response()
            } else {
                Json(json!({ "ok": false, "message": "failed to locate executable" })).into_response()
            }
        }
        "ajouter-permanente" => {
            let dir = b.get("dossier").and_then(|v| v.as_str()).unwrap_or("").trim();
            if dir.is_empty() || !Path::new(dir).is_dir() {
                return Json(json!({ "ok": false, "message": state.t("srv.err.folder_missing", &[]) })).into_response();
            }
            let canon = fs::canonicalize(dir)
                .map(|p| crate::config::display_path(&p))
                .unwrap_or_else(|_| dir.to_string());
            let mut list = load_permanent_instances();
            if list.iter().any(|i| i.folder.eq_ignore_ascii_case(&canon)) {
                return Json(json!({ "ok": false, "message": state.t("srv.err.perm_exists", &[]) })).into_response();
            }
            let raw_slug = b.get("slug").and_then(|v| v.as_str()).unwrap_or("").trim();
            let slug = unique_slug(if raw_slug.is_empty() { &canon } else { raw_slug }, &list);
            let port = next_permanent_port(&list);
            let inst = PermanentInstance {
                id: random_hex(8),
                slug: slug.clone(),
                folder: canon.clone(),
                port,
                token: random_hex(24),
                autostart: b.get("autostart").and_then(|v| v.as_bool()).unwrap_or(true),
            };
            list.push(inst.clone());
            if let Err(e) = save_permanent_instances(&list) {
                return Json(json!({ "ok": false, "message": e.to_string() })).into_response();
            }
            add_recent_project(&canon);
            let start_now = b.get("demarrer").and_then(|v| v.as_bool()).unwrap_or(true);
            if start_now {
                let _ = spawn_permanent_instance(&inst);
            }
            Json(json!({ "ok": true, "message": state.t("srv.act.perm_added", &[("slug", slug)]) })).into_response()
        }
        "demarrer-permanente" => {
            let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let list = load_permanent_instances();
            let Some(inst) = list.into_iter().find(|i| i.id == id) else {
                return Json(json!({ "ok": false, "message": state.t("srv.err.perm_not_found", &[]) })).into_response();
            };
            if !Path::new(&inst.folder).is_dir() {
                return Json(json!({ "ok": false, "message": state.t("srv.err.folder_missing", &[]) })).into_response();
            }
            if state.list_instances().iter().any(|r| r.port == inst.port) {
                return Json(json!({ "ok": true, "message": state.t("srv.act.perm_started", &[("slug", inst.slug)]) })).into_response();
            }
            if spawn_permanent_instance(&inst) {
                Json(json!({ "ok": true, "message": state.t("srv.act.perm_started", &[("slug", inst.slug)]) })).into_response()
            } else {
                Json(json!({ "ok": false, "message": "failed to locate executable" })).into_response()
            }
        }
        "arreter-permanente" => {
            let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let list = load_permanent_instances();
            let Some(inst) = list.into_iter().find(|i| i.id == id) else {
                return Json(json!({ "ok": false, "message": state.t("srv.err.perm_not_found", &[]) })).into_response();
            };
            if state.list_instances().iter().any(|r| r.port == inst.port) {
                let _ = state.call_mcp_admin("shutdown", Some(json!({})), inst.port).await;
            }
            let slug_owned = inst.slug.clone();
            tokio::task::spawn_blocking(move || remove_funnel_path(&slug_owned));
            Json(json!({ "ok": true, "message": state.t("srv.act.perm_stopped", &[("slug", inst.slug)]) })).into_response()
        }
        "supprimer-permanente" => {
            let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let mut list = load_permanent_instances();
            let Some(pos) = list.iter().position(|i| i.id == id) else {
                return Json(json!({ "ok": false, "message": state.t("srv.err.perm_not_found", &[]) })).into_response();
            };
            let inst = list.remove(pos);
            if state.list_instances().iter().any(|r| r.port == inst.port) {
                let _ = state.call_mcp_admin("shutdown", Some(json!({})), inst.port).await;
            }
            let slug_owned = inst.slug.clone();
            tokio::task::spawn_blocking(move || remove_funnel_path(&slug_owned));
            if let Err(e) = save_permanent_instances(&list) {
                return Json(json!({ "ok": false, "message": e.to_string() })).into_response();
            }
            Json(json!({ "ok": true, "message": state.t("srv.act.perm_removed", &[("slug", inst.slug)]) })).into_response()
        }
        "basculer-autostart" => {
            let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let mut list = load_permanent_instances();
            let Some(inst) = list.iter_mut().find(|i| i.id == id) else {
                return Json(json!({ "ok": false, "message": state.t("srv.err.perm_not_found", &[]) })).into_response();
            };
            inst.autostart = b.get("autostart").and_then(|v| v.as_bool()).unwrap_or(!inst.autostart);
            let enabled = inst.autostart;
            if let Err(e) = save_permanent_instances(&list) {
                return Json(json!({ "ok": false, "message": e.to_string() })).into_response();
            }
            let key = if enabled { "srv.act.perm_auto_on" } else { "srv.act.perm_auto_off" };
            Json(json!({ "ok": true, "message": state.t(key, &[]) })).into_response()
        }
        "demarrer-toutes-permanentes" => {
            let running_ports: std::collections::HashSet<u16> =
                state.list_instances().into_iter().map(|r| r.port).collect();
            let mut started = 0usize;
            for inst in load_permanent_instances() {
                if !running_ports.contains(&inst.port) && Path::new(&inst.folder).is_dir() && spawn_permanent_instance(&inst) {
                    started += 1;
                }
            }
            Json(json!({ "ok": true, "message": state.t("srv.act.perm_all_started", &[("count", started.to_string())]) })).into_response()
        }
        "arreter-toutes-permanentes" => {
            let running_ports: std::collections::HashSet<u16> =
                state.list_instances().into_iter().map(|r| r.port).collect();
            let mut stopped = 0usize;
            for inst in load_permanent_instances() {
                if running_ports.contains(&inst.port) {
                    if state.call_mcp_admin("shutdown", Some(json!({})), inst.port).await.is_ok() {
                        stopped += 1;
                    }
                    let slug_owned = inst.slug.clone();
                    tokio::task::spawn_blocking(move || remove_funnel_path(&slug_owned));
                }
            }
            Json(json!({ "ok": true, "message": state.t("srv.act.perm_all_stopped", &[("count", stopped.to_string())]) })).into_response()
        }
        "lien-permanente" => {
            let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let list = load_permanent_instances();
            let Some(inst) = list.into_iter().find(|i| i.id == id) else {
                return Json(json!({ "ok": false, "message": state.t("srv.err.perm_not_found", &[]) })).into_response();
            };
            let mut link = state
                .call_mcp_admin("dashboard", None, inst.port)
                .await
                .ok()
                .flatten()
                .and_then(|d| d["mcpUrl"].as_str().map(|s| s.to_string()));
            if link.is_none() {
                let mut host = state.funnel_host.read().unwrap().clone();
                if host.is_empty() {
                    if let Some(dns) = tailscale_dns_name().await {
                        *state.funnel_host.write().unwrap() = dns.clone();
                        host = dns;
                    }
                }
                if !host.is_empty() {
                    link = Some(format!("https://{host}/{}/mcp/{}", inst.slug, inst.token));
                }
            }
            if let Some(l) = link {
                copy_to_clipboard(&l);
                Json(json!({ "ok": true, "message": state.t("srv.act.perm_link_copied", &[("slug", inst.slug)]) })).into_response()
            } else {
                Json(json!({ "ok": false, "message": state.t("srv.err.link_missing", &[]) })).into_response()
            }
        }
        "journal" => {
            let log = supervisor_log_file();
            if log.is_file() {
                open_file_in_editor(&log);
                Json(json!({ "ok": true, "message": state.t("srv.act.log_opened", &[]) })).into_response()
            } else {
                Json(json!({ "ok": false, "message": state.t("srv.err.no_log", &[]) })).into_response()
            }
        }
        "cle" => {
            if read_box_state().is_some() {
                return Json(json!({ "ok": false, "message": state.t("srv.err.op_running", &[]) })).into_response();
            }
            let _ = load_or_create_token(None, true);
            Json(json!({ "ok": true, "message": state.t("srv.act.key_rotated", &[]) })).into_response()
        }
        "ouvrir-dossier" => {
            let dir = b.get("dossier").and_then(|v| v.as_str()).unwrap_or("").trim();
            if dir.is_empty() || !Path::new(dir).is_dir() {
                return Json(json!({ "ok": false, "message": state.t("srv.err.folder_missing", &[]) })).into_response();
            }
            open_folder_in_explorer(Path::new(dir));
            Json(json!({ "ok": true, "message": state.t("srv.act.folder_opened", &[]) })).into_response()
        }
        "reparer-tunnel" => {
            let target_id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let running_ports: std::collections::HashSet<u16> =
                state.list_instances().into_iter().map(|r| r.port).collect();
            let mut repaired = 0usize;
            for inst in load_permanent_instances() {
                if !target_id.is_empty() && inst.id != target_id {
                    continue;
                }
                if running_ports.contains(&inst.port) && ensure_funnel_path(inst.port, &inst.slug).await {
                    repaired += 1;
                }
            }
            refresh_funnel_routes(state).await;
            Json(json!({
                "ok": repaired > 0,
                "repaired": repaired,
                "message": if repaired > 0 {
                    state.t("srv.act.tunnel_repaired", &[("count", repaired.to_string())])
                } else {
                    state.t("srv.err.tunnel_repair_none", &[])
                }
            }))
            .into_response()
        }
        "tester-tache" => {
            let name = b.get("tache").and_then(|v| v.as_str()).unwrap_or("").trim();
            let cfg = load_config();
            let task_val = cfg
                .get("rules")
                .and_then(|r| r.get("tasks"))
                .and_then(|v| v.as_array())
                .and_then(|arr| {
                    arr.iter()
                        .find(|t| t.get("name").and_then(|x| x.as_str()) == Some(name))
                })
                .or_else(|| {
                    cfg.get("rules")
                        .and_then(|r| r.get("tasks"))
                        .and_then(|v| v.get(name))
                });
            let Some(task_val) = task_val else {
                return Json(json!({ "ok": false, "message": state.t("srv.err.task_not_found", &[("name", name.to_string())]) })).into_response();
            };
            let program = task_val.get("program").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            let args: Vec<String> = task_val
                .get("args")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
                .unwrap_or_default();
            if program.is_empty() {
                return Json(json!({ "ok": false, "message": "Empty program" })).into_response();
            }
            let out = tokio::time::timeout(
                Duration::from_secs(12),
                Command::new(&program)
                    .args(&args)
                    .stdin(Stdio::null())
                    .output(),
            )
            .await;
            match out {
                Ok(Ok(o)) => {
                    let stdout = String::from_utf8_lossy(&o.stdout).chars().take(1200).collect::<String>();
                    let stderr = String::from_utf8_lossy(&o.stderr).chars().take(1200).collect::<String>();
                    Json(json!({
                        "ok": o.status.success(),
                        "exitCode": o.status.code(),
                        "stdout": stdout,
                        "stderr": stderr,
                    }))
                    .into_response()
                }
                Ok(Err(e)) => Json(json!({ "ok": false, "stderr": e.to_string() })).into_response(),
                Err(_) => Json(json!({ "ok": false, "stderr": "Timeout (12s)" })).into_response(),
            }
        }
        "ajouter-tache" => {
            let name = b.get("name").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            let program = b.get("program").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            let args_raw = b.get("args").and_then(|v| v.as_str()).unwrap_or("");
            let policy = if b.get("policy").and_then(|v| v.as_str()) == Some("auto") { "auto" } else { "ask" };
            if name.is_empty() || program.is_empty() {
                return Json(json!({ "ok": false, "message": state.t("srv.err.task_invalid", &[]) })).into_response();
            }
            let arg_list: Vec<String> = args_raw.split_whitespace().map(|s| s.to_string()).collect();
            let mut cfg = load_config();
            let rules_val = cfg.entry("rules").or_insert_with(|| json!({}));
            if let Some(rmap) = rules_val.as_object_mut() {
                let arr = rmap.entry("tasks").or_insert_with(|| json!([])).as_array_mut();
                if let Some(tasks) = arr {
                    tasks.retain(|t| t.get("name").and_then(|x| x.as_str()) != Some(&name));
                    tasks.push(json!({
                        "name": name,
                        "program": program,
                        "args": arg_list,
                        "cwd": "",
                        "policy": policy,
                    }));
                }
            }
            let mut patch = Map::new();
            if let Some(r) = cfg.get("rules") {
                patch.insert("rules".into(), r.clone());
            }
            let _ = crate::config::save_config_patch(patch);
            Json(json!({ "ok": true, "recharger": true, "message": state.t("srv.act.task_added", &[("name", name)]) })).into_response()
        }
        "supprimer-tache" => {
            let name = b.get("tache").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            let mut cfg = load_config();
            if let Some(tasks) = cfg.get_mut("rules").and_then(|r| r.get_mut("tasks")).and_then(|t| t.as_array_mut()) {
                tasks.retain(|t| t.get("name").and_then(|x| x.as_str()) != Some(&name));
            }
            let mut patch = Map::new();
            if let Some(r) = cfg.get("rules") {
                patch.insert("rules".into(), r.clone());
            }
            let _ = crate::config::save_config_patch(patch);
            Json(json!({ "ok": true, "recharger": true, "message": state.t("srv.act.task_removed", &[("name", name)]) })).into_response()
        }
        _ => Json(json!({ "ok": false, "message": state.t("srv.err.unknown_action", &[("name", nom.to_string())]) })).into_response(),
    }
}

const ALLOWED_UI_PREFS: &[&str] = &[
    "activeTab",
    "selectedPort",
    "studioMulti",
    "studioMultiLayout",
    "studioMultiActiveOnly",
    "showTree",
    "showTerminal",
    "showInspector",
    "showCursor",
    "studioSpeed",
    "editorMode",
    "editorWrap",
    "editorFontSize",
    "cameraRatio",
    "inspectorTab",
    "previewViewport",
    "treeWidth",
    "inspectorWidth",
    "terminalHeight",
    "treeModifiedOnly",
    "callsFilter",
    "density",
    "reducedMotion",
    "collapsedSections",
    "dismissedUpdate",
];

fn filter_ui_prefs(raw: Map<String, Value>) -> Map<String, Value> {
    raw.into_iter()
        .filter(|(k, _)| ALLOWED_UI_PREFS.contains(&k.as_str()))
        .collect()
}

fn handle_ui_prefs(state: &UiState, method: &Method, body: &Bytes) -> Response {
    if *method == Method::GET {
        return Json(Value::Object(state.get_ui_prefs())).into_response();
    }
    let b: Map<String, Value> = serde_json::from_slice(body).unwrap_or_default();
    let filtered = filter_ui_prefs(b);
    state.set_ui_prefs_batch(filtered);
    Json(json!({ "ok": true, "prefs": state.get_ui_prefs() })).into_response()
}

fn handle_ui_favoris(state: &UiState, method: &Method, body: &Bytes) -> Response {
    let read_favs = || -> Vec<String> {
        state
            .prefs
            .read()
            .unwrap()
            .get("favoris")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
            .unwrap_or_default()
    };
    if *method == Method::GET {
        return Json(json!({ "favoris": read_favs() })).into_response();
    }
    let b: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
    let mut favs = read_favs();
    if let Some(arr) = b.get("favoris").and_then(|v| v.as_array()) {
        favs = arr.iter().filter_map(|x| x.as_str().map(str::to_string)).collect();
    } else if let Some(dir) = b.get("dossier").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        let toggle = b.get("action").and_then(|v| v.as_str()).unwrap_or("toggle");
        let pos = favs.iter().position(|x| x.eq_ignore_ascii_case(dir));
        match toggle {
            "add" if pos.is_none() => favs.push(dir.to_string()),
            "remove" if pos.is_some() => {
                favs.remove(pos.unwrap());
            }
            "toggle" => {
                if let Some(i) = pos {
                    favs.remove(i);
                } else {
                    favs.push(dir.to_string());
                }
            }
            _ => {}
        }
    }
    state.set_ui_pref("favoris", json!(favs));
    Json(json!({ "ok": true, "favoris": favs })).into_response()
}

async fn handle_ui_snippets(state: &UiState, query: &HashMap<String, String>) -> Response {
    let target_port = query.get("port").and_then(|s| s.parse::<u16>().ok()).unwrap_or(0);
    let mut mcp_url = String::new();
    let mut sse_url = String::new();
    let mut folder = String::new();
    if let Ok(Some(d)) = state.call_mcp_admin("dashboard", None, target_port).await {
        mcp_url = d["mcpUrl"].as_str().unwrap_or("").to_string();
        sse_url = d["sseUrl"].as_str().unwrap_or("").to_string();
        folder = d["project"].as_str().unwrap_or("").to_string();
    }
    if mcp_url.is_empty() {
        mcp_url = get_funnel_mcp_link().unwrap_or_default();
    }
    let ui_embed_url = format!("http://127.0.0.1:{}/?embed=1&tab=studio", state.port);
    let iframe_html = format!(
        "<iframe src=\"{ui_embed_url}\" style=\"width:100%;height:720px;border:0;border-radius:12px\" allow=\"clipboard-write\"></iframe>"
    );
    let claude_json = if mcp_url.is_empty() {
        String::new()
    } else {
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                "rebound-mcp": {
                    "type": "http",
                    "url": mcp_url
                }
            }
        }))
        .unwrap_or_default()
    };
    let vscode_json = if mcp_url.is_empty() {
        String::new()
    } else {
        serde_json::to_string_pretty(&json!({
            "servers": {
                "rebound-mcp": {
                    "type": "http",
                    "url": mcp_url
                }
            }
        }))
        .unwrap_or_default()
    };
    let claude_code_permissions = serde_json::to_string_pretty(&json!({
        "permissions": {
            "allow": [
                "mcp__rebound-mcp__*"
            ]
        }
    }))
    .unwrap_or_default();
    Json(json!({
        "folder": folder,
        "mcpUrl": mcp_url,
        "sseUrl": sse_url,
        "claudeDesktop": claude_json,
        "cursor": claude_json,
        "vscode": vscode_json,
        "claudeCodePermissions": claude_code_permissions,
        "embedUrl": ui_embed_url,
        "iframeHtml": iframe_html,
    }))
    .into_response()
}

async fn handle_ui_update_check(state: &UiState) -> Response {
    let info = check_for_update(&state.http_client, true).await;
    *state.update_info.write().unwrap() = info.clone();
    Json(info).into_response()
}

async fn handle_ui_update_install(state: &UiState) -> Response {
    let mut info = state.update_info.read().unwrap().clone();
    if info.asset_url.is_empty() || !info.update_available {
        info = check_for_update(&state.http_client, true).await;
        *state.update_info.write().unwrap() = info.clone();
    }
    if !info.update_available {
        return Json(json!({ "ok": false, "message": state.t("srv.upd.up_to_date", &[]) })).into_response();
    }
    match install_update(&state.http_client, &info).await {
        Ok(ver) => {
            let notify = state.shutdown_notify.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(600)).await;
                notify.notify_one();
                tokio::time::sleep(Duration::from_millis(400)).await;
                std::process::exit(0);
            });
            Json(json!({ "ok": true, "version": ver, "message": state.t("srv.upd.installed", &[("ver", ver)]) })).into_response()
        }
        Err(e) => Json(json!({ "ok": false, "message": e.to_string() })).into_response(),
    }
}

fn find_free_port(start: u16) -> u16 {
    for p in start..=start.saturating_add(50) {
        if std::net::TcpListener::bind(("127.0.0.1", p)).is_ok() {
            return p;
        }
    }
    start
}

fn spawn_permanent_instance(inst: &PermanentInstance) -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let mut cmd = std::process::Command::new(exe);
    cmd.args([
        "serve",
        &inst.folder,
        "--port",
        &inst.port.to_string(),
        "--token",
        &inst.token,
        "--path-slug",
        &inst.slug,
        "--funnel",
        "--no-open",
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.spawn().is_ok()
}

fn build_permanentes_json(state: &UiState, running: &[AdminRecord]) -> Vec<Value> {
    let host = state.funnel_host.read().unwrap().clone();
    let routes = state.funnel_routes.read().unwrap().clone();
    load_permanent_instances()
        .into_iter()
        .map(|inst| {
            let actif = running.iter().any(|r| r.port == inst.port);
            let expected_mount = format!("/{}", inst.slug);
            let tunnel_ok = routes
                .iter()
                .any(|(_, mount, lp)| *lp == inst.port && mount == &expected_mount);
            let apercu = if host.is_empty() {
                format!("/{}/mcp/•••", inst.slug)
            } else {
                format!("https://{host}/{}/mcp/•••", inst.slug)
            };
            json!({
                "id": inst.id,
                "slug": inst.slug,
                "dossier": inst.folder,
                "port": inst.port,
                "autostart": inst.autostart,
                "actif": actif,
                "tunnelOk": !actif || tunnel_ok,
                "lienApercu": apercu,
            })
        })
        .collect()
}

fn handle_ui_pick_start(state: &UiState, body: &Bytes) -> Response {
    let b: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
    let kind = b.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if kind != "dossier" && kind != "fichier" {
        return (StatusCode::BAD_REQUEST, Json(json!({ "erreur": "unknown type" }))).into_response();
    }
    let depart = b.get("depart").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let title = state.t("srv.browse.folder_title", &[]);
    let id = random_hex(12);
    state.pickers.lock().unwrap().insert(
        id.clone(),
        PickerJob {
            done: false,
            path: String::new(),
        },
    );
    let pickers = state.pickers.clone();
    let job_id = id.clone();
    let kind_owned = kind.to_string();
    tokio::task::spawn_blocking(move || {
        let selected = pick_path_native(&kind_owned, &depart, &title);
        if let Some(job) = pickers.lock().unwrap().get_mut(&job_id) {
            job.path = selected;
            job.done = true;
        }
    });
    Json(json!({ "id": id })).into_response()
}

fn handle_ui_pick_result(state: &UiState, body: &Bytes) -> Response {
    let b: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
    let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let mut pickers = state.pickers.lock().unwrap();
    let Some(job) = pickers.get(id) else {
        return Json(json!({ "fini": true, "chemin": "" })).into_response();
    };
    if job.done {
        let path = job.path.clone();
        pickers.remove(id);
        Json(json!({ "fini": true, "chemin": path })).into_response()
    } else {
        Json(json!({ "fini": false, "chemin": "" })).into_response()
    }
}

fn handle_ui_theme(state: &UiState, body: &Bytes) -> Response {
    let b: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
    let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if !state.themes.iter().any(|t| t["id"].as_str() == Some(id)) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "erreur": "unknown theme" }))).into_response();
    }
    state.set_ui_pref("theme", json!(id));
    Json(json!({ "ok": true })).into_response()
}

fn handle_ui_lang(state: &UiState, body: &Bytes) -> Response {
    let b: Value = serde_json::from_slice(body).unwrap_or_else(|_| json!({}));
    let lang = b.get("langue").and_then(|v| v.as_str()).unwrap_or("");
    if lang != "fr" && lang != "en" {
        return (StatusCode::BAD_REQUEST, Json(json!({ "erreur": "unknown language" }))).into_response();
    }
    state.set_ui_pref("langue", json!(lang));
    Json(json!({ "ok": true, "langue": lang })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filter_ui_prefs_keeps_allowed_and_drops_unknown() {
        let mut raw = Map::new();
        raw.insert("studioMulti".into(), json!(true));
        raw.insert("studioMultiLayout".into(), json!("cols"));
        raw.insert("studioMultiActiveOnly".into(), json!(true));
        raw.insert("activeTab".into(), json!("studio"));
        raw.insert("selectedPort".into(), json!(9494));
        raw.insert("treeWidth".into(), Value::Null);
        raw.insert("callsFilter".into(), json!("errors"));
        raw.insert("unknownKey".into(), json!("nope"));
        raw.insert("theme".into(), json!("injected"));

        let out = filter_ui_prefs(raw);
        assert_eq!(out.get("studioMulti"), Some(&json!(true)));
        assert_eq!(out.get("studioMultiLayout"), Some(&json!("cols")));
        assert_eq!(out.get("studioMultiActiveOnly"), Some(&json!(true)));
        assert_eq!(out.get("activeTab"), Some(&json!("studio")));
        assert_eq!(out.get("selectedPort"), Some(&json!(9494)));
        assert_eq!(out.get("treeWidth"), Some(&Value::Null));
        assert_eq!(out.get("callsFilter"), Some(&json!("errors")));
        assert!(!out.contains_key("unknownKey"));
        assert!(!out.contains_key("theme"));
    }
}
