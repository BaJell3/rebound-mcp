use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::config::APP_VERSION;
use crate::tools::{execute_tool_rich, extract_target, tool_definitions, ToolContext};

pub const DEFAULT_PROTOCOL_VERSION: &str = "2025-06-18";

#[derive(Debug, Clone, Serialize)]
pub struct CallRecord {
    pub id: u64,
    pub ts: String,
    pub tool: String,
    pub ok: bool,
    pub ms: u64,
    pub cible: String,
    #[serde(rename = "isBatch", skip_serializing_if = "std::ops::Not::not")]
    pub is_batch: bool,
    #[serde(rename = "sessionId", skip_serializing_if = "String::is_empty")]
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ActiveCall {
    pub id: u64,
    pub tool: String,
    pub cible: String,
    pub debut: String,
    #[serde(rename = "isBatch", skip_serializing_if = "std::ops::Not::not")]
    pub is_batch: bool,
    #[serde(rename = "sessionId", skip_serializing_if = "String::is_empty")]
    pub session_id: String,
}

#[derive(Debug, Clone)]
pub struct McpSession {
    pub id: String,
    pub slot: u32,
    #[allow(dead_code)]
    pub label: String,
    pub client: String,
    pub protocol_version: String,
    pub created_at: DateTime<Utc>,
    pub last_seen: DateTime<Utc>,
    pub calls: u64,
    pub errors: u64,
}

#[derive(Debug, Default)]
pub struct SessionHub {
    pub sessions: HashMap<String, McpSession>,
    pub sse_senders: HashMap<String, mpsc::UnboundedSender<String>>,
    pub sse_tokens: HashMap<String, String>,
    pub active_calls: HashMap<u64, ActiveCall>,
    pub active_seq: u64,
    pub call_seq: u64,
    pub recent_calls: VecDeque<CallRecord>,
    pub total_calls: u64,
    pub total_errors: u64,
    pub last_call_at: Option<String>,
}

fn readable_client_name(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "Agent".to_string();
    }
    let low = trimmed.to_lowercase();
    if low.contains("gemini") {
        return "Gemini".to_string();
    }
    if low.contains("claude") {
        return "Claude".to_string();
    }
    if low.contains("cursor") {
        return "Cursor".to_string();
    }
    if low.contains("antigravity") || low.contains("agy") {
        return "Antigravity".to_string();
    }
    let clean: String = trimmed.chars().take(18).collect();
    clean
}

impl SessionHub {
    fn alloc_slot(&self, now: DateTime<Utc>) -> u32 {
        let mut used = HashSet::new();
        let active_ids: HashSet<&str> = self
            .active_calls
            .values()
            .filter(|c| !c.session_id.is_empty())
            .map(|c| c.session_id.as_str())
            .collect();
        for s in self.sessions.values() {
            let busy = active_ids.contains(s.id.as_str())
                || self.sse_senders.contains_key(&s.id)
                || (s.calls == 0 && (now - s.created_at).num_seconds() < 10);
            if busy && s.slot > 0 {
                used.insert(s.slot);
            }
        }
        let mut slot = 1;
        while used.contains(&slot) {
            slot += 1;
        }
        slot
    }

    pub fn touch_session(&mut self, session_id: &str, client: Option<&str>, proto: Option<&str>) {
        if session_id.is_empty() {
            return;
        }
        let now = Utc::now();
        if !self.sessions.contains_key(session_id) {
            let slot = self.alloc_slot(now);
            self.sessions.insert(
                session_id.to_string(),
                McpSession {
                    id: session_id.to_string(),
                    slot,
                    label: format!("S{slot}"),
                    client: String::new(),
                    protocol_version: DEFAULT_PROTOCOL_VERSION.to_string(),
                    created_at: now,
                    last_seen: now,
                    calls: 0,
                    errors: 0,
                },
            );
            if self.sessions.len() > 100 {
                let cutoff = now - chrono::Duration::hours(1);
                let live_sse: HashSet<String> = self.sse_senders.keys().cloned().collect();
                self.sessions
                    .retain(|k, v| v.last_seen >= cutoff || live_sse.contains(k));
            }
        }
        if let Some(s) = self.sessions.get_mut(session_id) {
            s.last_seen = now;
            if let Some(c) = client.filter(|x| !x.is_empty()) {
                s.client = c.to_string();
            }
            if let Some(p) = proto.filter(|x| !x.is_empty()) {
                s.protocol_version = p.to_string();
            }
        }
    }

    pub fn list_sessions(&self) -> Vec<Value> {
        let now = Utc::now();
        let mut active_by_session: HashMap<&str, u64> = HashMap::new();
        for c in self.active_calls.values() {
            if !c.session_id.is_empty() {
                *active_by_session.entry(c.session_id.as_str()).or_insert(0) += 1;
            }
        }
        let mut sorted: Vec<&McpSession> = self.sessions.values().collect();
        sorted.sort_by(|a, b| b.last_seen.cmp(&a.last_seen));

        // Collapse idle reconnects from the same client and hide empty 0-call handshakes
        let mut by_key: HashMap<String, (&McpSession, u64, bool)> = HashMap::new();
        let mut order: Vec<String> = Vec::new();
        for s in sorted {
            let active = active_by_session.get(s.id.as_str()).copied().unwrap_or(0);
            if s.calls == 0 && active == 0 {
                continue;
            }
            let is_live = active > 0 || self.sse_senders.contains_key(&s.id);
            if !is_live && (now - s.last_seen).num_seconds() > 300 {
                continue;
            }
            let base_name = readable_client_name(&s.client);
            let key = if active > 0 {
                format!("{base_name}:{}", s.id)
            } else {
                base_name.clone()
            };
            if let Some((prev, prev_act, prev_live)) = by_key.get_mut(&key) {
                *prev_act += active;
                *prev_live = *prev_live || is_live;
                if s.last_seen > prev.last_seen {
                    *prev = s;
                }
            } else {
                order.push(key.clone());
                by_key.insert(key, (s, active, is_live));
            }
        }

        // Assign clean labels: "Gemini" (or "Gemini #2" only when 2+ concurrent)
        let mut name_counts: HashMap<String, usize> = HashMap::new();
        for key in &order {
            if let Some((s, _, _)) = by_key.get(key) {
                *name_counts.entry(readable_client_name(&s.client)).or_insert(0) += 1;
            }
        }
        let mut seen_names: HashMap<String, usize> = HashMap::new();
        let mut out: Vec<Value> = Vec::new();
        for key in order {
            if let Some((s, active, _)) = by_key.get(&key) {
                let base = readable_client_name(&s.client);
                let total = *name_counts.get(&base).unwrap_or(&1);
                let idx = {
                    let e = seen_names.entry(base.clone()).or_insert(0);
                    *e += 1;
                    *e
                };
                let label = if total > 1 {
                    format!("{base} #{idx}")
                } else {
                    base
                };
                out.push(json!({
                    "id": s.id,
                    "slot": s.slot,
                    "label": label,
                    "client": s.client,
                    "calls": s.calls,
                    "errors": s.errors,
                    "active": active,
                    "createdAt": s.created_at.to_rfc3339(),
                    "lastSeen": s.last_seen.to_rfc3339(),
                }));
            }
        }
        out.truncate(12);
        out
    }

    pub fn start_active_call(&mut self, tool: &str, cible: &str, session_id: &str) -> u64 {
        self.active_seq += 1;
        let id = self.active_seq;
        let is_batch = matches!(tool, "batch" | "batch_read");
        self.active_calls.insert(
            id,
            ActiveCall {
                id,
                tool: tool.to_string(),
                cible: cible.to_string(),
                debut: Utc::now().to_rfc3339(),
                is_batch,
                session_id: session_id.to_string(),
            },
        );
        id
    }

    pub fn finish_call(
        &mut self,
        active_id: u64,
        tool: &str,
        ok: bool,
        ms: u64,
        cible: String,
        session_id: &str,
    ) {
        self.active_calls.remove(&active_id);
        let now_iso = Utc::now().to_rfc3339();
        self.last_call_at = Some(now_iso.clone());
        self.total_calls += 1;
        if !ok {
            self.total_errors += 1;
        }
        if !session_id.is_empty() {
            self.touch_session(session_id, None, None);
            if let Some(s) = self.sessions.get_mut(session_id) {
                s.calls += 1;
                if !ok {
                    s.errors += 1;
                }
            }
        }
        self.call_seq += 1;
        let is_batch = matches!(tool, "batch" | "batch_read");
        self.recent_calls.push_front(CallRecord {
            id: self.call_seq,
            ts: now_iso,
            tool: tool.to_string(),
            ok,
            ms,
            cible,
            is_batch,
            session_id: session_id.to_string(),
        });
        while self.recent_calls.len() > 100 {
            self.recent_calls.pop_back();
        }
    }
}

pub fn server_instructions(
    project_root: &Path,
    read_only_folders: &HashMap<String, std::path::PathBuf>,
    budget_ms: u64,
) -> String {
    let budget_sec = (budget_ms as f64 / 1000.0).round() as u64;
    let mut lines = vec![
        "Before any task, read AGENTS.md at the root of the shared folder if it exists, then the files it points to.".to_string(),
        "Your tool calls per response are limited: ALWAYS use batch_read for multiple read-only calls (up to 50 in parallel, zero confirmation prompts), read_files for multiple files, and search_files / find_files instead of opening files one by one.".to_string(),
        "NEVER use batch for pure reads (use batch_read instead). For writes, ALWAYS group multiple file creations with write_files, multiple edits in one file with edit_file edits[], or mixed write sequences into a single batch so the user gets at most ONE confirmation prompt per turn.".to_string(),
        format!("Every reply returns in under {budget_sec} s: an oversized batch stops and lists the calls NOT run (resend them); a longer command continues as a background job (job_status)."),
        "If a call timed out on your side, it may still have executed: check with get_recent_calls, list_changes (files), git_status, or list_jobs before retrying, and pass idempotency_key on writes/patches/tasks/ext_call for safe retries.".to_string(),
        "For multi-file edits use apply_patch (atomic unified diff, one undo entry); for long tasks track steps with plan_manage.".to_string(),
        "Git repository in a subfolder: use the repo parameter on git tools (get_current_project lists repositories in the folder).".to_string(),
        "Every write, move, or deletion is recorded: list_changes lists them, undo_change reverts them (tell the user after an error).".to_string(),
        "Paths outside this folder are inaccessible, except read-only lent folders read via @name/path (list_directory on \"@\" lists them).".to_string(),
    ];

    if !read_only_folders.is_empty() {
        let mut names: Vec<String> = read_only_folders.keys().map(|k| format!("@{k}")).collect();
        names.sort();
        lines.push(format!("Read-only folders: {}.", names.join(", ")));
    }
    lines.push("Slash commands (/name) in user messages refer to skills: ALWAYS call use_skill(name) first (strip the leading '/') to load and follow the skill's instructions before acting. Call list_skills to discover available skills.".to_string());
    let project_skills: Vec<String> = crate::skills::discover_skills(project_root, read_only_folders)
        .into_iter()
        .filter(|s| s.source == "project")
        .map(|s| format!("/{}", s.name))
        .collect();
    if !project_skills.is_empty() {
        lines.push(format!("Project skills: {}.", project_skills.join(", ")));
    }

    let cfg = crate::config::effective_config_for_project(project_root);
    let drive = std::env::var("EASY_MCP_DRIVE")
        .ok()
        .or_else(|| {
            cfg.get("driveGemini")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        })
        .unwrap_or_else(|| "IA-Projets".to_string());
    let drive = drive.trim();
    if !drive.is_empty() {
        let base = project_root
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("project");
        lines.push(format!(
            "Google Drive: keep the folder \"{drive}/{base}\" up to date at the root of this account's Drive using your Drive access."
        ));
    }

    let registry = std::env::var("EASY_MCP_REGISTRE")
        .ok()
        .or_else(|| {
            cfg.get("registre")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        })
        .unwrap_or_default();
    if !registry.trim().is_empty() {
        if let Ok(raw) = fs::read_to_string(registry.trim()) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if let Some(arr) = val.get("outils").and_then(|v| v.as_array()) {
                    lines.push(String::new());
                    lines.push("Author's tools and notebooks (use them when applicable):".to_string());
                    for o in arr {
                        let is_carnet = o.get("type").and_then(|v| v.as_str()) == Some("carnet");
                        let has_mots = o
                            .get("mots")
                            .and_then(|v| v.as_str())
                            .is_some_and(|s| !s.is_empty());
                        let has_projets = o
                            .get("projets")
                            .and_then(|v| v.as_array())
                            .is_some_and(|a| !a.is_empty());
                        if !(is_carnet || has_mots || has_projets) {
                            continue;
                        }
                        let nom = o.get("nom").and_then(|v| v.as_str()).unwrap_or("");
                        let sert = o.get("sert_a").and_then(|v| v.as_str()).unwrap_or("");
                        let quand = o.get("quand").and_then(|v| v.as_str()).unwrap_or("");
                        let appel = o.get("appel").and_then(|v| v.as_str()).unwrap_or("");
                        if !nom.is_empty() {
                            lines.push(format!("- {nom}: {sert}. When: {quand}. Call: {appel}."));
                        }
                    }
                }
            }
        }
    }

    let rules = crate::config::current_rules_for_project(project_root);
    let ext_servers = crate::config::current_mcp_servers_for_project(project_root);
    let enabled_ext: Vec<String> = ext_servers
        .iter()
        .filter(|(_, c)| c.enabled)
        .map(|(k, _)| k.clone())
        .collect();
    let has_enabled_ext = !enabled_ext.is_empty();
    if has_enabled_ext {
        let mut sorted = enabled_ext;
        sorted.sort();
        lines.push(format!(
            "External MCP servers available via ext_search / ext_call: {}.",
            sorted.join(", ")
        ));
    }
    let discovered_ext: Vec<String> = crate::mcp_hub::discover_machine_mcp_servers(
        Some(project_root),
        &rules.mcp_config_files,
        rules.auto_discover_mcp,
    )
    .into_iter()
    .filter(|d| !ext_servers.contains_key(&d.name))
    .map(|d| format!("{} ({})", d.name, d.harness))
    .collect();
    if !discovered_ext.is_empty() {
        lines.push(format!(
            "Discovered machine MCP servers (require user approval via ext_search/request_access): {}.",
            discovered_ext.join(", ")
        ));
    }
    if (has_enabled_ext || !discovered_ext.is_empty())
        && !crate::platform::has_interactive_desktop()
    {
        lines.push(
            "Warning: rebound-mcp is running without an interactive desktop session (e.g. Windows Session 0 or headless Linux); GUI/browser automation windows may not be visible."
                .to_string(),
        );
    }

    if !rules.instructions_file.is_empty() {
        let expanded = crate::config::expand_env_vars(&rules.instructions_file);
        let p = Path::new(&expanded);
        let resolved = if p.is_absolute() {
            p.to_path_buf()
        } else {
            let in_proj = project_root.join(p);
            if in_proj.is_file() {
                in_proj
            } else {
                p.to_path_buf()
            }
        };
        if let Ok(txt) = fs::read_to_string(&resolved) {
            let trimmed = txt.trim();
            if !trimmed.is_empty() {
                lines.push(String::new());
                lines.push(trimmed.to_string());
            }
        }
    }
    if !rules.extra_instructions.is_empty() {
        lines.push(String::new());
        lines.push(rules.extra_instructions.clone());
    }

    lines.join("\n")
}

pub async fn handle_rpc(
    msg: Value,
    session_id: &str,
    hub: &Arc<Mutex<SessionHub>>,
    tool_ctx: &ToolContext,
    write_activity_fn: impl Fn(),
) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

    let reply = |result: Value| Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
    let fail = |code: i64, message: String| {
        Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }))
    };

    match method {
        "initialize" => {
            let ver = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_PROTOCOL_VERSION);
            let client = params
                .pointer("/clientInfo/name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !session_id.is_empty() {
                hub.lock().unwrap().touch_session(session_id, Some(client), Some(ver));
            }
            let root = tool_ctx.project_root.read().unwrap().clone();
            reply(json!({
                "protocolVersion": ver,
                "capabilities": {
                    "tools": { "listChanged": false },
                    "resources": { "subscribe": false, "listChanged": false },
                    "prompts": { "listChanged": false },
                    "logging": {}
                },
                "serverInfo": { "name": "rebound-mcp", "version": APP_VERSION },
                "instructions": server_instructions(&root, &tool_ctx.current_read_only_folders(), tool_ctx.current_budget_ms())
            }))
        }
        "notifications/initialized"
        | "notifications/cancelled"
        | "notifications/roots/list_changed" => None,
        "ping" | "logging/setLevel" => reply(json!({})),
        "resources/list" => reply(json!({
            "resources": [
                {
                    "uri": "rebound://project/overview",
                    "name": "Project Overview",
                    "description": "Active project path, git repositories, declared tasks, and external MCP servers.",
                    "mimeType": "text/plain"
                },
                {
                    "uri": "rebound://session/plan",
                    "name": "Session Plan",
                    "description": "Current structured task plan managed via plan_manage.",
                    "mimeType": "text/markdown"
                },
                {
                    "uri": "rebound://session/recent-calls",
                    "name": "Recent Tool Calls",
                    "description": "Latest tool calls handled by this server.",
                    "mimeType": "application/json"
                },
                {
                    "uri": "rebound://session/changes",
                    "name": "Recent File Changes",
                    "description": "Latest undoable file changes recorded for this project.",
                    "mimeType": "text/plain"
                },
                {
                    "uri": "rebound://jobs/list",
                    "name": "Background Jobs",
                    "description": "Running and completed background shell/task jobs.",
                    "mimeType": "application/json"
                }
            ]
        })),
        "resources/read" => {
            let uri = params.get("uri").and_then(|v| v.as_str()).unwrap_or("").trim();
            let root = tool_ctx.project_root.read().unwrap().clone();
            match uri {
                "rebound://project/overview" => {
                    let rules = crate::config::current_rules_for_project(&root);
                    let ext = crate::config::current_mcp_servers_for_project(&root);
                    let lsp_srvs = crate::config::current_lsp_servers_for_project(&root);
                    let tasks: Vec<&str> = rules.tasks.iter().map(|t| t.name.as_str()).collect();
                    let mut srvs: Vec<&str> = ext
                        .iter()
                        .filter(|(_, c)| c.enabled)
                        .map(|(k, _)| k.as_str())
                        .collect();
                    srvs.sort();
                    let mut lsps: Vec<&str> = lsp_srvs
                        .iter()
                        .filter(|(_, c)| c.enabled)
                        .map(|(k, _)| k.as_str())
                        .collect();
                    lsps.sort();
                    let wt_info = {
                        let wt = tool_ctx.worktrees.lock().unwrap();
                        if wt.enabled {
                            format!("enabled ({} active)", wt.list_info(&root).len())
                        } else {
                            "disabled".to_string()
                        }
                    };
                    let sb_summary = tool_ctx
                        .sandbox
                        .as_ref()
                        .map(|s| s.summary())
                        .unwrap_or_else(|| "none".to_string());
                    let text = format!(
                        "Project: {}\nSandbox: {}\nWorktree isolation: {}\nDeclared tasks: {}\nExternal MCP servers: {}\nConfigured LSP servers: {}",
                        crate::config::display_path(&root),
                        sb_summary,
                        wt_info,
                        if tasks.is_empty() { "none".to_string() } else { tasks.join(", ") },
                        if srvs.is_empty() { "none".to_string() } else { srvs.join(", ") },
                        if lsps.is_empty() { "auto".to_string() } else { lsps.join(", ") },
                    );
                    reply(json!({ "contents": [{ "uri": uri, "mimeType": "text/plain", "text": text }] }))
                }
                "rebound://session/plan" => {
                    let text = match tool_ctx.plans.lock().unwrap().get("default") {
                        Some(p) => crate::harness::PlanStore::format_plan(&p),
                        None => "No active plan.".to_string(),
                    };
                    reply(json!({ "contents": [{ "uri": uri, "mimeType": "text/markdown", "text": text }] }))
                }
                "rebound://session/recent-calls" => {
                    let calls: Vec<_> = hub.lock().unwrap().recent_calls.iter().take(30).cloned().collect();
                    let text = serde_json::to_string_pretty(&calls).unwrap_or_else(|_| "[]".to_string());
                    reply(json!({ "contents": [{ "uri": uri, "mimeType": "application/json", "text": text }] }))
                }
                "rebound://session/changes" => {
                    let text = match crate::history::load_changes(&root) {
                        Ok(list) if !list.is_empty() => list
                            .iter()
                            .rev()
                            .take(30)
                            .map(|c| format!("#{} {} - {} ({})", c.id, c.ts, c.summary, c.tool))
                            .collect::<Vec<_>>()
                            .join("\n"),
                        _ => "No recorded changes yet.".to_string(),
                    };
                    reply(json!({ "contents": [{ "uri": uri, "mimeType": "text/plain", "text": text }] }))
                }
                "rebound://jobs/list" => {
                    let snaps = tool_ctx.jobs.lock().unwrap().list_snapshots();
                    let text = serde_json::to_string_pretty(&snaps).unwrap_or_else(|_| "[]".to_string());
                    reply(json!({ "contents": [{ "uri": uri, "mimeType": "application/json", "text": text }] }))
                }
                _ => fail(-32602, format!("Unknown resource URI: {uri}")),
            }
        }
        "resources/templates/list" => reply(json!({ "resourceTemplates": [] })),
        "prompts/list" => {
            let root = tool_ctx.project_root.read().unwrap().clone();
            let skills = crate::skills::discover_skills(&root, &tool_ctx.current_read_only_folders());
            let prompts: Vec<Value> = skills
                .into_iter()
                .map(|s| {
                    json!({
                        "name": s.name,
                        "description": s.description,
                        "arguments": [{ "name": "args", "description": "Optional arguments for the skill", "required": false }]
                    })
                })
                .collect();
            reply(json!({ "prompts": prompts }))
        }
        "prompts/get" => {
            let pname = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let pargs = params
                .pointer("/arguments/args")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let root = tool_ctx.project_root.read().unwrap().clone();
            let skills = crate::skills::discover_skills(&root, &tool_ctx.current_read_only_folders());
            match crate::skills::resolve_skill(&skills, pname)
                .and_then(|s| crate::skills::load_skill_text(s, pargs).map(|t| (s.description.clone(), t)))
            {
                Ok((desc, text)) => reply(json!({
                    "description": desc,
                    "messages": [{ "role": "user", "content": { "type": "text", "text": text } }]
                })),
                Err(e) => fail(-32602, e.to_string()),
            }
        }
        "tools/list" => {
            let sj = *tool_ctx.skip_jail.read().unwrap();
            let apn = *tool_ctx.allow_private_network.read().unwrap();
            let tm = tool_ctx.active_trust_mode();
            reply(json!({ "tools": tool_definitions(sj, tool_ctx.sandbox.is_some(), apn, &tm) }))
        }
        "tools/call" => {
            let tool_name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let tool_args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let cible = extract_target(tool_name, &tool_args);
            let active_id = hub.lock().unwrap().start_active_call(tool_name, &cible, session_id);
            let t0 = Instant::now();
            let deadline = t0 + Duration::from_millis(tool_ctx.current_budget_ms());
            let res = execute_tool_rich(tool_ctx, tool_name, tool_args, deadline, session_id).await;
            let ms = t0.elapsed().as_millis() as u64;
            let ok = res.is_ok();
            hub.lock()
                .unwrap()
                .finish_call(active_id, tool_name, ok, ms, cible, session_id);
            write_activity_fn();

            match res {
                Ok(out) => {
                    let mut content = vec![json!({ "type": "text", "text": out.text })];
                    for (mime, data) in out.images {
                        content.push(json!({
                            "type": "image",
                            "mimeType": mime,
                            "data": data
                        }));
                    }
                    reply(json!({
                        "content": content,
                        "isError": false
                    }))
                }
                Err(err) => reply(json!({
                    "content": [{ "type": "text", "text": format!("Error: {err}") }],
                    "isError": true
                })),
            }
        }
        _ => {
            if id.is_none() {
                None
            } else {
                fail(-32601, format!("Method not found: {method}"))
            }
        }
    }
}
