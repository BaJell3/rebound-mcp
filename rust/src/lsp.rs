//! Persistent Language Server Protocol (LSP) hub behind the consolidated `code_intel` tool.
//! Manages lazy, long-lived stdio LSP servers per `(project, language)`, incremental document
//! synchronization (`didOpen` / `didChange` / `didSave`), push & pull diagnostics, definitions,
//! references, hover, document symbols, and workspace symbols.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot, Mutex, Notify};
use url::Url;

use crate::config::{
    current_lsp_servers_for_project, display_path, expand_env_vars, normalize_project_key,
    LspServerConfig, RulesConfig, APP_VERSION,
};
use crate::security::{assert_read_allowed, sha256_hex};

struct BuiltinSpec {
    name: &'static str,
    extensions: &'static [&'static str],
    language_ids: &'static [&'static str],
    candidates: &'static [(&'static str, &'static [&'static str])],
}

const BUILTIN_SPECS: &[BuiltinSpec] = &[
    BuiltinSpec {
        name: "rust",
        extensions: &[".rs"],
        language_ids: &["rust"],
        candidates: &[("rust-analyzer", &[])],
    },
    BuiltinSpec {
        name: "typescript",
        extensions: &[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
        language_ids: &[
            "typescript",
            "typescriptreact",
            "javascript",
            "javascriptreact",
            "ts",
            "js",
        ],
        candidates: &[("typescript-language-server", &["--stdio"])],
    },
    BuiltinSpec {
        name: "python",
        extensions: &[".py", ".pyi"],
        language_ids: &["python", "py"],
        candidates: &[
            ("basedpyright-langserver", &["--stdio"]),
            ("pyright-langserver", &["--stdio"]),
            ("pylsp", &[]),
        ],
    },
    BuiltinSpec {
        name: "go",
        extensions: &[".go"],
        language_ids: &["go", "golang"],
        candidates: &[("gopls", &[])],
    },
    BuiltinSpec {
        name: "clangd",
        extensions: &[".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".hxx"],
        language_ids: &["c", "cpp", "c++", "clangd"],
        candidates: &[("clangd", &[])],
    },
    BuiltinSpec {
        name: "lua",
        extensions: &[".lua"],
        language_ids: &["lua"],
        candidates: &[("lua-language-server", &[])],
    },
    BuiltinSpec {
        name: "zig",
        extensions: &[".zig"],
        language_ids: &["zig"],
        candidates: &[("zls", &[])],
    },
];

#[derive(Debug, Clone)]
struct ResolvedServer {
    name: String,
    config: LspServerConfig,
    source: &'static str,
}

#[derive(Debug, Clone)]
struct OpenDoc {
    version: i32,
    sha256: String,
    language_id: String,
}

struct LspClient {
    name: String,
    source: &'static str,
    command: String,
    config_sig: String,
    pid: Option<u32>,
    _child: Child,
    outbound: mpsc::UnboundedSender<Value>,
    pending: Arc<StdMutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>,
    diagnostics: Arc<StdMutex<HashMap<String, (String, Vec<Value>)>>>,
    diag_version: Arc<AtomicU64>,
    diag_notify: Arc<Notify>,
    alive: Arc<AtomicBool>,
    next_id: AtomicU64,
    open_docs: HashMap<String, OpenDoc>,
    supports_pull_diagnostics: bool,
    reader_task: tokio::task::JoinHandle<()>,
    writer_task: tokio::task::JoinHandle<()>,
}

impl Drop for LspClient {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::SeqCst);
        self.reader_task.abort();
        self.writer_task.abort();
    }
}

#[derive(Default)]
pub struct LspHub {
    clients: Mutex<HashMap<String, Arc<Mutex<LspClient>>>>,
}

#[cfg(windows)]
fn build_stdio_command(program: &str, args: &[String]) -> Command {
    let lower = program.to_ascii_lowercase();
    let mut use_cmd_shim = lower.ends_with(".cmd") || lower.ends_with(".bat");
    if !use_cmd_shim && !program.contains(['\\', '/']) && !lower.ends_with(".exe") {
        if let Some(path_os) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path_os) {
                if dir.join(format!("{program}.exe")).is_file() {
                    break;
                }
                if dir.join(format!("{program}.cmd")).is_file()
                    || dir.join(format!("{program}.bat")).is_file()
                {
                    use_cmd_shim = true;
                    break;
                }
            }
        }
    }
    if use_cmd_shim {
        let mut cmd = Command::new("cmd.exe");
        cmd.arg("/D").arg("/C").arg(program);
        for a in args {
            cmd.arg(expand_env_vars(a));
        }
        cmd
    } else {
        let mut cmd = Command::new(program);
        for a in args {
            cmd.arg(expand_env_vars(a));
        }
        cmd
    }
}

#[cfg(not(windows))]
fn build_stdio_command(program: &str, args: &[String]) -> Command {
    let mut cmd = Command::new(program);
    for a in args {
        cmd.arg(expand_env_vars(a));
    }
    cmd
}

pub fn binary_exists_on_path(program: &str) -> bool {
    let trimmed = program.trim();
    if trimmed.is_empty() {
        return false;
    }
    let p = Path::new(trimmed);
    if trimmed.contains(['/', '\\']) {
        return p.is_file();
    }
    let Some(path_os) = std::env::var_os("PATH") else {
        return false;
    };
    for dir in std::env::split_paths(&path_os) {
        if dir.join(trimmed).is_file() {
            return true;
        }
        #[cfg(windows)]
        {
            for ext in ["exe", "cmd", "bat"] {
                if dir.join(format!("{trimmed}.{ext}")).is_file() {
                    return true;
                }
            }
        }
    }
    false
}

pub fn path_to_file_uri(path: &Path) -> Result<String> {
    let clean = display_path(path);
    let url = Url::from_file_path(Path::new(&clean))
        .map_err(|_| anyhow::anyhow!("Cannot convert path to file URI: {clean}"))?;
    Ok(url.to_string())
}

pub fn normalize_uri_key(uri: &str) -> String {
    if let Ok(url) = Url::parse(uri) {
        if let Ok(path) = url.to_file_path() {
            let s = display_path(&path).replace('\\', "/");
            #[cfg(windows)]
            {
                return s.to_ascii_lowercase();
            }
            #[cfg(not(windows))]
            {
                return s;
            }
        }
    }
    let trimmed = uri.trim();
    #[cfg(windows)]
    {
        trimmed.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        trimmed.to_string()
    }
}

pub fn file_uri_to_path(uri: &str) -> Option<PathBuf> {
    Url::parse(uri).ok().and_then(|u| u.to_file_path().ok())
}

pub fn file_uri_to_rel(uri: &str, project_root: &Path) -> String {
    let Some(p) = file_uri_to_path(uri) else {
        return uri.to_string();
    };
    let canon_root = fs::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf());
    let root_s = display_path(&canon_root).replace('\\', "/");
    let root_trim = root_s.trim_end_matches('/');
    let p_canon = fs::canonicalize(&p).unwrap_or(p);
    let p_s = display_path(&p_canon).replace('\\', "/");
    #[cfg(windows)]
    {
        let r_low = root_trim.to_ascii_lowercase();
        let p_low = p_s.to_ascii_lowercase();
        if p_low == r_low {
            return ".".to_string();
        }
        let prefix = format!("{r_low}/");
        if p_low.starts_with(&prefix) {
            return p_s[prefix.len()..].to_string();
        }
    }
    #[cfg(not(windows))]
    {
        if p_s == root_trim {
            return ".".to_string();
        }
        let prefix = format!("{root_trim}/");
        if let Some(rest) = p_s.strip_prefix(&prefix) {
            return rest.to_string();
        }
    }
    p_s
}

pub fn language_id_for_path(path: &Path, cfg: &LspServerConfig) -> String {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()))
        .unwrap_or_default();
    match ext.as_str() {
        ".rs" => "rust".to_string(),
        ".ts" | ".mts" | ".cts" => "typescript".to_string(),
        ".tsx" => "typescriptreact".to_string(),
        ".js" | ".mjs" | ".cjs" => "javascript".to_string(),
        ".jsx" => "javascriptreact".to_string(),
        ".py" | ".pyi" => "python".to_string(),
        ".go" => "go".to_string(),
        ".c" | ".h" => "c".to_string(),
        ".cc" | ".cpp" | ".cxx" | ".hpp" | ".hh" | ".hxx" => "cpp".to_string(),
        ".lua" => "lua".to_string(),
        ".zig" => "zig".to_string(),
        ".json" => "json".to_string(),
        ".css" => "css".to_string(),
        ".html" | ".htm" => "html".to_string(),
        _ => cfg
            .language_ids
            .first()
            .cloned()
            .unwrap_or_else(|| "plaintext".to_string()),
    }
}

pub fn encode_lsp_message(payload: &Value) -> Vec<u8> {
    let body = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    let header = format!("Content-Length: {}\r\n\r\n", body.len());
    let mut out = Vec::with_capacity(header.len() + body.len());
    out.extend_from_slice(header.as_bytes());
    out.extend_from_slice(&body);
    out
}

pub async fn read_lsp_message<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<Option<Value>> {
    let mut content_length: Option<usize> = None;
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            return Ok(None);
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            if content_length.is_some() {
                break;
            }
            continue;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<usize>().ok();
            }
        }
    }
    let len = content_length.context("LSP frame missing Content-Length header")?;
    if len > 32 * 1024 * 1024 {
        bail!("LSP frame exceeds 32 MiB limit ({len} bytes)");
    }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body).await?;
    let val: Value = serde_json::from_slice(&body).context("Invalid JSON in LSP frame")?;
    Ok(Some(val))
}

fn config_signature(name: &str, cfg: &LspServerConfig) -> String {
    let raw = serde_json::to_string(&(name, cfg)).unwrap_or_default();
    sha256_hex(&raw)
}

fn builtin_to_config(spec: &BuiltinSpec, cmd: &str, args: &[&str]) -> LspServerConfig {
    LspServerConfig {
        enabled: true,
        command: cmd.to_string(),
        args: args.iter().map(|s| s.to_string()).collect(),
        env: HashMap::new(),
        cwd: String::new(),
        extensions: spec.extensions.iter().map(|s| s.to_string()).collect(),
        language_ids: spec.language_ids.iter().map(|s| s.to_string()).collect(),
        initialization_options: None,
        settings: None,
        timeout_ms: 12_000,
    }
}

fn resolve_server(
    config_root: &Path,
    workspace_root: &Path,
    file_path: Option<&Path>,
    language: Option<&str>,
) -> Result<ResolvedServer> {
    let configured = current_lsp_servers_for_project(config_root);
    let lang_hint = language.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty());
    let file_ext = file_path
        .and_then(|p| p.extension())
        .and_then(|s| s.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()));

    // 1. Explicit language/server name hint
    if let Some(ref hint) = lang_hint {
        // Exact configured server name
        if let Some((k, cfg)) = configured
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(hint))
        {
            if !cfg.enabled {
                bail!("LSP server '{k}' is disabled in lspServers configuration");
            }
            if cfg.command.is_empty() {
                bail!("LSP server '{k}' is missing 'command'");
            }
            return Ok(ResolvedServer {
                name: k.clone(),
                config: cfg.clone(),
                source: "config",
            });
        }
        // Configured server matching languageIds or extension
        if let Some((k, cfg)) = configured.iter().find(|(_, c)| {
            c.enabled
                && (c.language_ids.iter().any(|l| l.eq_ignore_ascii_case(hint))
                    || c.extensions
                        .iter()
                        .any(|e| e.trim_start_matches('.').eq_ignore_ascii_case(hint)))
        }) {
            return Ok(ResolvedServer {
                name: k.clone(),
                config: cfg.clone(),
                source: "config",
            });
        }
        // Built-in spec matching name or languageIds
        if let Some(spec) = BUILTIN_SPECS.iter().find(|s| {
            s.name.eq_ignore_ascii_case(hint)
                || s.language_ids.iter().any(|l| l.eq_ignore_ascii_case(hint))
        }) {
            if let Some(cfg) = configured.get(spec.name) {
                if !cfg.enabled {
                    bail!("LSP server '{}' is disabled in lspServers configuration", spec.name);
                }
            }
            for (cmd, args) in spec.candidates {
                if binary_exists_on_path(cmd) {
                    return Ok(ResolvedServer {
                        name: spec.name.to_string(),
                        config: builtin_to_config(spec, cmd, args),
                        source: "auto",
                    });
                }
            }
            let tried: Vec<&str> = spec.candidates.iter().map(|(c, _)| *c).collect();
            bail!(
                "No LSP server binary found on PATH for '{}' (tried: {}). Install one or configure 'lspServers' in ~/.easy-mcp/config.json.",
                spec.name,
                tried.join(", ")
            );
        }
        bail!(
            "Unknown LSP language/server '{hint}'. Configure it under 'lspServers' in ~/.easy-mcp/config.json or use code_intel(action='status')."
        );
    }

    // 2. Infer from file extension
    if let Some(ref ext) = file_ext {
        let mut sorted_cfg: Vec<(&String, &LspServerConfig)> = configured.iter().collect();
        sorted_cfg.sort_by(|a, b| a.0.cmp(b.0));
        for (k, cfg) in sorted_cfg {
            if cfg.extensions.iter().any(|e| e.eq_ignore_ascii_case(ext)) {
                if !cfg.enabled {
                    bail!("LSP server '{k}' for '{ext}' is disabled in lspServers configuration");
                }
                if cfg.command.is_empty() {
                    bail!("LSP server '{k}' is missing 'command'");
                }
                return Ok(ResolvedServer {
                    name: k.clone(),
                    config: cfg.clone(),
                    source: "config",
                });
            }
        }
        if let Some(spec) = BUILTIN_SPECS
            .iter()
            .find(|s| s.extensions.iter().any(|e| e.eq_ignore_ascii_case(ext)))
        {
            if let Some(cfg) = configured.get(spec.name) {
                if !cfg.enabled {
                    bail!("LSP server '{}' is disabled in lspServers configuration", spec.name);
                }
            }
            for (cmd, args) in spec.candidates {
                if binary_exists_on_path(cmd) {
                    return Ok(ResolvedServer {
                        name: spec.name.to_string(),
                        config: builtin_to_config(spec, cmd, args),
                        source: "auto",
                    });
                }
            }
            let tried: Vec<&str> = spec.candidates.iter().map(|(c, _)| *c).collect();
            bail!(
                "No LSP server binary found on PATH for '{ext}' (tried: {}). Install one or configure 'lspServers' in ~/.easy-mcp/config.json.",
                tried.join(", ")
            );
        }
        bail!(
            "No LSP server configured for extension '{ext}'. Add an entry under 'lspServers' in ~/.easy-mcp/config.json."
        );
    }

    // 3. Fallback when neither path nor language is specified (e.g., workspace_symbols):
    //    pick a single enabled configured server if unambiguous.
    let mut enabled_cfg: Vec<(&String, &LspServerConfig)> = configured
        .iter()
        .filter(|(_, c)| c.enabled && !c.command.is_empty())
        .collect();
    enabled_cfg.sort_by(|a, b| a.0.cmp(b.0));
    if enabled_cfg.len() == 1 {
        let (k, cfg) = enabled_cfg[0];
        return Ok(ResolvedServer {
            name: k.clone(),
            config: cfg.clone(),
            source: "config",
        });
    }
    if workspace_root.join("Cargo.toml").is_file() && binary_exists_on_path("rust-analyzer") {
        let spec = &BUILTIN_SPECS[0];
        return Ok(ResolvedServer {
            name: spec.name.to_string(),
            config: builtin_to_config(spec, "rust-analyzer", &[]),
            source: "auto",
        });
    }
    if (workspace_root.join("tsconfig.json").is_file() || workspace_root.join("package.json").is_file())
        && binary_exists_on_path("typescript-language-server")
    {
        let spec = &BUILTIN_SPECS[1];
        return Ok(ResolvedServer {
            name: spec.name.to_string(),
            config: builtin_to_config(spec, "typescript-language-server", &["--stdio"]),
            source: "auto",
        });
    }
    bail!("Specify 'path' or 'language' to select which LSP server to query (run code_intel(action='status') to see available servers).")
}

impl LspClient {
    async fn spawn(
        name: &str,
        source: &'static str,
        cfg: &LspServerConfig,
        project_root: &Path,
        config_sig: String,
        timeout: Duration,
    ) -> Result<Self> {
        let program = expand_env_vars(cfg.command.trim());
        if program.is_empty() {
            bail!("LSP server '{name}' has an empty 'command'");
        }
        let mut cmd = build_stdio_command(&program, &cfg.args);
        let cwd = if !cfg.cwd.trim().is_empty() {
            let expanded = expand_env_vars(cfg.cwd.trim());
            let p = PathBuf::from(&expanded);
            if p.is_absolute() {
                p
            } else {
                project_root.join(p)
            }
        } else {
            project_root.to_path_buf()
        };
        cmd.current_dir(&cwd);
        for (k, v) in &cfg.env {
            cmd.env(k, expand_env_vars(v));
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            cmd.creation_flags(0x08000000);
        }

        let mut child = cmd
            .spawn()
            .with_context(|| format!("Failed to start LSP server '{name}' ({program})"))?;
        let pid = child.id();
        let mut stdin = child
            .stdin
            .take()
            .context("Failed to capture LSP server stdin")?;
        let stdout = child
            .stdout
            .take()
            .context("Failed to capture LSP server stdout")?;

        let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
        let alive = Arc::new(AtomicBool::new(true));
        let alive_writer = Arc::clone(&alive);
        let writer_task = tokio::spawn(async move {
            while let Some(msg) = rx.recv().await {
                let bytes = encode_lsp_message(&msg);
                if stdin.write_all(&bytes).await.is_err() || stdin.flush().await.is_err() {
                    alive_writer.store(false, Ordering::SeqCst);
                    break;
                }
            }
        });

        let pending: Arc<StdMutex<HashMap<u64, oneshot::Sender<Result<Value>>>>> =
            Arc::new(StdMutex::new(HashMap::new()));
        let diagnostics: Arc<StdMutex<HashMap<String, (String, Vec<Value>)>>> =
            Arc::new(StdMutex::new(HashMap::new()));
        let diag_version = Arc::new(AtomicU64::new(0));
        let diag_notify = Arc::new(Notify::new());

        let pending_r = Arc::clone(&pending);
        let diagnostics_r = Arc::clone(&diagnostics);
        let diag_version_r = Arc::clone(&diag_version);
        let diag_notify_r = Arc::clone(&diag_notify);
        let alive_r = Arc::clone(&alive);
        let tx_r = tx.clone();
        let settings_r = cfg.settings.clone().unwrap_or_else(|| json!({}));

        let reader_task = tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            while let Ok(Some(msg)) = read_lsp_message(&mut reader).await {
                let has_method = msg.get("method").and_then(|v| v.as_str());
                let has_id = msg.get("id");
                match (has_method, has_id) {
                    // Response to our request
                    (None, Some(id_val)) => {
                        if let Some(id_u64) = id_val.as_u64() {
                            let sender = pending_r.lock().unwrap().remove(&id_u64);
                            if let Some(tx_one) = sender {
                                if let Some(err) = msg.get("error") {
                                    let emsg = err
                                        .get("message")
                                        .and_then(|m| m.as_str())
                                        .unwrap_or("LSP error");
                                    let _ = tx_one.send(Err(anyhow::anyhow!("{emsg}")));
                                } else {
                                    let _ = tx_one
                                        .send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                                }
                            }
                        }
                    }
                    // Notification from server
                    (Some(method), None) => {
                        if method == "textDocument/publishDiagnostics" {
                            if let Some(params) = msg.get("params") {
                                if let Some(uri) = params.get("uri").and_then(|v| v.as_str()) {
                                    let diags = params
                                        .get("diagnostics")
                                        .and_then(|v| v.as_array())
                                        .cloned()
                                        .unwrap_or_default();
                                    let key = normalize_uri_key(uri);
                                    diagnostics_r
                                        .lock()
                                        .unwrap()
                                        .insert(key, (uri.to_string(), diags));
                                    diag_version_r.fetch_add(1, Ordering::SeqCst);
                                    diag_notify_r.notify_waiters();
                                }
                            }
                        }
                    }
                    // Server-to-client request: reply cleanly so server never blocks
                    (Some(method), Some(id_val)) => {
                        let resp = match method {
                            "workspace/configuration" => {
                                let count = msg
                                    .pointer("/params/items")
                                    .and_then(|v| v.as_array())
                                    .map(|a| a.len())
                                    .unwrap_or(1);
                                let arr: Vec<Value> =
                                    (0..count).map(|_| settings_r.clone()).collect();
                                json!({ "jsonrpc": "2.0", "id": id_val, "result": arr })
                            }
                            "workspace/applyEdit" => json!({
                                "jsonrpc": "2.0",
                                "id": id_val,
                                "result": { "applied": false, "failureReason": "rebound-mcp code_intel is read-only" }
                            }),
                            "client/registerCapability"
                            | "client/unregisterCapability"
                            | "window/workDoneProgress/create"
                            | "workspace/codeLens/refresh"
                            | "workspace/semanticTokens/refresh"
                            | "workspace/diagnostic/refresh"
                            | "workspace/inlayHint/refresh" => {
                                json!({ "jsonrpc": "2.0", "id": id_val, "result": Value::Null })
                            }
                            _ => json!({
                                "jsonrpc": "2.0",
                                "id": id_val,
                                "result": Value::Null
                            }),
                        };
                        let _ = tx_r.send(resp);
                    }
                    (None, None) => {}
                }
            }
            alive_r.store(false, Ordering::SeqCst);
            let drained: Vec<oneshot::Sender<Result<Value>>> =
                pending_r.lock().unwrap().drain().map(|(_, s)| s).collect();
            for s in drained {
                let _ = s.send(Err(anyhow::anyhow!("LSP server closed stdout unexpectedly")));
            }
        });

        let mut client = Self {
            name: name.to_string(),
            source,
            command: program,
            config_sig,
            pid,
            _child: child,
            outbound: tx,
            pending,
            diagnostics,
            diag_version,
            diag_notify,
            alive,
            next_id: AtomicU64::new(1),
            open_docs: HashMap::new(),
            supports_pull_diagnostics: false,
            reader_task,
            writer_task,
        };

        let root_uri = path_to_file_uri(project_root)?;
        let workspace_name = project_root
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("workspace");
        let mut init_params = json!({
            "processId": std::process::id(),
            "clientInfo": { "name": "rebound-mcp", "version": APP_VERSION },
            "rootUri": root_uri,
            "workspaceFolders": [{ "uri": root_uri, "name": workspace_name }],
            "capabilities": {
                "workspace": {
                    "configuration": true,
                    "workspaceFolders": true,
                    "symbol": { "dynamicRegistration": false }
                },
                "textDocument": {
                    "synchronization": {
                        "dynamicRegistration": false,
                        "didSave": true,
                        "willSave": false,
                        "willSaveWaitUntil": false
                    },
                    "hover": { "contentFormat": ["markdown", "plaintext"] },
                    "definition": { "linkSupport": true },
                    "references": {},
                    "documentSymbol": { "hierarchicalDocumentSymbolSupport": true },
                    "publishDiagnostics": { "relatedInformation": true },
                    "diagnostic": { "dynamicRegistration": false }
                }
            }
        });
        if let Some(ref init_opts) = cfg.initialization_options {
            if let Some(obj) = init_params.as_object_mut() {
                obj.insert("initializationOptions".to_string(), init_opts.clone());
            }
        }

        let init_res = client.request("initialize", init_params, timeout).await?;
        client.supports_pull_diagnostics = init_res
            .pointer("/capabilities/diagnosticProvider")
            .is_some_and(|v| !v.is_null() && v != &Value::Bool(false));
        client.notify("initialized", json!({}))?;
        if let Some(ref settings) = cfg.settings {
            let _ = client.notify(
                "workspace/didChangeConfiguration",
                json!({ "settings": settings }),
            );
        }

        Ok(client)
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    fn notify(&self, method: &str, params: Value) -> Result<()> {
        if !self.is_alive() {
            bail!("LSP server '{}' is no longer running", self.name);
        }
        let msg = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        self.outbound
            .send(msg)
            .map_err(|_| anyhow::anyhow!("LSP server '{}' stdin closed", self.name))
    }

    async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        if !self.is_alive() {
            bail!("LSP server '{}' is no longer running", self.name);
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx_one, rx_one) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx_one);
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        if self.outbound.send(msg).is_err() {
            self.pending.lock().unwrap().remove(&id);
            bail!("LSP server '{}' stdin closed", self.name);
        }
        match tokio::time::timeout(timeout, rx_one).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => bail!("LSP server '{}' closed while handling '{method}'", self.name),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                bail!(
                    "LSP request '{method}' to '{}' timed out after {} ms",
                    self.name,
                    timeout.as_millis()
                )
            }
        }
    }

    /// Synchronizes an on-disk file with the LSP server via didOpen or didChange+didSave.
    /// Returns `(uri, changed)` where `changed` is true if the document was newly opened or updated.
    fn sync_document(&mut self, abs_path: &Path, cfg: &LspServerConfig) -> Result<(String, bool)> {
        let text = fs::read_to_string(abs_path)
            .with_context(|| format!("Cannot read UTF-8 file: {}", display_path(abs_path)))?;
        let uri = path_to_file_uri(abs_path)?;
        let key = normalize_uri_key(&uri);
        let hash = sha256_hex(&text);

        if let Some(doc) = self.open_docs.get_mut(&key) {
            if doc.sha256 == hash {
                return Ok((uri, false));
            }
            doc.version += 1;
            doc.sha256 = hash;
            let version = doc.version;
            self.notify(
                "textDocument/didChange",
                json!({
                    "textDocument": { "uri": uri, "version": version },
                    "contentChanges": [{ "text": text }]
                }),
            )?;
            let _ = self.notify(
                "textDocument/didSave",
                json!({
                    "textDocument": { "uri": uri },
                    "text": text
                }),
            );
            return Ok((uri, true));
        }

        let language_id = language_id_for_path(abs_path, cfg);
        self.notify(
            "textDocument/didOpen",
            json!({
                "textDocument": {
                    "uri": uri,
                    "languageId": language_id,
                    "version": 1,
                    "text": text
                }
            }),
        )?;
        self.open_docs.insert(
            key,
            OpenDoc {
                version: 1,
                sha256: hash,
                language_id,
            },
        );
        Ok((uri, true))
    }

    async fn shutdown_gracefully(&mut self) {
        if self.is_alive() {
            let _ = self
                .request("shutdown", Value::Null, Duration::from_millis(700))
                .await;
            let _ = self.notify("exit", Value::Null);
        }
        self.alive.store(false, Ordering::SeqCst);
    }
}

pub fn detected_builtin_lsp_servers() -> Vec<Value> {
    let mut detected = Vec::new();
    for spec in BUILTIN_SPECS {
        if let Some((cmd, args)) = spec.candidates.iter().find(|(c, _)| binary_exists_on_path(c)) {
            detected.push(json!({
                "name": spec.name,
                "command": cmd,
                "args": args,
                "extensions": spec.extensions,
                "languageIds": spec.language_ids,
            }));
        }
    }
    detected
}

pub fn builtin_lsp_config(name: &str) -> Option<LspServerConfig> {
    let spec = BUILTIN_SPECS
        .iter()
        .find(|s| s.name.eq_ignore_ascii_case(name.trim()))?;
    let (cmd, args) = spec
        .candidates
        .iter()
        .find(|(c, _)| binary_exists_on_path(c))
        .or_else(|| spec.candidates.first())?;
    Some(LspServerConfig {
        enabled: true,
        command: (*cmd).to_string(),
        args: args.iter().map(|s| (*s).to_string()).collect(),
        env: HashMap::new(),
        cwd: String::new(),
        extensions: spec.extensions.iter().map(|s| (*s).to_string()).collect(),
        language_ids: spec.language_ids.iter().map(|s| (*s).to_string()).collect(),
        initialization_options: None,
        settings: None,
        timeout_ms: 12_000,
    })
}

pub fn lsp_server_ui_summary(cfg: &LspServerConfig) -> Value {
    let mut env_keys: Vec<String> = cfg.env.keys().cloned().collect();
    env_keys.sort();
    json!({
        "enabled": cfg.enabled,
        "command": cfg.command,
        "args": cfg.args,
        "cwd": cfg.cwd,
        "extensions": cfg.extensions,
        "languageIds": cfg.language_ids,
        "timeoutMs": cfg.timeout_ms,
        "envKeys": env_keys,
    })
}

impl LspHub {
    pub async fn test_server(
        &self,
        name: &str,
        cfg: &LspServerConfig,
        project_root: &Path,
        timeout: Duration,
    ) -> Result<Value> {
        let sig = config_signature(name, cfg);
        let mut client =
            LspClient::spawn(name, "configured", cfg, project_root, sig, timeout).await?;
        let info = json!({
            "name": client.name,
            "command": client.command,
            "pid": client.pid,
            "pullDiagnostics": client.supports_pull_diagnostics,
        });
        client.shutdown_gracefully().await;
        Ok(info)
    }

    async fn get_or_spawn(
        &self,
        project_root: &Path,
        resolved: &ResolvedServer,
        timeout: Duration,
    ) -> Result<Arc<Mutex<LspClient>>> {
        let key = format!(
            "{}::{}",
            normalize_project_key(project_root),
            resolved.name.to_ascii_lowercase()
        );
        let sig = config_signature(&resolved.name, &resolved.config);
        {
            let guard = self.clients.lock().await;
            if let Some(existing) = guard.get(&key) {
                let c = existing.lock().await;
                if c.is_alive() && c.config_sig == sig {
                    return Ok(Arc::clone(existing));
                }
            }
        }
        let spawned = LspClient::spawn(&resolved.name, resolved.source, &resolved.config, project_root, sig, timeout).await?;
        let arc = Arc::new(Mutex::new(spawned));
        let mut guard = self.clients.lock().await;
        if let Some(old) = guard.insert(key, Arc::clone(&arc)) {
            let mut old_c = old.lock().await;
            old_c.shutdown_gracefully().await;
        }
        Ok(arc)
    }

    pub async fn status(&self, config_root: &Path, workspace_root: &Path) -> Value {
        let proj_prefix = format!("{}::", normalize_project_key(workspace_root));
        let mut running = Vec::new();
        {
            let guard = self.clients.lock().await;
            for (k, arc) in guard.iter() {
                if !k.starts_with(&proj_prefix) {
                    continue;
                }
                let c = arc.lock().await;
                if c.is_alive() {
                    let diag_files = c.diagnostics.lock().unwrap().len();
                    let open_docs: Vec<&str> =
                        c.open_docs.values().map(|d| d.language_id.as_str()).collect();
                    running.push(json!({
                        "name": c.name,
                        "source": c.source,
                        "pid": c.pid,
                        "command": c.command,
                        "openDocuments": open_docs.len(),
                        "diagnosticFiles": diag_files,
                        "pullDiagnostics": c.supports_pull_diagnostics,
                    }));
                }
            }
        }
        running.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));

        let configured_map = current_lsp_servers_for_project(config_root);
        let mut configured: Vec<Value> = configured_map
            .iter()
            .map(|(name, cfg)| {
                json!({
                    "name": name,
                    "enabled": cfg.enabled,
                    "command": cfg.command,
                    "extensions": cfg.extensions,
                    "languageIds": cfg.language_ids,
                })
            })
            .collect();
        configured.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));

        let mut detected = Vec::new();
        for spec in BUILTIN_SPECS {
            if let Some((cmd, _)) = spec.candidates.iter().find(|(c, _)| binary_exists_on_path(c)) {
                detected.push(json!({
                    "name": spec.name,
                    "command": cmd,
                    "extensions": spec.extensions,
                }));
            }
        }

        json!({
            "running": running,
            "configured": configured,
            "detected": detected,
        })
    }

    pub async fn restart(&self, project_root: &Path, language: Option<&str>) -> Vec<String> {
        let proj_prefix = format!("{}::", normalize_project_key(project_root));
        let target_key = language
            .map(|l| l.trim().to_ascii_lowercase())
            .filter(|l| !l.is_empty())
            .map(|l| format!("{proj_prefix}{l}"));

        let mut removed = Vec::new();
        {
            let mut guard = self.clients.lock().await;
            let keys: Vec<String> = guard
                .keys()
                .filter(|k| match &target_key {
                    Some(tk) => *k == tk,
                    None => k.starts_with(&proj_prefix),
                })
                .cloned()
                .collect();
            for k in keys {
                if let Some(arc) = guard.remove(&k) {
                    removed.push(arc);
                }
            }
        }
        let mut stopped = Vec::new();
        for arc in removed {
            let mut c = arc.lock().await;
            stopped.push(c.name.clone());
            c.shutdown_gracefully().await;
        }
        stopped.sort();
        stopped
    }

    pub async fn shutdown_all(&self) {
        let all: Vec<Arc<Mutex<LspClient>>> = {
            let mut guard = self.clients.lock().await;
            guard.drain().map(|(_, v)| v).collect()
        };
        for arc in all {
            let mut c = arc.lock().await;
            c.shutdown_gracefully().await;
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn execute(
        &self,
        config_root: &Path,
        project_root: &Path,
        rules: &RulesConfig,
        action: &str,
        abs_path: Option<&Path>,
        language: Option<&str>,
        line_1: Option<u64>,
        character_1: Option<u64>,
        query: Option<&str>,
        include_declaration: bool,
        limit: usize,
        deadline: Instant,
    ) -> Result<String> {
        let act = action.trim().to_ascii_lowercase();
        if act == "status" {
            let st = self.status(config_root, project_root).await;
            return Ok(serde_json::to_string_pretty(&st)?);
        }
        if act == "restart" {
            let lang_resolved = if language.is_some() {
                language.map(|s| s.to_string())
            } else if let Some(p) = abs_path {
                resolve_server(config_root, project_root, Some(p), None)
                    .ok()
                    .map(|r| r.name)
            } else {
                None
            };
            let stopped = self.restart(project_root, lang_resolved.as_deref()).await;
            if stopped.is_empty() {
                return Ok("No running LSP servers to restart.".to_string());
            }
            return Ok(format!(
                "Restarted (stopped) LSP server(s): {}. Next query will spawn a fresh instance.",
                stopped.join(", ")
            ));
        }

        // Special case: diagnostics across all cached files if no path and no language given
        if act == "diagnostics" && abs_path.is_none() && language.is_none() {
            let proj_prefix = format!("{}::", normalize_project_key(project_root));
            let mut entries: Vec<(String, String, Vec<Value>)> = Vec::new();
            {
                let guard = self.clients.lock().await;
                for (k, arc) in guard.iter() {
                    if !k.starts_with(&proj_prefix) {
                        continue;
                    }
                    let c = arc.lock().await;
                    let srv_name = c.name.clone();
                    let map = c.diagnostics.lock().unwrap().clone();
                    for (_, (uri, diags)) in map {
                        if !diags.is_empty() {
                            entries.push((srv_name.clone(), uri, diags));
                        }
                    }
                }
            }
            if entries.is_empty() {
                return Ok(
                    "No cached project diagnostics yet. Pass 'path' to analyze a specific file first."
                        .to_string(),
                );
            }
            return Ok(format_multi_diagnostics(
                project_root,
                rules,
                entries,
                limit,
            ));
        }

        let resolved = resolve_server(config_root, project_root, abs_path, language)?;
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_millis(500));
        let req_timeout = remaining.min(Duration::from_millis(resolved.config.timeout_ms));
        let client_arc = self.get_or_spawn(project_root, &resolved, req_timeout).await?;

        match act.as_str() {
            "diagnostics" => {
                let mut c = client_arc.lock().await;
                let pid = c.pid;
                let srv_name = c.name.clone();
                if let Some(p) = abs_path {
                    let prev_ver = c.diag_version.load(Ordering::SeqCst);
                    let (uri, changed) = c.sync_document(p, &resolved.config)?;
                    let key = normalize_uri_key(&uri);
                    let mut diags: Option<Vec<Value>> = None;

                    if c.supports_pull_diagnostics {
                        let pull_to = deadline
                            .saturating_duration_since(Instant::now())
                            .min(Duration::from_millis(4_000))
                            .max(Duration::from_millis(400));
                        if let Ok(val) = c
                            .request(
                                "textDocument/diagnostic",
                                json!({ "textDocument": { "uri": uri } }),
                                pull_to,
                            )
                            .await
                        {
                            if let Some(items) = val.get("items").and_then(|v| v.as_array()) {
                                diags = Some(items.clone());
                            }
                        }
                    }

                    if diags.is_none() {
                        let need_wait = changed
                            || !c.diagnostics.lock().unwrap().contains_key(&key);
                        if need_wait {
                            let wait_budget = deadline
                                .saturating_duration_since(Instant::now())
                                .min(Duration::from_millis(750));
                            let wait_end = Instant::now() + wait_budget;
                            while c.diag_version.load(Ordering::SeqCst) == prev_ver {
                                let left = wait_end.saturating_duration_since(Instant::now());
                                if left.is_zero() {
                                    break;
                                }
                                let notified = c.diag_notify.notified();
                                if tokio::time::timeout(left, notified).await.is_err() {
                                    break;
                                }
                                if c.diagnostics.lock().unwrap().contains_key(&key) {
                                    break;
                                }
                            }
                        }
                        diags = c
                            .diagnostics
                            .lock()
                            .unwrap()
                            .get(&key)
                            .map(|(_, d)| d.clone());
                    }

                    let rel = file_uri_to_rel(&uri, project_root);
                    let items = diags.unwrap_or_default();
                    return Ok(format_file_diagnostics(
                        &srv_name,
                        pid,
                        &rel,
                        &items,
                        limit,
                    ));
                }

                // Language specified without path: return all cached diagnostics for this server
                let map = c.diagnostics.lock().unwrap().clone();
                let entries: Vec<(String, String, Vec<Value>)> = map
                    .into_values()
                    .filter(|(_, d)| !d.is_empty())
                    .map(|(uri, d)| (srv_name.clone(), uri, d))
                    .collect();
                if entries.is_empty() {
                    return Ok(format!(
                        "LSP '{srv_name}' (pid {}): no diagnostics reported.",
                        pid.map(|p| p.to_string()).unwrap_or_else(|| "?".into())
                    ));
                }
                Ok(format_multi_diagnostics(project_root, rules, entries, limit))
            }

            "definition" => {
                let p = abs_path.context("code_intel(action='definition') requires 'path'")?;
                let pos = to_lsp_position(line_1, character_1)?;
                let mut c = client_arc.lock().await;
                let (uri, _) = c.sync_document(p, &resolved.config)?;
                let to = deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(resolved.config.timeout_ms))
                    .max(Duration::from_millis(400));
                let res = c
                    .request(
                        "textDocument/definition",
                        json!({ "textDocument": { "uri": uri }, "position": pos }),
                        to,
                    )
                    .await?;
                Ok(format_locations(
                    &c.name,
                    "definition",
                    &res,
                    project_root,
                    rules,
                    limit,
                ))
            }

            "references" => {
                let p = abs_path.context("code_intel(action='references') requires 'path'")?;
                let pos = to_lsp_position(line_1, character_1)?;
                let mut c = client_arc.lock().await;
                let (uri, _) = c.sync_document(p, &resolved.config)?;
                let to = deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(resolved.config.timeout_ms))
                    .max(Duration::from_millis(400));
                let res = c
                    .request(
                        "textDocument/references",
                        json!({
                            "textDocument": { "uri": uri },
                            "position": pos,
                            "context": { "includeDeclaration": include_declaration }
                        }),
                        to,
                    )
                    .await?;
                Ok(format_locations(
                    &c.name,
                    "references",
                    &res,
                    project_root,
                    rules,
                    limit,
                ))
            }

            "hover" => {
                let p = abs_path.context("code_intel(action='hover') requires 'path'")?;
                let pos = to_lsp_position(line_1, character_1)?;
                let mut c = client_arc.lock().await;
                let (uri, _) = c.sync_document(p, &resolved.config)?;
                let to = deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(resolved.config.timeout_ms))
                    .max(Duration::from_millis(400));
                let res = c
                    .request(
                        "textDocument/hover",
                        json!({ "textDocument": { "uri": uri }, "position": pos }),
                        to,
                    )
                    .await?;
                Ok(format_hover(&c.name, &res))
            }

            "symbols" => {
                let p = abs_path.context("code_intel(action='symbols') requires 'path'")?;
                let mut c = client_arc.lock().await;
                let (uri, _) = c.sync_document(p, &resolved.config)?;
                let to = deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(resolved.config.timeout_ms))
                    .max(Duration::from_millis(400));
                let res = c
                    .request(
                        "textDocument/documentSymbol",
                        json!({ "textDocument": { "uri": uri } }),
                        to,
                    )
                    .await?;
                let rel = file_uri_to_rel(&uri, project_root);
                Ok(format_document_symbols(&c.name, &rel, &res, limit))
            }

            "workspace_symbols" => {
                let q = query.unwrap_or("").trim();
                let c = client_arc.lock().await;
                let to = deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(resolved.config.timeout_ms))
                    .max(Duration::from_millis(400));
                let res = c
                    .request("workspace/symbol", json!({ "query": q }), to)
                    .await?;
                Ok(format_workspace_symbols(&c.name, q, &res, project_root, rules, limit))
            }

            _ => bail!(
                "Unknown code_intel action '{action}'. Expected one of: status, diagnostics, definition, references, hover, symbols, workspace_symbols, restart."
            ),
        }
    }
}

fn to_lsp_position(line_1: Option<u64>, character_1: Option<u64>) -> Result<Value> {
    let line = line_1.context("Missing required 1-based 'line' parameter")?;
    if line == 0 {
        bail!("'line' must be 1-based (>= 1)");
    }
    let ch = character_1.unwrap_or(1);
    if ch == 0 {
        bail!("'character' must be 1-based (>= 1)");
    }
    Ok(json!({ "line": line - 1, "character": ch - 1 }))
}

fn severity_label(sev: u64) -> &'static str {
    match sev {
        1 => "error",
        2 => "warning",
        3 => "info",
        4 => "hint",
        _ => "diag",
    }
}

fn symbol_kind_label(kind: u64) -> &'static str {
    match kind {
        1 => "file",
        2 => "module",
        3 => "namespace",
        4 => "package",
        5 => "class",
        6 => "method",
        7 => "property",
        8 => "field",
        9 => "constructor",
        10 => "enum",
        11 => "interface",
        12 => "function",
        13 => "variable",
        14 => "constant",
        15 => "string",
        16 => "number",
        17 => "boolean",
        18 => "array",
        19 => "object",
        20 => "key",
        21 => "null",
        22 => "enum_member",
        23 => "struct",
        24 => "event",
        25 => "operator",
        26 => "type_param",
        _ => "symbol",
    }
}

fn format_file_diagnostics(
    server: &str,
    pid: Option<u32>,
    rel: &str,
    items: &[Value],
    limit: usize,
) -> String {
    let pid_s = pid.map(|p| p.to_string()).unwrap_or_else(|| "?".into());
    if items.is_empty() {
        return format!("LSP '{server}' (pid {pid_s}) — {rel}: 0 diagnostics.");
    }
    let mut lines = vec![format!(
        "LSP '{server}' (pid {pid_s}) — {rel}: {} diagnostic(s):",
        items.len()
    )];
    for d in items.iter().take(limit) {
        let sev = severity_label(d.get("severity").and_then(|v| v.as_u64()).unwrap_or(1));
        let l = d
            .pointer("/range/start/line")
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
            + 1;
        let c = d
            .pointer("/range/start/character")
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
            + 1;
        let code = d
            .get("code")
            .map(|v| match v {
                Value::String(s) => format!(" [{s}]"),
                Value::Number(n) => format!(" [{n}]"),
                _ => String::new(),
            })
            .unwrap_or_default();
        let src = d
            .get("source")
            .and_then(|v| v.as_str())
            .map(|s| format!(" ({s})"))
            .unwrap_or_default();
        let msg = d
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .replace('\r', "")
            .replace('\n', " | ");
        lines.push(format!("- {rel}:{l}:{c} [{sev}]{code}{src} {msg}"));
    }
    if items.len() > limit {
        lines.push(format!("... ({} more truncated)", items.len() - limit));
    }
    lines.join("\n")
}

fn is_uri_allowed(uri: &str, project_root: &Path, rules: &RulesConfig) -> bool {
    let Some(p) = file_uri_to_path(uri) else {
        return true;
    };
    let rel = file_uri_to_rel(uri, project_root);
    assert_read_allowed(rules, &rel, &p, &rel).is_ok()
}

fn format_multi_diagnostics(
    project_root: &Path,
    rules: &RulesConfig,
    mut entries: Vec<(String, String, Vec<Value>)>,
    limit: usize,
) -> String {
    entries.sort_by(|a, b| a.1.cmp(&b.1));
    let mut lines = Vec::new();
    let mut shown = 0usize;
    let mut total = 0usize;
    for (srv, uri, diags) in entries {
        if !is_uri_allowed(&uri, project_root, rules) {
            continue;
        }
        let rel = file_uri_to_rel(&uri, project_root);
        for d in diags {
            total += 1;
            if shown >= limit {
                continue;
            }
            let sev = severity_label(d.get("severity").and_then(|v| v.as_u64()).unwrap_or(1));
            let l = d
                .pointer("/range/start/line")
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
                + 1;
            let c = d
                .pointer("/range/start/character")
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
                + 1;
            let msg = d
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .replace('\r', "")
                .replace('\n', " | ");
            lines.push(format!("- [{srv}] {rel}:{l}:{c} [{sev}] {msg}"));
            shown += 1;
        }
    }
    if total == 0 {
        return "0 diagnostics.".to_string();
    }
    let mut out = format!("{total} diagnostic(s):\n{}", lines.join("\n"));
    if total > shown {
        out.push_str(&format!("\n... ({} more truncated)", total - shown));
    }
    out
}

fn read_line_snippet(uri: &str, line_0: u64, project_root: &Path, rules: &RulesConfig) -> Option<String> {
    if !is_uri_allowed(uri, project_root, rules) {
        return None;
    }
    let path = file_uri_to_path(uri)?;
    let text = fs::read_to_string(&path).ok()?;
    let line = text.lines().nth(line_0 as usize)?;
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(120).collect())
}

fn extract_location_entries(val: &Value) -> Vec<(String, u64, u64)> {
    let mut out = Vec::new();
    let push_one = |item: &Value, dst: &mut Vec<(String, u64, u64)>| {
        if let Some(uri) = item.get("uri").and_then(|v| v.as_str()) {
            let l = item
                .pointer("/range/start/line")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let c = item
                .pointer("/range/start/character")
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            dst.push((uri.to_string(), l, c));
        } else if let Some(uri) = item.get("targetUri").and_then(|v| v.as_str()) {
            let ptr = if item.pointer("/targetSelectionRange/start").is_some() {
                "/targetSelectionRange/start"
            } else {
                "/targetRange/start"
            };
            let l = item
                .pointer(&format!("{ptr}/line"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let c = item
                .pointer(&format!("{ptr}/character"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            dst.push((uri.to_string(), l, c));
        }
    };
    match val {
        Value::Array(arr) => {
            for item in arr {
                push_one(item, &mut out);
            }
        }
        Value::Object(_) => push_one(val, &mut out),
        _ => {}
    }
    out
}

fn format_locations(
    server: &str,
    label: &str,
    res: &Value,
    project_root: &Path,
    rules: &RulesConfig,
    limit: usize,
) -> String {
    let locs: Vec<(String, u64, u64)> = extract_location_entries(res)
        .into_iter()
        .filter(|(uri, _, _)| is_uri_allowed(uri, project_root, rules))
        .collect();
    if locs.is_empty() {
        return format!("LSP '{server}' — {label}: no results.");
    }
    let mut lines = vec![format!(
        "LSP '{server}' — {label} ({} result(s)):",
        locs.len()
    )];
    for (uri, l0, c0) in locs.iter().take(limit) {
        let rel = file_uri_to_rel(uri, project_root);
        let snippet = read_line_snippet(uri, *l0, project_root, rules)
            .map(|s| format!("  {s}"))
            .unwrap_or_default();
        lines.push(format!("- {rel}:{}:{}{snippet}", l0 + 1, c0 + 1));
    }
    if locs.len() > limit {
        lines.push(format!("... ({} more truncated)", locs.len() - limit));
    }
    lines.join("\n")
}

fn format_hover(server: &str, res: &Value) -> String {
    if res.is_null() {
        return format!("LSP '{server}' — hover: no information at this position.");
    }
    let Some(contents) = res.get("contents") else {
        return format!("LSP '{server}' — hover: no information at this position.");
    };
    let mut parts = Vec::new();
    match contents {
        Value::String(s) => parts.push(s.clone()),
        Value::Object(obj) => {
            if let Some(v) = obj.get("value").and_then(|x| x.as_str()) {
                parts.push(v.to_string());
            }
        }
        Value::Array(arr) => {
            for item in arr {
                if let Some(s) = item.as_str() {
                    parts.push(s.to_string());
                } else if let Some(v) = item.get("value").and_then(|x| x.as_str()) {
                    parts.push(v.to_string());
                }
            }
        }
        _ => {}
    }
    let body = parts
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n---\n");
    if body.is_empty() {
        return format!("LSP '{server}' — hover: no information at this position.");
    }
    format!("LSP '{server}' — hover:\n{body}")
}

fn collect_doc_symbols(items: &[Value], depth: usize, out: &mut Vec<String>, limit: usize) {
    for sym in items {
        if out.len() >= limit {
            return;
        }
        let name = sym.get("name").and_then(|v| v.as_str()).unwrap_or("?");
        let kind = symbol_kind_label(sym.get("kind").and_then(|v| v.as_u64()).unwrap_or(0));
        let line = sym
            .pointer("/selectionRange/start/line")
            .or_else(|| sym.pointer("/range/start/line"))
            .or_else(|| sym.pointer("/location/range/start/line"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
            + 1;
        let detail = sym
            .get("detail")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| format!(" — {s}"))
            .unwrap_or_default();
        let indent = "  ".repeat(depth);
        out.push(format!("{indent}- [{kind}] {name} (L{line}){detail}"));
        if let Some(children) = sym.get("children").and_then(|v| v.as_array()) {
            collect_doc_symbols(children, depth + 1, out, limit);
        }
    }
}

fn format_document_symbols(server: &str, rel: &str, res: &Value, limit: usize) -> String {
    let Some(arr) = res.as_array() else {
        return format!("LSP '{server}' — symbols in {rel}: none.");
    };
    if arr.is_empty() {
        return format!("LSP '{server}' — symbols in {rel}: none.");
    }
    let mut lines = Vec::new();
    collect_doc_symbols(arr, 0, &mut lines, limit);
    format!(
        "LSP '{server}' — symbols in {rel} ({} shown):\n{}",
        lines.len(),
        lines.join("\n")
    )
}

fn format_workspace_symbols(
    server: &str,
    query: &str,
    res: &Value,
    project_root: &Path,
    rules: &RulesConfig,
    limit: usize,
) -> String {
    let Some(arr) = res.as_array() else {
        return format!("LSP '{server}' — workspace_symbols('{query}'): none.");
    };
    let mut lines = Vec::new();
    let mut total = 0usize;
    for sym in arr {
        let uri = sym
            .pointer("/location/uri")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if !uri.is_empty() && !is_uri_allowed(uri, project_root, rules) {
            continue;
        }
        total += 1;
        if lines.len() >= limit {
            continue;
        }
        let name = sym.get("name").and_then(|v| v.as_str()).unwrap_or("?");
        let kind = symbol_kind_label(sym.get("kind").and_then(|v| v.as_u64()).unwrap_or(0));
        let container = sym
            .get("containerName")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| format!(" in {s}"))
            .unwrap_or_default();
        let loc = if !uri.is_empty() {
            let rel = file_uri_to_rel(uri, project_root);
            let l = sym
                .pointer("/location/range/start/line")
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
                + 1;
            format!(" — {rel}:{l}")
        } else {
            String::new()
        };
        lines.push(format!("- [{kind}] {name}{container}{loc}"));
    }
    if total == 0 {
        return format!("LSP '{server}' — workspace_symbols('{query}'): none.");
    }
    let mut out = format!(
        "LSP '{server}' — workspace_symbols('{query}') ({total} result(s)):\n{}",
        lines.join("\n")
    );
    if total > lines.len() {
        out.push_str(&format!("\n... ({} more truncated)", total - lines.len()));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn lsp_framing_roundtrip() {
        let msg = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"text": "hello \u{03B1}\u{1F680}"}});
        let wire = encode_lsp_message(&msg);
        let mut cursor = BufReader::new(std::io::Cursor::new(wire));
        let decoded = read_lsp_message(&mut cursor).await.unwrap().unwrap();
        assert_eq!(decoded, msg);
    }

    #[test]
    fn uri_normalization_and_relative_paths() {
        let tmp = std::env::temp_dir().join(format!("rebound-lsp-uri-{}", std::process::id()));
        let sub = tmp.join("src");
        let _ = fs::create_dir_all(&sub);
        let file = sub.join("lib.rs");
        let _ = fs::write(&file, "pub fn hi() {}\n");

        let uri = path_to_file_uri(&file).unwrap();
        assert!(uri.starts_with("file:///"));
        let rel = file_uri_to_rel(&uri, &tmp);
        assert_eq!(rel, "src/lib.rs");
        assert_eq!(normalize_uri_key(&uri), normalize_uri_key(&uri.to_ascii_lowercase()));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn formatters_handle_locations_hover_and_symbols() {
        let root = std::env::temp_dir();
        let rules = RulesConfig::default();
        let uri = path_to_file_uri(&root.join("foo.rs")).unwrap();
        let locs = json!([{
            "targetUri": uri,
            "targetSelectionRange": { "start": { "line": 4, "character": 2 }, "end": { "line": 4, "character": 8 } }
        }]);
        let out = format_locations("rust", "definition", &locs, &root, &rules, 10);
        assert!(out.contains("foo.rs:5:3"), "got: {out}");

        let hov = format_hover("rust", &json!({ "contents": { "kind": "markdown", "value": "fn add(a: i32) -> i32" } }));
        assert!(hov.contains("fn add(a: i32) -> i32"));

        let syms = json!([{
            "name": "Engine",
            "kind": 23,
            "selectionRange": { "start": { "line": 0, "character": 0 } },
            "children": [{ "name": "run", "kind": 6, "selectionRange": { "start": { "line": 3, "character": 4 } } }]
        }]);
        let sout = format_document_symbols("rust", "src/lib.rs", &syms, 20);
        assert!(sout.contains("[struct] Engine (L1)"));
        assert!(sout.contains("  - [method] run (L4)"));
    }

    #[test]
    fn language_id_detection_matches_extensions() {
        let cfg = LspServerConfig {
            enabled: true,
            command: "custom".into(),
            args: vec![],
            env: HashMap::new(),
            cwd: String::new(),
            extensions: vec![".foo".into()],
            language_ids: vec!["foolang".into()],
            initialization_options: None,
            settings: None,
            timeout_ms: 5000,
        };
        assert_eq!(language_id_for_path(Path::new("a.rs"), &cfg), "rust");
        assert_eq!(language_id_for_path(Path::new("a.tsx"), &cfg), "typescriptreact");
        assert_eq!(language_id_for_path(Path::new("a.foo"), &cfg), "foolang");
    }
}
