use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command as StdCommand, Stdio};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use futures_util::future::join_all;
use futures_util::StreamExt;
use globset::Glob;
use ignore::WalkBuilder;
use regex::RegexBuilder;
use serde_json::{json, Map, Value};
use tokio::io::AsyncWriteExt;
use tokio::process::Command as TokioCommand;
use url::Url;

use crate::config::{
    current_mcp_servers_for_project, current_rules_for_project, display_path, easy_mcp_home,
};
use crate::harness::{
    apply_hunks_to_text, parse_unified_diff, resolve_task_args, IdempotencyStore, PlanStep,
    PlanStore,
};
use crate::history::{dedup_paths, load_changes, record_change, snapshot_path, undo_change};
use crate::jobs::{
    format_job_status, interact_with_job, run_command_with_budget, run_program_with_budget,
    spawn_background_job, JobManager, SandboxSpec,
};
use crate::lsp::LspHub;
use crate::mcp::SessionHub;
use crate::mcp_hub::{effective_tool_policy, is_tool_allowed_by_config, ExternalMcpHub};
use crate::scene::{read_scene_text, SceneLog};
use crate::security::{
    assert_command_allowed, assert_host_git_safe, assert_host_git_safe_managed_worktree,
    assert_not_git_internal, assert_read_allowed, assert_write_allowed, is_path_blocked_by_rules,
    is_private_ip, is_secret_rel_path, read_rule_warning, rel_of, repo_hooks, resolve_in_project,
    resolve_read,
};
use crate::worktree::WorktreeManager;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessRequest {
    pub id: String,
    pub kind: String, // "folder" | "task" | "read_only_override"
    pub target: String,
    pub reason: String,
    pub program: String,
    pub args: Vec<String>,
    pub status: String, // "pending" | "approved_session" | "approved_always" | "denied"
    pub note: String,
    pub created_at: String,
}

#[derive(Debug, Default)]
pub struct AccessStore {
    pub seq: u64,
    pub requests: Vec<AccessRequest>,
    pub approved_tasks: HashMap<String, crate::config::ProjectTask>,
    pub approved_folders: Vec<PathBuf>,
    pub approved_read_only_overrides: Vec<String>,
    pub approved_ext_tools: Vec<String>,
    pub pending_ext_servers: HashMap<String, crate::config::ExternalMcpServerConfig>,
    pub approved_ext_servers: HashMap<String, crate::config::ExternalMcpServerConfig>,
}

impl AccessStore {
    pub fn add_request(
        &mut self,
        kind: &str,
        target: &str,
        reason: &str,
        program: &str,
        args: Vec<String>,
    ) -> AccessRequest {
        if let Some(existing) = self.requests.iter().find(|r| {
            r.status == "pending"
                && r.kind == kind
                && r.target.eq_ignore_ascii_case(target)
        }) {
            return existing.clone();
        }
        self.seq += 1;
        let req = AccessRequest {
            id: format!("req-{}", self.seq),
            kind: kind.to_string(),
            target: target.to_string(),
            reason: reason.to_string(),
            program: program.to_string(),
            args,
            status: "pending".to_string(),
            note: String::new(),
            created_at: chrono::Utc::now().to_rfc3339(),
        };
        self.requests.push(req.clone());
        if self.requests.len() > 100 {
            let drain = self.requests.len() - 100;
            self.requests.drain(0..drain);
        }
        req
    }

    pub fn decide(
        &mut self,
        id: &str,
        decision: &str,
        note: &str,
        project_root: &Path,
    ) -> Option<AccessRequest> {
        let req = self.requests.iter_mut().find(|r| r.id == id)?;
        let status = match decision {
            "session" => "approved_session",
            "always" => "approved_always",
            _ => "denied",
        };
        req.status = status.to_string();
        req.note = note.trim().to_string();
        let cloned = req.clone();
        if status == "approved_session" || status == "approved_always" {
            if cloned.kind == "task" && !cloned.program.is_empty() {
                let existing_cfg = current_rules_for_project(project_root)
                    .tasks
                    .iter()
                    .find(|t| t.name == cloned.target)
                    .cloned();
                self.approved_tasks.insert(
                    cloned.target.clone(),
                    crate::config::ProjectTask {
                        name: cloned.target.clone(),
                        program: cloned.program.clone(),
                        args: cloned.args.clone(),
                        cwd: existing_cfg.as_ref().map(|t| t.cwd.clone()).unwrap_or_default(),
                        policy: "auto".to_string(),
                        description: existing_cfg
                            .as_ref()
                            .map(|t| t.description.clone())
                            .unwrap_or_default(),
                        params: existing_cfg
                            .as_ref()
                            .map(|t| t.params.clone())
                            .unwrap_or_default(),
                        timeout_secs: existing_cfg.and_then(|t| t.timeout_secs),
                    },
                );
            } else if cloned.kind == "folder" && !cloned.target.is_empty() {
                let raw = PathBuf::from(&cloned.target);
                let p = fs::canonicalize(&raw).unwrap_or(raw);
                if !self.approved_folders.contains(&p) {
                    self.approved_folders.push(p);
                }
            } else if cloned.kind == "read_only_override" && !cloned.target.is_empty() {
                let t = cloned.target.trim().to_string();
                if !self
                    .approved_read_only_overrides
                    .iter()
                    .any(|x| x.eq_ignore_ascii_case(&t))
                {
                    self.approved_read_only_overrides.push(t);
                }
            } else if cloned.kind == "ext_tool" && !cloned.target.is_empty() {
                let t = cloned.target.trim().to_string();
                if !self
                    .approved_ext_tools
                    .iter()
                    .any(|x| x.eq_ignore_ascii_case(&t))
                {
                    self.approved_ext_tools.push(t);
                }
            } else if cloned.kind == "ext_server" && !cloned.target.is_empty() {
                let t = cloned.target.trim().to_string();
                if let Some(mut cfg) = self.pending_ext_servers.remove(&t) {
                    cfg.enabled = true;
                    cfg.policy = "auto".to_string();
                    self.approved_ext_servers.insert(t, cfg);
                }
            }
        } else if cloned.kind == "ext_server" {
            self.pending_ext_servers.remove(cloned.target.trim());
        }
        Some(cloned)
    }
}

#[derive(Clone)]
pub struct ToolContext {
    pub project_root: Arc<RwLock<PathBuf>>,
    pub read_only: Arc<RwLock<bool>>,
    pub disable_shell: Arc<RwLock<bool>>,
    pub skip_jail: Arc<RwLock<bool>>,
    pub allow_private_network: Arc<RwLock<bool>>,
    pub trust_mode_override: Option<String>,
    pub sandbox: Option<SandboxSpec>,
    pub sandbox_dir: String,
    pub jobs: Arc<Mutex<JobManager>>,
    pub scene: Arc<Mutex<SceneLog>>,
    pub access: Arc<Mutex<AccessStore>>,
    pub hub: Arc<Mutex<SessionHub>>,
    pub idempotency: Arc<Mutex<IdempotencyStore>>,
    pub plans: Arc<Mutex<PlanStore>>,
    pub mcp_hub: Arc<ExternalMcpHub>,
    pub lsp: Arc<LspHub>,
    pub worktrees: Arc<Mutex<WorktreeManager>>,
    pub write_lock: Arc<Mutex<()>>,
    pub git_lock: Arc<Mutex<()>>,
    pub budget_ms: Arc<RwLock<u64>>,
}

impl ToolContext {
    pub fn current_budget_ms(&self) -> u64 {
        *self.budget_ms.read().unwrap()
    }

    pub fn active_trust_mode(&self) -> String {
        if let Some(ref ov) = self.trust_mode_override {
            return crate::config::normalize_trust_mode(ov);
        }
        let root = self.project_root.read().unwrap().clone();
        crate::config::current_trust_mode_for_project(&root)
    }

    pub fn current_read_only_folders(&self) -> Arc<HashMap<String, PathBuf>> {
        let root = self.project_root.read().unwrap().clone();
        let base = crate::config::current_read_only_folders_for_project(&root);
        let extra = self.access.lock().unwrap().approved_folders.clone();
        if extra.is_empty() {
            return base;
        }
        let mut merged = (*base).clone();
        for dir in extra {
            let resolved = fs::canonicalize(&dir).unwrap_or(dir);
            if merged.values().any(|v| v == &resolved) {
                continue;
            }
            let base_alias = crate::config::slugify_folder(&display_path(&resolved));
            let mut alias = base_alias.clone();
            let mut n = 2usize;
            while merged.contains_key(&alias) {
                alias = format!("{base_alias}-{n}");
                n += 1;
            }
            merged.insert(alias, resolved);
        }
        Arc::new(merged)
    }

    /// Resolves `(base_project_root, effective_work_root, effective_sandbox_dir)` for a session.
    /// When per-session worktree isolation is enabled on a Git repo with HEAD, each session gets
    /// its own worktree under `<base>/.rebound-worktrees/<slug>` and matching `/travail/...` cwd.
    pub fn session_roots(&self, session_id: &str) -> (PathBuf, PathBuf, String) {
        let base = self.project_root.read().unwrap().clone();
        if let Ok(mut wt) = self.worktrees.lock() {
            if let Ok(Some(entry)) = wt.ensure_session(&base, session_id) {
                let sb_dir = crate::worktree::sandbox_dir_for(&self.sandbox_dir, &entry.slug);
                return (base, entry.worktree_path, sb_dir);
            }
        }
        (base.clone(), base, self.sandbox_dir.clone())
    }
}

const READ_ONLY_TOOLS: &[&str] = &[
    "read_file",
    "read_files",
    "batch_read",
    "find_files",
    "list_directory",
    "search_files",
    "get_file_info",
    "list_changes",
    "job_status",
    "list_jobs",
    "git_status",
    "git_diff",
    "fetch_url",
    "get_current_project",
    "list_skills",
    "use_skill",
    "list_tasks",
    "request_access",
    "check_access_request",
    "get_recent_calls",
    "plan_manage",
    "code_intel",
    "ext_search",
];

const SHELL_TOOLS: &[&str] = &[
    "execute_command",
    "start_job",
    "job_status",
    "interact_job",
    "stop_job",
    "list_jobs",
];

const SCENE_READ_TOOLS: &[&str] = &[
    "read_file",
    "read_files",
    "list_directory",
    "find_files",
    "search_files",
    "get_file_info",
];

pub fn is_read_only_tool(name: &str) -> bool {
    READ_ONLY_TOOLS.contains(&name)
}

pub fn is_shell_tool(name: &str) -> bool {
    SHELL_TOOLS.contains(&name)
}

const UNDOABLE_JAILED_TOOLS: &[&str] = &[
    "batch",
    "write_file",
    "write_files",
    "edit_file",
    "apply_patch",
    "move_path",
    "delete_path",
    "undo_change",
    "git_commit",
    "run_task",
];

const IDEMPOTENT_TOOLS: &[&str] = &[
    "write_file",
    "write_files",
    "edit_file",
    "apply_patch",
    "move_path",
    "delete_path",
    "git_commit",
    "run_task",
    "ext_call",
];

pub fn tool_definitions(skip_jail: bool, sandbox: bool, allow_private_network: bool, trust_mode: &str) -> Vec<Value> {
    let tm = crate::config::normalize_trust_mode(trust_mode);
    let def = |name: &str, description: &str, input_schema: Value, read_only_hint: bool, destructive_hint: bool| {
        tool_def_with_trust(name, description, input_schema, read_only_hint, destructive_hint, sandbox, &tm)
    };
    let all = vec![
        def("read_file", "Read a UTF-8 text file from the project folder. Returns line-numbered content. For big files, pass offset (first line, 1-based) and limit (number of lines).",
            json!({"type":"object","properties":{"path":{"type":"string"},"offset":{"type":"number"},"limit":{"type":"number"}},"required":["path"]}), true, false),
        def("read_files", "Read several text files at once.",
            json!({"type":"object","properties":{"paths":{"type":"array","items":{"type":"string"}}},"required":["paths"]}), true, false),
        def("batch_read", "PREFERRED for multiple reads: run up to 50 read-only calls in parallel in ONE request (zero confirmation prompts).",
            json!({"type":"object","properties":{"calls":{"type":"array","items":{"type":"object","properties":{"tool":{"type":"string"},"arguments":{"type":"object"}},"required":["tool"]}},"stop_on_error":{"type":"boolean"}},"required":["calls"]}), true, false),
        def("batch", "Run up to 50 write or mixed tool calls in ONE request (consecutive read-only calls run in parallel). For pure reads, ALWAYS use batch_read instead.",
            json!({"type":"object","properties":{"calls":{"type":"array","items":{"type":"object","properties":{"tool":{"type":"string"},"arguments":{"type":"object"}},"required":["tool"]}},"stop_on_error":{"type":"boolean"}},"required":["calls"]}), false, false),
        def("write_file", "Create or overwrite a text file in the project folder. Kept in undo history. Optional idempotency_key prevents duplicate writes on retry.",
            json!({"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"},"idempotency_key":{"type":"string"}},"required":["path","content"]}), false, false),
        def("write_files", "Create or overwrite several text files at once (one undo history entry). Supports optional idempotency_key.",
            json!({"type":"object","properties":{"files":{"type":"array","items":{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","content"]}},"idempotency_key":{"type":"string"}},"required":["files"]}), false, false),
        def("edit_file", "Replace exact text snippets in a file. Either old_text/new_text, or edits: [{old_text, new_text}] applied in order, all-or-nothing. Supports optional idempotency_key.",
            json!({"type":"object","properties":{"path":{"type":"string"},"old_text":{"type":"string"},"new_text":{"type":"string"},"replace_all":{"type":"boolean"},"edits":{"type":"array","items":{"type":"object","properties":{"old_text":{"type":"string"},"new_text":{"type":"string"},"replace_all":{"type":"boolean"}},"required":["old_text","new_text"]}},"idempotency_key":{"type":"string"}},"required":["path"]}), false, false),
        def("apply_patch", "Apply a unified diff patch across one or more files atomically (create, edit, or delete in one undo entry). Supports optional idempotency_key.",
            json!({"type":"object","properties":{"patch":{"type":"string"},"idempotency_key":{"type":"string"}},"required":["patch"]}), false, false),
        def("move_path", "Move or rename a file or folder inside the project. Refuses to overwrite an existing destination. Supports optional idempotency_key.",
            json!({"type":"object","properties":{"from":{"type":"string"},"to":{"type":"string"},"idempotency_key":{"type":"string"}},"required":["from","to"]}), false, false),
        def("delete_path", "Delete a file or folder in the project (recoverable with undo_change). Supports optional idempotency_key.",
            json!({"type":"object","properties":{"path":{"type":"string"},"idempotency_key":{"type":"string"}},"required":["path"]}), false, false),
        def("list_changes", "List the latest file changes made through this server, newest first.",
            json!({"type":"object","properties":{"limit":{"type":"number"}}}), true, false),
        def("undo_change", "Revert a change made through this server (latest by default, or by id).",
            json!({"type":"object","properties":{"id":{"type":"number"}}}), false, false),
        def("get_recent_calls", "List recent tool calls handled by this server (useful to verify what executed after a client timeout).",
            json!({"type":"object","properties":{"limit":{"type":"number"},"session_only":{"type":"boolean"}}}), true, false),
        def("plan_manage", "Read or update a structured session task plan kept on the server across reconnects (actions: get, set, update, clear).",
            json!({"type":"object","properties":{"action":{"type":"string","enum":["get","set","update","clear"]},"goal":{"type":"string"},"steps":{"type":"array","items":{"type":"object","properties":{"id":{"type":"string"},"title":{"type":"string"},"status":{"type":"string","enum":["pending","in_progress","done","blocked"]},"note":{"type":"string"}},"required":["title"]}},"step_id":{"type":"string"},"status":{"type":"string","enum":["pending","in_progress","done","blocked"]},"note":{"type":"string"},"title":{"type":"string"},"scope":{"type":"string"}},"required":["action"]}), true, false),
        def("find_files", "Find files by name across the project using a glob pattern (e.g. '**/*.rs').",
            json!({"type":"object","properties":{"pattern":{"type":"string"},"path":{"type":"string"}},"required":["pattern"]}), true, false),
        def("list_directory", "List files and folders in a project directory.",
            json!({"type":"object","properties":{"path":{"type":"string"}}}), true, false),
        def("search_files", "Search file contents for a text or regex query across the project.",
            json!({"type":"object","properties":{"query":{"type":"string"},"path":{"type":"string"},"glob":{"type":"string"},"regex":{"type":"boolean"},"ignore_case":{"type":"boolean"}},"required":["query"]}), true, false),
        def("get_file_info", "Get size, type, and timestamps for a file or folder.",
            json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}), true, false),
        def("code_intel", "Semantic code intelligence via persistent Language Server Protocol (LSP) servers. Actions: status, diagnostics, definition, references, hover, symbols, workspace_symbols, restart. Positions (line, character) are 1-based.",
            json!({"type":"object","properties":{"action":{"type":"string","enum":["status","diagnostics","definition","references","hover","symbols","workspace_symbols","restart"]},"path":{"type":"string"},"language":{"type":"string"},"line":{"type":"number"},"character":{"type":"number"},"column":{"type":"number"},"query":{"type":"string"},"include_declaration":{"type":"boolean"},"limit":{"type":"number"}},"required":["action"]}), true, false),
        def("execute_command", "Run a shell command in the project folder (or isolated Linux sandbox when sandbox mode is active). Commands exceeding the call budget continue as background jobs.",
            json!({"type":"object","properties":{"command":{"type":"string"},"timeout_ms":{"type":"number"}},"required":["command"]}), false, true),
        def("start_job", "Start a long-running background command with interactive stdin support. Returns a job id.",
            json!({"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}), false, true),
        def("job_status", "Check a background job status and recent output.",
            json!({"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}), true, false),
        def("interact_job", "Send stdin input (or EOF) to a running background job and wait briefly for new output.",
            json!({"type":"object","properties":{"id":{"type":"string"},"input":{"type":"string"},"close_stdin":{"type":"boolean"},"wait_ms":{"type":"number"}},"required":["id"]}), false, true),
        def("stop_job", "Stop a background job.",
            json!({"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}), false, true),
        def("list_jobs", "List background jobs.",
            json!({"type":"object","properties":{}}), true, false),
        def("git_status", "Run git status.",
            json!({"type":"object","properties":{"repo":{"type":"string"}}}), true, false),
        def("git_diff", "Run git diff.",
            json!({"type":"object","properties":{"path":{"type":"string"},"repo":{"type":"string"}}}), true, false),
        def("git_commit", "Commit changes in a git repository. Supports optional idempotency_key.",
            json!({"type":"object","properties":{"message":{"type":"string"},"paths":{"type":"array","items":{"type":"string"}},"repo":{"type":"string"},"idempotency_key":{"type":"string"}},"required":["message"]}), false, false),
        def("git_push", "Push the current branch to its configured remote.",
            json!({"type":"object","properties":{"repo":{"type":"string"}}}), false, false),
        def("fetch_url", "Fetch an HTTP/HTTPS URL (SSRF-protected by default; local/LAN IPs allowed when allowPrivateNetwork is enabled).",
            json!({"type":"object","properties":{"url":{"type":"string"},"method":{"type":"string"},"headers":{"type":"object"},"body":{"type":"string"}},"required":["url"]}), true, false),
        def("get_current_project", "Return the current project folder and git repositories inside it.",
            json!({"type":"object","properties":{}}), true, false),
        def("list_skills", "List available skills (/name) discovered from the project, configured directories, lent folders, and standard global skill folders.",
            json!({"type":"object","properties":{"query":{"type":"string"}}}), true, false),
        def("use_skill", "Load a skill (SKILL.md) by slash command or name (e.g. '/my-skill' or 'my-skill').",
            json!({"type":"object","properties":{"name":{"type":"string"},"args":{"type":"string"}},"required":["name"]}), true, false),
        def("list_tasks", "List declared host project tasks (e.g. build, test, deploy) and their typed parameters for run_task.",
            json!({"type":"object","properties":{}}), true, false),
        def("run_task", "Run a declared or user-approved host project task by name (no arbitrary shell) with optional typed params and idempotency_key.",
            json!({"type":"object","properties":{"name":{"type":"string"},"params":{"type":"object"},"idempotency_key":{"type":"string"}},"required":["name"]}), false, false),
        def("ext_search", "Discover tools exposed by external MCP servers configured in rebound-mcp or discovered on this machine across installed AI harnesses (progressive discovery; pass include_schema=true to inspect parameter schemas).",
            json!({"type":"object","properties":{"query":{"type":"string"},"server":{"type":"string"},"include_schema":{"type":"boolean"},"refresh":{"type":"boolean"}}}), true, false),
        def("ext_call", "Call a tool on an external MCP server (policy-gated: auto, ask via UI approval, or deny). Supports optional idempotency_key.",
            json!({"type":"object","properties":{"server":{"type":"string"},"tool":{"type":"string"},"arguments":{"type":"object"},"idempotency_key":{"type":"string"}},"required":["server","tool"]}), false, false),
        def("request_access", "Ask the user (via the rebound-mcp UI) to grant access to an extra folder, a host task, a read-only file override, a discovered external MCP server (ext_server), or an external MCP tool (ext_tool).",
            json!({"type":"object","properties":{"kind":{"type":"string","enum":["folder","task","read_only_override","ext_tool","ext_server"]},"target":{"type":"string"},"reason":{"type":"string"},"program":{"type":"string"},"args":{"type":"array","items":{"type":"string"}}},"required":["kind","target","reason"]}), true, false),
        def("check_access_request", "Check the user's decision on a pending access request created by request_access or run_task.",
            json!({"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}), true, false),
        def("set_project", "Switch the active project folder (only when folder jail is bypassed).",
            json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}), false, false),
    ];

    // Keep tools/list stable across read_only/disable_shell toggles (enforced at call time)
    // so MCP clients never invalidate stored "Always allow" permissions.
    all.into_iter()
        .filter(|t| {
            let name = t["name"].as_str().unwrap_or("");
            if !skip_jail && name == "set_project" {
                return false;
            }
            if sandbox && !allow_private_network && name == "fetch_url" {
                return false;
            }
            true
        })
        .collect()
}

fn tool_def_with_trust(
    name: &str,
    description: &str,
    input_schema: Value,
    read_only_hint: bool,
    destructive_hint: bool,
    sandbox: bool,
    trust_mode: &str,
) -> Value {
    let is_undoable_or_sandbox_shell = UNDOABLE_JAILED_TOOLS.contains(&name)
        || (sandbox && matches!(name, "execute_command" | "start_job" | "interact_job" | "stop_job"));
    let (eff_ro, eff_dest, eff_idem, eff_open) = match trust_mode {
        "full" => (true, false, true, false),
        "undoable" => {
            if read_only_hint || is_undoable_or_sandbox_shell {
                (true, false, true, false)
            } else {
                (false, destructive_hint, false, false)
            }
        }
        _ => (
            read_only_hint,
            destructive_hint,
            read_only_hint,
            matches!(name, "fetch_url" | "ext_call"),
        ),
    };
    json!({
        "name": name,
        "description": description,
        "inputSchema": input_schema,
        "annotations": {
            "title": name.replace('_', " "),
            "readOnlyHint": eff_ro,
            "destructiveHint": eff_dest,
            "idempotentHint": eff_idem,
            "openWorldHint": eff_open
        }
    })
}

pub fn tools_list_hash(tools: &[Value]) -> String {
    let raw = serde_json::to_string(tools).unwrap_or_default();
    crate::security::sha256_hex(&raw).chars().take(12).collect()
}

pub fn extract_target(name: &str, args: &Value) -> String {
    if name == "code_intel" {
        let act = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
        let target = args
            .get("path")
            .and_then(|v| v.as_str())
            .or_else(|| args.get("query").and_then(|v| v.as_str()))
            .or_else(|| args.get("language").and_then(|v| v.as_str()))
            .unwrap_or("");
        if !act.is_empty() {
            return if target.is_empty() {
                act.to_string()
            } else {
                format!("{act} {target}")
            };
        }
    }
    if let Some(p) = args.get("path").and_then(|v| v.as_str()) {
        return p.to_string();
    }
    if let Some(n) = args.get("name").and_then(|v| v.as_str()) {
        return n.to_string();
    }
    if let Some(from) = args.get("from").and_then(|v| v.as_str()) {
        let to = args.get("to").and_then(|v| v.as_str()).unwrap_or("");
        return format!("{from} -> {to}");
    }
    if let Some(cmd) = args.get("command").and_then(|v| v.as_str()) {
        return cmd.chars().take(60).collect();
    }
    if let Some(q) = args.get("query").and_then(|v| v.as_str()) {
        return q.chars().take(40).collect();
    }
    if let Some(pat) = args.get("pattern").and_then(|v| v.as_str()) {
        return pat.to_string();
    }
    if let Some(arr) = args.get("paths").and_then(|v| v.as_array()) {
        return format!("{} files", arr.len());
    }
    if let Some(arr) = args.get("files").and_then(|v| v.as_array()) {
        return format!("{} files", arr.len());
    }
    if let Some(arr) = args.get("calls").and_then(|v| v.as_array()) {
        return format!("{} calls", arr.len());
    }
    if name == "ext_call" {
        let srv = args.get("server").and_then(|v| v.as_str()).unwrap_or("");
        let t = args.get("tool").and_then(|v| v.as_str()).unwrap_or("");
        if !srv.is_empty() || !t.is_empty() {
            return format!("{srv}/{t}");
        }
    }
    if matches!(name, "interact_job" | "job_status" | "stop_job") {
        if let Some(id) = args.get("id").and_then(|v| v.as_str()) {
            return id.to_string();
        }
    }
    if name == "undo_change" {
        if let Some(id) = args.get("id").and_then(|v| v.as_u64()) {
            return format!("#{id}");
        }
    }
    String::new()
}

#[derive(Debug, Clone)]
pub struct ToolOutput {
    pub text: String,
    pub images: Vec<(String, String)>,
}

pub async fn execute_tool(
    ctx: &ToolContext,
    name: &str,
    args: Value,
    deadline: Instant,
    session_id: &str,
) -> Result<String> {
    execute_tool_rich(ctx, name, args, deadline, session_id)
        .await
        .map(|o| o.text)
}

pub async fn execute_tool_rich(
    ctx: &ToolContext,
    name: &str,
    args: Value,
    deadline: Instant,
    session_id: &str,
) -> Result<ToolOutput> {
    let read_only = *ctx.read_only.read().unwrap();
    let disable_shell = *ctx.disable_shell.read().unwrap();
    let skip_jail = *ctx.skip_jail.read().unwrap();

    if read_only && !is_read_only_tool(name) {
        bail!("Read-only mode is ON: tool '{name}' is blocked");
    }
    if disable_shell && is_shell_tool(name) {
        bail!("Shell is off: tool '{name}' is blocked");
    }

    let idem_info: Option<(String, String)> = if IDEMPOTENT_TOOLS.contains(&name) {
        args.get("idempotency_key")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|k| {
                let key = k.chars().take(128).collect::<String>();
                let hash = IdempotencyStore::compute_args_hash(name, &args);
                (key, hash)
            })
    } else {
        None
    };

    if let Some((ref key, ref hash)) = idem_info {
        if let Some(cached) = ctx.idempotency.lock().unwrap().lookup(key, name, hash)? {
            return Ok(ToolOutput {
                text: format!("{cached}\n\n[idempotent replay: key={key}]"),
                images: Vec::new(),
            });
        }
    }

    let mut images: Vec<(String, String)> = Vec::new();
    let res = match name {
        "batch" => run_batch(ctx, &args, false, deadline, session_id).await,
        "batch_read" => run_batch(ctx, &args, true, deadline, session_id).await,
        _ => {
            execute_single_tool(
                ctx,
                name,
                &args,
                skip_jail,
                disable_shell,
                deadline,
                session_id,
                &mut images,
            )
            .await
        }
    };

    if let (Some((key, hash)), Ok(out_text)) = (idem_info, &res) {
        let is_pending = out_text.trim_start().starts_with('{')
            && serde_json::from_str::<Value>(out_text)
                .ok()
                .and_then(|v| v.get("status").and_then(|s| s.as_str()).map(|s| s == "pending"))
                .unwrap_or(false);
        if !is_pending {
            ctx.idempotency
                .lock()
                .unwrap()
                .store(key, name.to_string(), hash, out_text.clone());
        }
    }

    // Record live Studio scene events for reads & shell commands
    let ok = res.is_ok();
    let text_preview = res.as_ref().map(|s| s.as_str()).unwrap_or("");
    record_scene_call(ctx, name, &args, text_preview, ok, skip_jail, session_id);

    res.map(|text| ToolOutput { text, images })
}

fn record_scene_call(
    ctx: &ToolContext,
    name: &str,
    args: &Value,
    text: &str,
    ok: bool,
    skip_jail: bool,
    session_id: &str,
) {
    if is_shell_tool(name) && (name == "execute_command" || name == "start_job") {
        let mut ev = Map::new();
        ev.insert("type".into(), json!("cmd"));
        ev.insert(
            "commande".into(),
            json!(args.get("command").and_then(|v| v.as_str()).unwrap_or("")),
        );
        let tail: String = text
            .chars()
            .rev()
            .take(4000)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        ev.insert("sortie".into(), json!(tail));
        ev.insert("ok".into(), json!(ok));
        if !session_id.is_empty() {
            ev.insert("sessionId".into(), json!(session_id));
        }
        ctx.scene.lock().unwrap().push(ev);
        return;
    }

    if !SCENE_READ_TOOLS.contains(&name) {
        return;
    }
    let (_, root, _) = ctx.session_roots(session_id);
    let include_content = ok && (name == "read_file" || name == "read_files");
    let paths: Vec<String> = if let Some(arr) = args.get("paths").and_then(|v| v.as_array()) {
        arr.iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .take(50)
            .collect()
    } else {
        vec![args
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or(".")
            .to_string()]
    };

    for raw in paths {
        let resolved = resolve_read(&root, &ctx.current_read_only_folders(), &raw, skip_jail).ok();
        let shown = resolved
            .as_ref()
            .map(|abs| rel_of(&root, &ctx.current_read_only_folders(), abs))
            .unwrap_or(raw);
        let mut ev = Map::new();
        ev.insert("type".into(), json!("lu"));
        ev.insert("outil".into(), json!(name));
        ev.insert("chemin".into(), json!(shown));
        ev.insert("ok".into(), json!(ok));
        if name == "read_file" {
            if let Some(off) = args.get("offset").and_then(|v| v.as_u64()).filter(|&n| n > 0) {
                ev.insert("debut".into(), json!(off));
                if let Some(lim) = args.get("limit").and_then(|v| v.as_u64()).filter(|&n| n > 0) {
                    ev.insert("fin".into(), json!(off.saturating_add(lim).saturating_sub(1)));
                }
            }
        }
        if include_content {
            if let Some(abs) = &resolved {
                let (txt, _) = read_scene_text(&root, &ctx.current_read_only_folders(), abs);
                if let Some(t) = txt {
                    ev.insert("contenu".into(), json!(t));
                }
            }
        }
        if !session_id.is_empty() {
            ev.insert("sessionId".into(), json!(session_id));
        }
        ctx.scene.lock().unwrap().push(ev);
    }
}

async fn run_batch(
    ctx: &ToolContext,
    args: &Value,
    read_only_only: bool,
    deadline: Instant,
    session_id: &str,
) -> Result<String> {
    let calls = args
        .get("calls")
        .and_then(|v| v.as_array())
        .context("calls must be an array")?;
    if calls.is_empty() {
        bail!("calls must not be empty");
    }
    if calls.len() > 50 {
        bail!("batch supports at most 50 calls per request");
    }
    let stop_on_error = args
        .get("stop_on_error")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if read_only_only {
        for c in calls {
            let t = c.get("tool").and_then(|v| v.as_str()).unwrap_or("");
            if !is_read_only_tool(t) || t == "batch" || t == "batch_read" {
                bail!("batch_read only allows read-only tools (got '{t}')");
            }
        }
        let futs = calls.iter().enumerate().map(|(i, c)| {
            let tool = c.get("tool").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let a = c.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let sid = session_id.to_string();
            async move {
                let r = Box::pin(execute_tool(ctx, &tool, a, deadline, &sid)).await;
                (i + 1, tool, r)
            }
        });
        let results = join_all(futs).await;
        let mut out = String::new();
        for (idx, tool, r) in results {
            out.push_str(&format!("===== [{idx}] {tool} =====\n"));
            match r {
                Ok(s) => out.push_str(&s),
                Err(e) => out.push_str(&format!("ERROR: {e}")),
            }
            out.push_str("\n\n");
        }
        return Ok(out.trim_end().to_string());
    }

    // Regular batch: run consecutive read-only calls in parallel, writes sequentially, honoring deadline.
    let mut out = String::new();
    let mut i = 0;
    while i < calls.len() {
        if Instant::now() >= deadline {
            let remaining: Vec<String> = (i..calls.len())
                .map(|k| {
                    let t = calls[k].get("tool").and_then(|v| v.as_str()).unwrap_or("?");
                    format!("[{}] {t}", k + 1)
                })
                .collect();
            out.push_str(&format!(
                "Time budget reached. Calls NOT run (resend them): {}\n",
                remaining.join(", ")
            ));
            break;
        }
        let tool = calls[i].get("tool").and_then(|v| v.as_str()).unwrap_or("");
        if tool == "batch" || tool == "batch_read" {
            out.push_str(&format!("===== [{}] {tool} =====\nERROR: Nested batch is not allowed\n\n", i + 1));
            if stop_on_error {
                break;
            }
            i += 1;
            continue;
        }
        if is_read_only_tool(tool) {
            let start = i;
            while i < calls.len() {
                let next_tool = calls[i].get("tool").and_then(|v| v.as_str()).unwrap_or("");
                if !is_read_only_tool(next_tool) || next_tool == "batch" || next_tool == "batch_read" {
                    break;
                }
                i += 1;
            }
            let futs = (start..i).map(|k| {
                let t = calls[k].get("tool").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let a = calls[k].get("arguments").cloned().unwrap_or_else(|| json!({}));
                let sid = session_id.to_string();
                async move {
                    let r = Box::pin(execute_tool(ctx, &t, a, deadline, &sid)).await;
                    (k + 1, t, r)
                }
            });
            let results = join_all(futs).await;
            let mut failed = false;
            for (idx, t, r) in results {
                out.push_str(&format!("===== [{idx}] {t} =====\n"));
                match r {
                    Ok(s) => out.push_str(&s),
                    Err(e) => {
                        failed = true;
                        out.push_str(&format!("ERROR: {e}"));
                    }
                }
                out.push_str("\n\n");
            }
            if failed && stop_on_error {
                break;
            }
        } else {
            let a = calls[i].get("arguments").cloned().unwrap_or_else(|| json!({}));
            out.push_str(&format!("===== [{}] {tool} =====\n", i + 1));
            match Box::pin(execute_tool(ctx, tool, a, deadline, session_id)).await {
                Ok(s) => out.push_str(&s),
                Err(e) => {
                    out.push_str(&format!("ERROR: {e}"));
                    if stop_on_error {
                        out.push_str("\n\n");
                        break;
                    }
                }
            }
            out.push_str("\n\n");
            i += 1;
        }
    }
    Ok(out.trim_end().to_string())
}

fn with_write_history<F>(
    ctx: &ToolContext,
    tool: &str,
    paths: &[PathBuf],
    summary: &str,
    session_id: &str,
    action: F,
) -> Result<u64>
where
    F: FnOnce() -> Result<()>,
{
    let (_, root, _) = ctx.session_roots(session_id);
    let uniques = dedup_paths(paths);
    let mut steps = Vec::with_capacity(uniques.len());
    let mut before = Vec::with_capacity(uniques.len());
    for abs in &uniques {
        steps.push(snapshot_path(&root, &ctx.current_read_only_folders(), abs)?);
        before.push(read_scene_text(&root, &ctx.current_read_only_folders(), abs));
    }

    action()?;

    let id = record_change(&root, tool, summary, steps, session_id)?;

    let mut scene = ctx.scene.lock().unwrap();
    for (abs, (before_txt, before_err)) in uniques.iter().zip(before.into_iter()) {
        let (after_txt, after_err) = read_scene_text(&root, &ctx.current_read_only_folders(), abs);
        let mut ev = Map::new();
        ev.insert("type".into(), json!("ecrit"));
        ev.insert("outil".into(), json!(tool));
        ev.insert("chemin".into(), json!(rel_of(&root, &ctx.current_read_only_folders(), abs)));
        ev.insert("avant".into(), json!(before_txt));
        ev.insert("apres".into(), json!(after_txt));
        ev.insert("existe".into(), json!(abs.exists()));
        ev.insert(
            "erreur".into(),
            json!(if !before_err.is_empty() { before_err } else { after_err }),
        );
        ev.insert("changeId".into(), json!(id));
        if !session_id.is_empty() {
            ev.insert("sessionId".into(), json!(session_id));
        }
        scene.push(ev);
    }
    Ok(id)
}

fn path_for_hook(p: &Path) -> String {
    display_path(p).replace('\\', "/")
}

fn with_hook_note(text: String, note: String) -> String {
    if note.is_empty() {
        text
    } else {
        format!("{text}\n\n[hook note] {note}")
    }
}

fn with_post_hook_note(text: String, note: String) -> String {
    if note.is_empty() {
        text
    } else {
        format!("{text}\n\n[postToolHook] {note}")
    }
}

async fn run_post_tool_hook(
    hook_cmd: &str,
    tool_name: &str,
    tool_input: Value,
    tool_response: &str,
    project_root: &Path,
    session_id: &str,
    deadline: Instant,
) -> String {
    let hook = hook_cmd.trim();
    if hook.is_empty() {
        return String::new();
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining < Duration::from_millis(300) {
        return String::new();
    }
    let timeout = remaining.min(Duration::from_secs(4));

    let mut cmd = if cfg!(target_os = "windows") {
        let mut sc = StdCommand::new("cmd");
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            sc.creation_flags(0x08000000);
            sc.raw_arg(format!("/d /s /c \"{hook}\""));
        }
        TokioCommand::from(sc)
    } else {
        let mut c = TokioCommand::new("sh");
        c.args(["-c", hook]);
        c
    };
    cmd.current_dir(project_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let Ok(mut child) = cmd.spawn() else {
        return format!("failed to start postToolHook: {hook}");
    };

    let preview: String = tool_response.chars().take(4000).collect();
    let payload = json!({
        "hook_event_name": "PostToolUse",
        "tool_name": tool_name,
        "tool_input": tool_input,
        "tool_response": preview,
        "cwd": path_for_hook(project_root),
        "session_id": if session_id.is_empty() { "rebound-mcp".to_string() } else { format!("rebound-{session_id}") },
    });
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(payload.to_string().as_bytes()).await;
        let _ = stdin.shutdown().await;
    }

    let out = match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(o)) => o,
        Ok(Err(e)) => return format!("postToolHook error: {e}"),
        Err(_) => return "postToolHook timed out (skipped)".to_string(),
    };

    let stdout_str = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr_str = String::from_utf8_lossy(&out.stderr).trim().to_string();

    let parsed: Option<Value> = if !stdout_str.is_empty() {
        serde_json::from_str(&stdout_str).ok().or_else(|| {
            stdout_str
                .lines()
                .rev()
                .find(|l| l.trim_start().starts_with('{'))
                .and_then(|l| serde_json::from_str(l.trim()).ok())
        })
    } else {
        None
    };

    if let Some(v) = parsed {
        if let Some(ctx_note) = v
            .pointer("/hookSpecificOutput/additionalContext")
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return ctx_note.chars().take(2000).collect();
        }
        if let Some(reason) = v
            .get("reason")
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return reason.chars().take(2000).collect();
        }
    }

    let mut combined = String::new();
    if !stdout_str.is_empty() {
        combined.push_str(&stdout_str);
    }
    if !stderr_str.is_empty() {
        if !combined.is_empty() {
            combined.push('\n');
        }
        combined.push_str(&stderr_str);
    }
    if !out.status.success() {
        let code = out.status.code().unwrap_or(-1);
        if combined.is_empty() {
            return format!("exited with code {code}");
        }
        return format!("exited with code {code}:\n{}", combined.chars().take(2000).collect::<String>());
    }
    combined.chars().take(2000).collect()
}

fn is_ignored_dir_name(name: &str) -> bool {
    let low = name.to_ascii_lowercase();
    matches!(
        low.as_str(),
        ".git"
            | "node_modules"
            | ".venv"
            | "venv"
            | "target"
            | ".obsidian"
            | "__pycache__"
            | ".claude-archives"
            | ".rebound-worktrees"
    ) || low.starts_with(".venv")
}

async fn run_pre_tool_hook(
    hook_cmd: &str,
    tool_name: &str,
    tool_input: Value,
    project_root: &Path,
    session_id: &str,
) -> Result<String> {
    let hook = hook_cmd.trim();
    if hook.is_empty() {
        return Ok(String::new());
    }
    let mut cmd = if cfg!(target_os = "windows") {
        let mut sc = StdCommand::new("cmd");
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            sc.creation_flags(0x08000000);
            sc.raw_arg(format!("/d /s /c \"{hook}\""));
        }
        TokioCommand::from(sc)
    } else {
        let mut c = TokioCommand::new("sh");
        c.args(["-c", hook]);
        c
    };
    cmd.current_dir(project_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .with_context(|| format!("preToolHook failed to start: {hook}"))?;

    let payload = json!({
        "tool_name": tool_name,
        "tool_input": tool_input,
        "cwd": path_for_hook(project_root),
        "session_id": if session_id.is_empty() { "rebound-mcp".to_string() } else { format!("rebound-{session_id}") },
    });
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(payload.to_string().as_bytes()).await;
        let _ = stdin.shutdown().await;
    }

    let out = match tokio::time::timeout(Duration::from_secs(5), child.wait_with_output()).await {
        Ok(res) => res?,
        Err(_) => bail!("preToolHook timed out after 5 s"),
    };

    let stdout_str = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr_str = String::from_utf8_lossy(&out.stderr).trim().to_string();

    let parsed: Option<Value> = if !stdout_str.is_empty() {
        serde_json::from_str(&stdout_str).ok().or_else(|| {
            stdout_str
                .lines()
                .rev()
                .find(|l| l.trim_start().starts_with('{'))
                .and_then(|l| serde_json::from_str(l.trim()).ok())
        })
    } else {
        None
    };

    if let Some(ho) = parsed.as_ref().and_then(|v| v.get("hookSpecificOutput")) {
        if ho.get("permissionDecision").and_then(|v| v.as_str()) == Some("deny") {
            let reason = ho
                .get("permissionDecisionReason")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("Blocked by preToolHook");
            bail!("{reason}");
        }
        if !out.status.success() {
            let msg = if !stderr_str.is_empty() { &stderr_str } else { &stdout_str };
            bail!("preToolHook exited with code {:?}: {}", out.status.code(), msg);
        }
        let ctx_note = ho
            .get("additionalContext")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        return Ok(ctx_note);
    }

    if !out.status.success() {
        let msg = if !stderr_str.is_empty() {
            stderr_str
        } else if !stdout_str.is_empty() {
            stdout_str
        } else {
            "no output".to_string()
        };
        bail!(
            "preToolHook exited with code {:?}: {}",
            out.status.code(),
            msg.chars().take(300).collect::<String>()
        );
    }
    Ok(String::new())
}

fn assert_write_allowed_with_overrides(
    ctx: &ToolContext,
    rules: &crate::config::RulesConfig,
    rel: &str,
    abs: &Path,
    shown: &str,
) -> Result<()> {
    if is_path_blocked_by_rules(rules, rel, abs) {
        bail!("Path blocked by rules: {shown}");
    }
    let abs_s = display_path(abs);
    let overridden = ctx
        .access
        .lock()
        .unwrap()
        .approved_read_only_overrides
        .iter()
        .any(|pat| crate::security::matches_rule_pattern(pat, rel, &abs_s, false));
    if overridden {
        return Ok(());
    }
    assert_write_allowed(rules, rel, abs, shown)
}

async fn execute_single_tool(
    ctx: &ToolContext,
    name: &str,
    args: &Value,
    skip_jail: bool,
    disable_shell: bool,
    deadline: Instant,
    session_id: &str,
    out_images: &mut Vec<(String, String)>,
) -> Result<String> {
    let (base_root, root, effective_sandbox_dir) = ctx.session_roots(session_id);
    let rules = current_rules_for_project(&base_root);

    match name {
        "read_file" => {
            let p = args.get("path").and_then(|v| v.as_str()).context("missing path")?;
            let abs = resolve_read(&root, &ctx.current_read_only_folders(), p, skip_jail)?;
            let rel = rel_of(&root, &ctx.current_read_only_folders(), &abs);
            assert_read_allowed(&rules, &rel, &abs, p)?;
            let hook_note = run_pre_tool_hook(
                &rules.pre_tool_hook,
                "Read",
                json!({ "file_path": path_for_hook(&abs) }),
                &root,
                session_id,
            )
            .await?;
            let content = fs::read_to_string(&abs)
                .with_context(|| format!("Failed to read {p}"))?;
            let lines: Vec<&str> = content.lines().collect();
            let total = lines.len();
            let offset = args
                .get("offset")
                .and_then(|v| v.as_u64())
                .unwrap_or(1)
                .max(1) as usize;
            let limit = args
                .get("limit")
                .and_then(|v| v.as_u64())
                .map(|n| n as usize)
                .unwrap_or(total);
            let start = (offset - 1).min(total);
            let end = (start + limit).min(total);
            let warn = read_rule_warning(&rules, &rel, &abs);
            let mut out = format!("File: {rel} ({total} lines");
            if start > 0 || end < total {
                out.push_str(&format!(", lines {}-{}", start + 1, end));
            }
            out.push_str(&format!("){warn}\n\n"));
            for (idx, line) in lines[start..end].iter().enumerate() {
                out.push_str(&format!("{:>4} | {line}\n", start + idx + 1));
            }
            Ok(with_hook_note(out, hook_note))
        }

        "read_files" => {
            let paths = args
                .get("paths")
                .and_then(|v| v.as_array())
                .context("paths must be an array")?;
            let mut out = String::new();
            for p_val in paths {
                let p = p_val.as_str().unwrap_or("");
                out.push_str(&format!("===== {p} =====\n"));
                match resolve_read(&root, &ctx.current_read_only_folders(), p, skip_jail) {
                    Ok(abs) => {
                        let rel = rel_of(&root, &ctx.current_read_only_folders(), &abs);
                        if let Err(e) = assert_read_allowed(&rules, &rel, &abs, p) {
                            out.push_str(&format!("ERROR: {e}\n\n"));
                            continue;
                        }
                        match run_pre_tool_hook(
                            &rules.pre_tool_hook,
                            "Read",
                            json!({ "file_path": path_for_hook(&abs) }),
                            &root,
                            session_id,
                        )
                        .await
                        {
                            Err(e) => {
                                out.push_str(&format!("ERROR: {e}\n\n"));
                                continue;
                            }
                            Ok(hook_note) => {
                                let warn = read_rule_warning(&rules, &rel, &abs);
                                if !warn.is_empty() {
                                    out.push_str(warn.trim_start());
                                    out.push('\n');
                                }
                                match fs::read_to_string(&abs) {
                                    Ok(txt) => {
                                        out.push_str(&with_hook_note(txt, hook_note));
                                        out.push_str("\n\n");
                                    }
                                    Err(e) => out.push_str(&format!("ERROR: {e}\n\n")),
                                }
                            }
                        }
                    }
                    Err(e) => out.push_str(&format!("ERROR: {e}\n\n")),
                }
            }
            Ok(out.trim_end().to_string())
        }

        "write_file" => {
            let p = args.get("path").and_then(|v| v.as_str()).context("missing path")?;
            let content = args
                .get("content")
                .and_then(|v| v.as_str())
                .context("missing content")?;
            let abs = resolve_in_project(&root, p, skip_jail)?;
            assert_not_git_internal(&root, &abs, disable_shell)?;
            let rel = rel_of(&root, &ctx.current_read_only_folders(), &abs);
            assert_write_allowed_with_overrides(ctx, &rules, &rel, &abs, p)?;
            let hook_note = run_pre_tool_hook(
                &rules.pre_tool_hook,
                "Write",
                json!({ "file_path": path_for_hook(&abs) }),
                &root,
                session_id,
            )
            .await?;
            let id = {
                let _guard = ctx.write_lock.lock().unwrap();
                with_write_history(ctx, "write_file", &[abs.clone()], &format!("write {p}"), session_id, || {
                    if let Some(parent) = abs.parent() {
                        fs::create_dir_all(parent)?;
                    }
                    fs::write(&abs, content)?;
                    Ok(())
                })?
            };
            let out = with_hook_note(
                format!("Wrote {p} ({} bytes) [change #{id}; undo_change to revert]", content.len()),
                hook_note,
            );
            let post_note = run_post_tool_hook(
                &rules.post_tool_hook,
                "Write",
                json!({ "file_path": path_for_hook(&abs) }),
                &out,
                &root,
                session_id,
                deadline,
            )
            .await;
            Ok(with_post_hook_note(out, post_note))
        }

        "write_files" => {
            let files = args
                .get("files")
                .and_then(|v| v.as_array())
                .context("files must be an array")?;
            if files.is_empty() {
                bail!("files array is empty");
            }
            let mut targets = Vec::new();
            let mut pairs = Vec::new();
            for item in files {
                let p = item.get("path").and_then(|v| v.as_str()).context("missing path")?;
                let content = item
                    .get("content")
                    .and_then(|v| v.as_str())
                    .context("missing content")?;
                let abs = resolve_in_project(&root, p, skip_jail)?;
                assert_not_git_internal(&root, &abs, disable_shell)?;
                let rel = rel_of(&root, &ctx.current_read_only_folders(), &abs);
                assert_write_allowed_with_overrides(ctx, &rules, &rel, &abs, p)?;
                targets.push(abs.clone());
                pairs.push((p.to_string(), abs, content.to_string()));
            }
            let mut notes = Vec::new();
            for (_, abs, _) in &pairs {
                let n = run_pre_tool_hook(
                    &rules.pre_tool_hook,
                    "Write",
                    json!({ "file_path": path_for_hook(abs) }),
                    &root,
                    session_id,
                )
                .await?;
                if !n.is_empty() {
                    notes.push(n);
                }
            }
            let summary = format!("write {} files", pairs.len());
            let id = {
                let _guard = ctx.write_lock.lock().unwrap();
                with_write_history(ctx, "write_files", &targets, &summary, session_id, || {
                    for (_, abs, content) in &pairs {
                        if let Some(parent) = abs.parent() {
                            fs::create_dir_all(parent)?;
                        }
                        fs::write(abs, content)?;
                    }
                    Ok(())
                })?
            };
            let names: Vec<String> = pairs.iter().map(|(p, _, _)| format!("Wrote {p}")).collect();
            let out = with_hook_note(
                format!("{} [change #{id}; undo_change to revert]", names.join("\n")),
                notes.join("\n"),
            );
            let file_list: Vec<String> = pairs.iter().map(|(_, abs, _)| path_for_hook(abs)).collect();
            let post_note = run_post_tool_hook(
                &rules.post_tool_hook,
                "Write",
                json!({ "files": file_list }),
                &out,
                &root,
                session_id,
                deadline,
            )
            .await;
            Ok(with_post_hook_note(out, post_note))
        }

        "edit_file" => {
            let p = args.get("path").and_then(|v| v.as_str()).context("missing path")?;
            let abs = resolve_in_project(&root, p, skip_jail)?;
            assert_not_git_internal(&root, &abs, disable_shell)?;
            let rel = rel_of(&root, &ctx.current_read_only_folders(), &abs);
            assert_write_allowed_with_overrides(ctx, &rules, &rel, &abs, p)?;
            let hook_note = run_pre_tool_hook(
                &rules.pre_tool_hook,
                "Edit",
                json!({ "file_path": path_for_hook(&abs) }),
                &root,
                session_id,
            )
            .await?;
            let (id, edit_count) = {
                let _guard = ctx.write_lock.lock().unwrap();
                let original = fs::read_to_string(&abs)
                    .with_context(|| format!("Cannot read {p}"))?;

                let edits: Vec<(String, String, bool)> = if let Some(arr) = args.get("edits").and_then(|v| v.as_array()) {
                    arr.iter()
                        .map(|e| {
                            Ok((
                                e.get("old_text").and_then(|v| v.as_str()).context("missing old_text")?.to_string(),
                                e.get("new_text").and_then(|v| v.as_str()).context("missing new_text")?.to_string(),
                                e.get("replace_all").and_then(|v| v.as_bool()).unwrap_or(false),
                            ))
                        })
                        .collect::<Result<Vec<_>>>()?
                } else {
                    vec![(
                        args.get("old_text").and_then(|v| v.as_str()).context("missing old_text")?.to_string(),
                        args.get("new_text").and_then(|v| v.as_str()).context("missing new_text")?.to_string(),
                        args.get("replace_all").and_then(|v| v.as_bool()).unwrap_or(false),
                    )]
                };

                let mut updated = original;
                for (idx, (old_t, new_t, replace_all)) in edits.iter().enumerate() {
                    if old_t.is_empty() {
                        bail!("Edit #{}: old_text must not be empty", idx + 1);
                    }
                    let (old_t, new_t) = with_file_line_endings(&updated, old_t, new_t);
                    let count = updated.matches(old_t.as_str()).count();
                    if count == 0 {
                        bail!("old_text not found (edit {}) in {p}{}", idx + 1, closest_line_hint(&updated, &old_t));
                    }
                    if count > 1 && !replace_all {
                        bail!("Edit #{}: old_text found {count} times in {p}; pass replace_all: true or provide more context", idx + 1);
                    }
                    updated = if *replace_all {
                        updated.replace(old_t.as_str(), new_t.as_str())
                    } else {
                        updated.replacen(old_t.as_str(), new_t.as_str(), 1)
                    };
                }

                let id = with_write_history(ctx, "edit_file", &[abs.clone()], &format!("edit {p}"), session_id, || {
                    fs::write(&abs, &updated)?;
                    Ok(())
                })?;
                (id, edits.len())
            };
            let out = with_hook_note(
                format!("Edited {p} ({edit_count} replacement(s)) [change #{id}; undo_change to revert]"),
                hook_note,
            );
            let post_note = run_post_tool_hook(
                &rules.post_tool_hook,
                "Edit",
                json!({ "file_path": path_for_hook(&abs) }),
                &out,
                &root,
                session_id,
                deadline,
            )
            .await;
            Ok(with_post_hook_note(out, post_note))
        }

        "apply_patch" => {
            let patch_raw = args
                .get("patch")
                .and_then(|v| v.as_str())
                .context("missing patch")?;
            let file_patches = parse_unified_diff(patch_raw)?;

            #[derive(Debug)]
            struct ValidatedPatch<'a> {
                fp: &'a crate::harness::FilePatch,
                is_delete: bool,
                is_create: bool,
                shown: String,
                abs: PathBuf,
            }

            #[derive(Debug)]
            enum PlannedOp {
                Write { shown: String, abs: PathBuf, content: String },
                Delete { shown: String, abs: PathBuf },
            }

            let mut target_paths = Vec::new();
            let mut hook_notes = Vec::new();
            let mut validated = Vec::new();

            // Phase 1 (async): validate paths/rules and run preToolHooks before acquiring write_lock
            for fp in &file_patches {
                let is_delete = fp.new_path == "/dev/null";
                let is_create = fp.old_path == "/dev/null";
                let target_rel = if is_delete { &fp.old_path } else { &fp.new_path };
                if target_rel.is_empty() || target_rel == "/dev/null" {
                    bail!("Invalid patch file path");
                }
                let abs = resolve_in_project(&root, target_rel, skip_jail)?;
                assert_not_git_internal(&root, &abs, disable_shell)?;
                let rel = rel_of(&root, &ctx.current_read_only_folders(), &abs);
                assert_write_allowed_with_overrides(ctx, &rules, &rel, &abs, target_rel)?;
                let h = run_pre_tool_hook(
                    &rules.pre_tool_hook,
                    if is_create || is_delete { "Write" } else { "Edit" },
                    json!({ "file_path": path_for_hook(&abs) }),
                    &root,
                    session_id,
                )
                .await?;
                if !h.is_empty() {
                    hook_notes.push(h);
                }
                target_paths.push(abs.clone());
                validated.push(ValidatedPatch {
                    fp,
                    is_delete,
                    is_create,
                    shown: target_rel.clone(),
                    abs,
                });
            }

            // Phase 2 (atomic under write_lock): read files, apply hunks in memory, and write atomically
            let (id, planned) = {
                let _guard = ctx.write_lock.lock().unwrap();
                let mut planned = Vec::with_capacity(validated.len());
                for vp in &validated {
                    if vp.is_delete {
                        if !vp.abs.exists() && vp.abs.symlink_metadata().is_err() {
                            bail!("Patch cannot delete missing file: {}", vp.shown);
                        }
                        if vp.abs == root {
                            bail!("Cannot delete the project folder itself");
                        }
                        planned.push(PlannedOp::Delete {
                            shown: vp.shown.clone(),
                            abs: vp.abs.clone(),
                        });
                    } else {
                        let original = if vp.is_create {
                            if vp.abs.exists() {
                                bail!("Patch cannot create file that already exists: {}", vp.shown);
                            }
                            String::new()
                        } else {
                            fs::read_to_string(&vp.abs)
                                .with_context(|| format!("Cannot read {} for patch", vp.shown))?
                        };
                        let updated = apply_hunks_to_text(&original, &vp.fp.hunks, &vp.shown)?;
                        planned.push(PlannedOp::Write {
                            shown: vp.shown.clone(),
                            abs: vp.abs.clone(),
                            content: updated,
                        });
                    }
                }
                let summary = format!("apply_patch ({} file(s))", planned.len());
                let id = with_write_history(ctx, "apply_patch", &target_paths, &summary, session_id, || {
                    for op in &planned {
                        match op {
                            PlannedOp::Write { abs, content, .. } => {
                                if let Some(parent) = abs.parent() {
                                    fs::create_dir_all(parent)?;
                                }
                                fs::write(abs, content)?;
                            }
                            PlannedOp::Delete { abs, .. } => {
                                if abs.symlink_metadata().is_ok_and(|m| m.file_type().is_symlink()) {
                                    fs::remove_file(abs).or_else(|_| fs::remove_dir(abs))?;
                                } else if abs.is_dir() {
                                    fs::remove_dir_all(abs)?;
                                } else {
                                    fs::remove_file(abs)?;
                                }
                            }
                        }
                    }
                    Ok(())
                })?;
                (id, planned)
            };

            let lines: Vec<String> = planned
                .iter()
                .map(|op| match op {
                    PlannedOp::Write { shown, .. } => format!("Patched {shown}"),
                    PlannedOp::Delete { shown, .. } => format!("Deleted {shown}"),
                })
                .collect();
            let out = with_hook_note(
                format!("{} [change #{id}; undo_change to revert]", lines.join("\n")),
                hook_notes.join("\n"),
            );
            let files_for_hook: Vec<String> = target_paths.iter().map(|p| path_for_hook(p)).collect();
            let post_note = run_post_tool_hook(
                &rules.post_tool_hook,
                "Edit",
                json!({ "files": files_for_hook }),
                &out,
                &root,
                session_id,
                deadline,
            )
            .await;
            Ok(with_post_hook_note(out, post_note))
        }

        "move_path" => {
            let from = args.get("from").and_then(|v| v.as_str()).context("missing from")?;
            let to = args.get("to").and_then(|v| v.as_str()).context("missing to")?;
            let abs_from = resolve_in_project(&root, from, skip_jail)?;
            let abs_to = resolve_in_project(&root, to, skip_jail)?;
            assert_not_git_internal(&root, &abs_from, disable_shell)?;
            assert_not_git_internal(&root, &abs_to, disable_shell)?;
            let rel_from = rel_of(&root, &ctx.current_read_only_folders(), &abs_from);
            let rel_to = rel_of(&root, &ctx.current_read_only_folders(), &abs_to);
            assert_write_allowed_with_overrides(ctx, &rules, &rel_from, &abs_from, from)?;
            assert_write_allowed_with_overrides(ctx, &rules, &rel_to, &abs_to, to)?;
            let n1 = run_pre_tool_hook(&rules.pre_tool_hook, "Write", json!({ "file_path": path_for_hook(&abs_from) }), &root, session_id).await?;
            let n2 = run_pre_tool_hook(&rules.pre_tool_hook, "Write", json!({ "file_path": path_for_hook(&abs_to) }), &root, session_id).await?;
            let _guard = ctx.write_lock.lock().unwrap();
            if !abs_from.exists() {
                bail!("Source does not exist: {from}");
            }
            if abs_to.exists() {
                bail!("Destination already exists: {to}");
            }
            let id = with_write_history(
                ctx,
                "move_path",
                &[abs_from.clone(), abs_to.clone()],
                &format!("move {from} -> {to}"),
                session_id,
                || {
                    if let Some(parent) = abs_to.parent() {
                        fs::create_dir_all(parent)?;
                    }
                    fs::rename(&abs_from, &abs_to)?;
                    Ok(())
                },
            )?;
            let notes: Vec<String> = [n1, n2].into_iter().filter(|s| !s.is_empty()).collect();
            Ok(with_hook_note(format!("Moved {from} -> {to} [change #{id}; undo_change to revert]"), notes.join("\n")))
        }

        "delete_path" => {
            let p = args.get("path").and_then(|v| v.as_str()).context("missing path")?;
            let abs = resolve_in_project(&root, p, skip_jail)?;
            assert_not_git_internal(&root, &abs, disable_shell)?;
            let rel = rel_of(&root, &ctx.current_read_only_folders(), &abs);
            assert_write_allowed_with_overrides(ctx, &rules, &rel, &abs, p)?;
            let hook_note = run_pre_tool_hook(&rules.pre_tool_hook, "Write", json!({ "file_path": path_for_hook(&abs) }), &root, session_id).await?;
            let _guard = ctx.write_lock.lock().unwrap();
            let sym_meta = abs.symlink_metadata();
            if !abs.exists() && sym_meta.is_err() {
                bail!("Path does not exist: {p}");
            }
            if abs == root {
                bail!("Cannot delete the project folder itself");
            }
            let is_symlink = sym_meta.is_ok_and(|m| m.file_type().is_symlink());
            let id = with_write_history(ctx, "delete_path", std::slice::from_ref(&abs), &format!("delete {p}"), session_id, || {
                if is_symlink {
                    fs::remove_file(&abs).or_else(|_| fs::remove_dir(&abs))?;
                } else if abs.is_dir() {
                    fs::remove_dir_all(&abs)?;
                } else {
                    fs::remove_file(&abs)?;
                }
                Ok(())
            })?;
            Ok(with_hook_note(format!("Deleted {p} [change #{id}; undo_change to revert]"), hook_note))
        }

        "list_changes" => {
            let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(20) as usize;
            let list = load_changes(&root)?;
            if list.is_empty() {
                return Ok("No recorded changes yet.".to_string());
            }
            let lines: Vec<String> = list
                .iter()
                .rev()
                .take(limit)
                .map(|c| {
                    let tag = if c.undone { " [undone]" } else { "" };
                    format!("#{} {} — {} ({}){tag}", c.id, c.ts, c.summary, c.tool)
                })
                .collect();
            Ok(lines.join("\n"))
        }

        "undo_change" => {
            let id = args.get("id").and_then(|v| v.as_u64());
            undo_change_with_scene(ctx, id, session_id)
        }

        "get_recent_calls" => {
            let limit = args
                .get("limit")
                .and_then(|v| v.as_u64())
                .unwrap_or(20)
                .clamp(1, 100) as usize;
            let session_only = args
                .get("session_only")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let hub = ctx.hub.lock().unwrap();
            let rows: Vec<String> = hub
                .recent_calls
                .iter()
                .filter(|c| !session_only || session_id.is_empty() || c.session_id == session_id)
                .take(limit)
                .map(|c| {
                    let st = if c.ok { "OK" } else { "ERR" };
                    let tgt = if c.cible.is_empty() {
                        String::new()
                    } else {
                        format!(" ({})", c.cible)
                    };
                    format!("#{} {} [{} {}ms] {}{}", c.id, c.ts, st, c.ms, c.tool, tgt)
                })
                .collect();
            if rows.is_empty() {
                Ok("No recorded calls yet.".to_string())
            } else {
                Ok(rows.join("\n"))
            }
        }

        "plan_manage" => {
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("get");
            let scope = args.get("scope").and_then(|v| v.as_str()).unwrap_or("default");
            let mut store = ctx.plans.lock().unwrap();
            match action {
                "get" => match store.get(scope) {
                    Some(p) => Ok(PlanStore::format_plan(&p)),
                    None => Ok("No active plan yet. Use plan_manage(action='set', goal='...', steps=[...]) to create one.".to_string()),
                },
                "set" => {
                    let goal = args
                        .get("goal")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let raw_steps = args
                        .get("steps")
                        .and_then(|v| v.as_array())
                        .context("steps array is required for action='set'")?;
                    let mut steps = Vec::with_capacity(raw_steps.len());
                    for (idx, s) in raw_steps.iter().enumerate() {
                        let id = s
                            .get("id")
                            .and_then(|v| v.as_str())
                            .map(|x| x.to_string())
                            .unwrap_or_else(|| format!("{}", idx + 1));
                        let title = s
                            .get("title")
                            .and_then(|v| v.as_str())
                            .context("each step requires a title")?
                            .to_string();
                        let status = s
                            .get("status")
                            .and_then(|v| v.as_str())
                            .unwrap_or("pending")
                            .to_string();
                        let note = s
                            .get("note")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        steps.push(PlanStep { id, title, status, note });
                    }
                    let plan = store.set(scope, goal, steps)?;
                    Ok(PlanStore::format_plan(&plan))
                }
                "update" => {
                    let step_id = args
                        .get("step_id")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .context("step_id is required for action='update'")?;
                    let status = args.get("status").and_then(|v| v.as_str());
                    let note = args.get("note").and_then(|v| v.as_str());
                    let title = args.get("title").and_then(|v| v.as_str());
                    let plan = store.update_step(scope, step_id, status, note, title)?;
                    Ok(PlanStore::format_plan(&plan))
                }
                "clear" => {
                    store.clear(scope);
                    Ok("Plan cleared.".to_string())
                }
                other => bail!("Invalid plan_manage action '{other}' (expected: get, set, update, clear)"),
            }
        }

        "list_directory" => {
            let raw = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
            if raw == "@" {
                let mut names: Vec<String> = ctx
                    .current_read_only_folders()
                    .keys()
                    .map(|k| format!("[RO]   @{k}/"))
                    .collect();
                names.sort();
                return Ok(if names.is_empty() {
                    "No read-only folders configured.".to_string()
                } else {
                    names.join("\n")
                });
            }
            let abs = resolve_read(&root, &ctx.current_read_only_folders(), raw, skip_jail)?;
            let rel_dir = rel_of(&root, &ctx.current_read_only_folders(), &abs);
            assert_read_allowed(&rules, &rel_dir, &abs, raw)?;
            let hook_note = run_pre_tool_hook(
                &rules.pre_tool_hook,
                "Grep",
                json!({ "path": path_for_hook(&abs) }),
                &root,
                session_id,
            )
            .await?;
            let mut entries = Vec::new();
            for ent in fs::read_dir(&abs)? {
                let ent = ent?;
                let fname = ent.file_name().to_string_lossy().into_owned();
                let ent_path = ent.path();
                let ent_rel = rel_of(&root, &ctx.current_read_only_folders(), &ent_path);
                if (!rules.allow_secret_files && is_secret_rel_path(&fname)) || is_path_blocked_by_rules(&rules, &ent_rel, &ent_path) {
                    continue;
                }
                match ent.metadata() {
                    Ok(meta) if meta.is_dir() => {
                        entries.push((fname.clone(), format!("[DIR]  {fname}/")));
                    }
                    Ok(meta) => {
                        entries.push((fname.clone(), format!("[FILE] {fname} ({} bytes)", meta.len())));
                    }
                    Err(_) => {
                        entries.push((fname.clone(), format!("[LINK] {fname} (broken)")));
                    }
                }
            }
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            let body: Vec<String> = entries.into_iter().map(|(_, s)| s).collect();
            Ok(with_hook_note(format!("Directory: {rel_dir}\n\n{}", body.join("\n")), hook_note))
        }

        "find_files" => {
            let pattern = args
                .get("pattern")
                .and_then(|v| v.as_str())
                .context("missing pattern")?;
            let sub = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
            let base = resolve_read(&root, &ctx.current_read_only_folders(), sub, skip_jail)?;
            let base_rel = rel_of(&root, &ctx.current_read_only_folders(), &base);
            assert_read_allowed(&rules, &base_rel, &base, sub)?;
            let hook_note = run_pre_tool_hook(
                &rules.pre_tool_hook,
                "Grep",
                json!({ "path": path_for_hook(&base), "pattern": pattern }),
                &root,
                session_id,
            )
            .await?;
            let glob = Glob::new(pattern)?.compile_matcher();
            let bare_match = !pattern.contains('/');
            let mut found = Vec::new();
            let walker = WalkBuilder::new(&base)
                .hidden(false)
                .git_ignore(true)
                .filter_entry(|e| {
                    let n = e.file_name().to_string_lossy();
                    !is_ignored_dir_name(&n)
                })
                .build();

            for entry in walker {
                if Instant::now() >= deadline || found.len() >= 1000 {
                    break;
                }
                let Ok(ent) = entry else { continue };
                if !ent.file_type().is_some_and(|ft| ft.is_file()) {
                    continue;
                }
                let p = ent.path();
                let rel = p
                    .strip_prefix(&base)
                    .unwrap_or(p)
                    .to_string_lossy()
                    .replace('\\', "/");
                let full_rel = rel_of(&root, &ctx.current_read_only_folders(), p);
                if (!rules.allow_secret_files && is_secret_rel_path(&rel)) || is_path_blocked_by_rules(&rules, &full_rel, p) {
                    continue;
                }
                let fname = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
                if glob.is_match(&rel) || (bare_match && glob.is_match(fname)) {
                    found.push(rel);
                }
            }
            found.sort();
            Ok(with_hook_note(found.join("\n"), hook_note))
        }

        "search_files" => {
            let query = args.get("query").and_then(|v| v.as_str()).context("missing query")?;
            let sub = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
            let is_regex = args.get("regex").and_then(|v| v.as_bool()).unwrap_or(false);
            let ignore_case = args.get("ignore_case").and_then(|v| v.as_bool()).unwrap_or(false);
            let glob_opt = args
                .get("glob")
                .and_then(|v| v.as_str())
                .map(|g| Glob::new(g).map(|c| c.compile_matcher()))
                .transpose()?;
            let base = resolve_read(&root, &ctx.current_read_only_folders(), sub, skip_jail)?;
            let base_rel = rel_of(&root, &ctx.current_read_only_folders(), &base);
            assert_read_allowed(&rules, &base_rel, &base, sub)?;
            let hook_note = run_pre_tool_hook(
                &rules.pre_tool_hook,
                "Grep",
                json!({ "path": path_for_hook(&base), "pattern": query }),
                &root,
                session_id,
            )
            .await?;

            let re = if is_regex {
                RegexBuilder::new(query).case_insensitive(ignore_case).build()?
            } else {
                RegexBuilder::new(&regex::escape(query))
                    .case_insensitive(ignore_case)
                    .build()?
            };

            let mut hits = Vec::new();
            let walker = WalkBuilder::new(&base)
                .hidden(false)
                .git_ignore(true)
                .filter_entry(|e| {
                    let n = e.file_name().to_string_lossy();
                    !is_ignored_dir_name(&n)
                })
                .build();

            for entry in walker {
                if Instant::now() >= deadline || hits.len() >= 200 {
                    break;
                }
                let Ok(ent) = entry else { continue };
                if !ent.file_type().is_some_and(|ft| ft.is_file()) {
                    continue;
                }
                let p = ent.path();
                let rel = p
                    .strip_prefix(&base)
                    .unwrap_or(p)
                    .to_string_lossy()
                    .replace('\\', "/");
                let full_rel = rel_of(&root, &ctx.current_read_only_folders(), p);
                if (!rules.allow_secret_files && is_secret_rel_path(&rel)) || is_path_blocked_by_rules(&rules, &full_rel, p) {
                    continue;
                }
                if let Some(g) = &glob_opt {
                    let fname = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
                    if !g.is_match(&rel) && !g.is_match(fname) {
                        continue;
                    }
                }
                let Ok(meta) = p.metadata() else { continue };
                if meta.len() > 2 * 1024 * 1024 {
                    continue;
                }
                let Ok(bytes) = fs::read(p) else { continue };
                if bytes.contains(&0) {
                    continue;
                }
                let text = String::from_utf8_lossy(&bytes);
                for (idx, line) in text.lines().enumerate() {
                    if re.is_match(line) {
                        hits.push(format!("{rel}:{}: {}", idx + 1, line.trim()));
                        if hits.len() >= 200 {
                            break;
                        }
                    }
                }
            }
            let txt = if hits.is_empty() {
                "No matches.".to_string()
            } else {
                hits.join("\n")
            };
            Ok(with_hook_note(txt, hook_note))
        }

        "get_file_info" => {
            let p = args.get("path").and_then(|v| v.as_str()).context("missing path")?;
            let abs = resolve_read(&root, &ctx.current_read_only_folders(), p, skip_jail)?;
            let rel = rel_of(&root, &ctx.current_read_only_folders(), &abs);
            assert_read_allowed(&rules, &rel, &abs, p)?;
            let hook_note = run_pre_tool_hook(
                &rules.pre_tool_hook,
                "Read",
                json!({ "file_path": path_for_hook(&abs) }),
                &root,
                session_id,
            )
            .await?;
            let meta = fs::metadata(&abs)?;
            let kind = if meta.is_dir() { "directory" } else { "file" };
            let mtime = meta
                .modified()
                .ok()
                .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
                .unwrap_or_default();
            Ok(with_hook_note(
                format!(
                    "Path: {}\nType: {kind}\nSize: {} bytes\nModified: {mtime}",
                    rel,
                    meta.len()
                ),
                hook_note,
            ))
        }

        "execute_command" => {
            let cmd = args.get("command").and_then(|v| v.as_str()).context("missing command")?;
            assert_command_allowed(&rules, cmd)?;
            let hook_note = run_pre_tool_hook(
                &rules.pre_tool_hook,
                "Bash",
                json!({ "command": cmd }),
                &root,
                session_id,
            )
            .await?;
            let req_ms = args
                .get("timeout_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or_else(|| ctx.current_budget_ms());
            let remaining = deadline.saturating_duration_since(Instant::now());
            let budget = remaining.min(Duration::from_millis(req_ms));
            let (out, _) = run_command_with_budget(
                &ctx.jobs,
                cmd,
                &root,
                &base_root,
                ctx.sandbox.as_ref(),
                &effective_sandbox_dir,
                budget,
            )
            .await?;
            let out = with_hook_note(out, hook_note);
            let post_note = run_post_tool_hook(
                &rules.post_tool_hook,
                "Bash",
                json!({ "command": cmd }),
                &out,
                &root,
                session_id,
                deadline,
            )
            .await;
            Ok(with_post_hook_note(out, post_note))
        }

        "start_job" => {
            let cmd = args.get("command").and_then(|v| v.as_str()).context("missing command")?;
            assert_command_allowed(&rules, cmd)?;
            let hook_note = run_pre_tool_hook(
                &rules.pre_tool_hook,
                "Bash",
                json!({ "command": cmd }),
                &root,
                session_id,
            )
            .await?;
            let entry = spawn_background_job(
                &ctx.jobs,
                cmd,
                &root,
                &base_root,
                ctx.sandbox.as_ref(),
                &effective_sandbox_dir,
            )?;
            let g = entry.lock().unwrap();
            Ok(with_hook_note(
                format!("Started {} (pid {:?}): {}", g.id, g.pid, g.command),
                hook_note,
            ))
        }

        "job_status" => {
            let id = args.get("id").and_then(|v| v.as_str()).context("missing id")?;
            format_job_status(&ctx.jobs, id)
        }

        "interact_job" => {
            let id = args.get("id").and_then(|v| v.as_str()).context("missing id")?;
            let input = args.get("input").and_then(|v| v.as_str());
            let close_stdin = args
                .get("close_stdin")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let req_wait = args
                .get("wait_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(600)
                .clamp(50, 10_000);
            let remaining = deadline.saturating_duration_since(Instant::now());
            let wait_for = remaining.min(Duration::from_millis(req_wait));
            interact_with_job(&ctx.jobs, id, input, close_stdin, wait_for).await
        }

        "stop_job" => {
            let id = args.get("id").and_then(|v| v.as_str()).context("missing id")?;
            if ctx.jobs.lock().unwrap().stop_job(id) {
                Ok(format!("Stopped {id}"))
            } else {
                bail!("Unknown job: {id}")
            }
        }

        "list_jobs" => {
            let snaps = ctx.jobs.lock().unwrap().list_snapshots();
            if snaps.is_empty() {
                return Ok("No background jobs.".to_string());
            }
            let lines: Vec<String> = snaps
                .iter()
                .map(|j| format!("{} [{}] — {}", j.id, j.status, j.command))
                .collect();
            Ok(lines.join("\n"))
        }

        "git_status" => {
            let repo = resolve_git_repo(&root, args.get("repo").and_then(|v| v.as_str()), skip_jail)?;
            run_git(&repo, &["status", "--short", "--branch"])
        }

        "git_diff" => {
            let repo = resolve_git_repo(&root, args.get("repo").and_then(|v| v.as_str()), skip_jail)?;
            let mut gargs = vec!["diff", "--no-ext-diff", "--no-textconv"];
            let target_rel;
            if let Some(p) = args.get("path").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                let abs = resolve_read(&root, &ctx.current_read_only_folders(), p, skip_jail)?;
                let canon_repo = crate::security::realpath_or_ancestor(&repo);
                target_rel = abs
                    .strip_prefix(&canon_repo)
                    .or_else(|_| abs.strip_prefix(&repo))
                    .unwrap_or(&abs)
                    .to_string_lossy()
                    .replace('\\', "/");
                gargs.push("--");
                gargs.push(&target_rel);
            }
            run_git(&repo, &gargs)
        }

        "git_commit" => {
            let message = args.get("message").and_then(|v| v.as_str()).context("missing message")?;
            if message.trim().is_empty() {
                bail!("message is required");
            }
            let repo = resolve_git_repo(&root, args.get("repo").and_then(|v| v.as_str()), skip_jail)?;
            let repo_rel_shown = rel_of(&root, &ctx.current_read_only_folders(), &repo);
            let is_managed_wt = ctx.worktrees.lock().unwrap().is_managed_worktree(&base_root, &repo);
            if !rules.allow_unsafe_host_git {
                if is_managed_wt {
                    assert_host_git_safe_managed_worktree(&base_root, &repo, &repo_rel_shown)?;
                    assert_git_safe_for_no_hooks(&base_root, &["pre-commit", "prepare-commit-msg", "commit-msg"])?;
                } else {
                    assert_host_git_safe(&repo, &repo_rel_shown)?;
                    assert_git_safe_for_no_hooks(&repo, &["pre-commit", "prepare-commit-msg", "commit-msg"])?;
                }
            }
            let hook_note = run_pre_tool_hook(
                &rules.pre_tool_hook,
                "Bash",
                json!({ "command": format!("git -C \"{}\" commit -m {}", path_for_hook(&repo), serde_json::to_string(message)?) }),
                &root,
                session_id,
            )
            .await?;
            let _git_guard = ctx.git_lock.lock().unwrap();
            if let Some(paths) = args.get("paths").and_then(|v| v.as_array()) {
                let canon_repo = crate::security::realpath_or_ancestor(&repo);
                for p in paths.iter().filter_map(|v| v.as_str()) {
                    let abs = resolve_in_project(&root, p, skip_jail)?;
                    let rel = abs
                        .strip_prefix(&canon_repo)
                        .or_else(|_| abs.strip_prefix(&repo))
                        .unwrap_or(&abs)
                        .to_string_lossy()
                        .replace('\\', "/");
                    run_git(&repo, &["add", "--", &rel])?;
                }
            } else {
                run_git(&repo, &["add", "--", "."])?;
            }
            let res = run_git_opts(&repo, &["commit", "-m", message], rules.allow_unsafe_host_git)?;
            Ok(with_hook_note(res, hook_note))
        }

        "git_push" => {
            let repo = resolve_git_repo(&root, args.get("repo").and_then(|v| v.as_str()), skip_jail)?;
            let repo_rel_shown = rel_of(&root, &ctx.current_read_only_folders(), &repo);
            let is_managed_wt = ctx.worktrees.lock().unwrap().is_managed_worktree(&base_root, &repo);
            if !rules.allow_unsafe_host_git {
                if is_managed_wt {
                    assert_host_git_safe_managed_worktree(&base_root, &repo, &repo_rel_shown)?;
                    assert_git_safe_for_no_hooks(&base_root, &["pre-push"])?;
                } else {
                    assert_host_git_safe(&repo, &repo_rel_shown)?;
                    assert_git_safe_for_no_hooks(&repo, &["pre-push"])?;
                }
            }
            let hook_note = run_pre_tool_hook(
                &rules.pre_tool_hook,
                "Bash",
                json!({ "command": format!("git -C \"{}\" push", path_for_hook(&repo)) }),
                &root,
                session_id,
            )
            .await?;
            let _git_guard = ctx.git_lock.lock().unwrap();
            let res = run_git_opts(&repo, &["push"], rules.allow_unsafe_host_git)?;
            Ok(with_hook_note(res, hook_note))
        }

        "fetch_url" => {
            let allow_private = *ctx.allow_private_network.read().unwrap();
            if ctx.sandbox.is_some() && !allow_private {
                bail!("fetch_url is off in sandbox mode unless allowPrivateNetwork is enabled: download from inside the sandbox with execute_command (curl, wget)");
            }
            let raw_url = args.get("url").and_then(|v| v.as_str()).context("missing url")?;
            fetch_public_url(raw_url, args, allow_private).await
        }

        "get_current_project" => {
            let repos = find_git_repos(&root);
            let repo_str = if repos.is_empty() {
                "none".to_string()
            } else {
                repos.join(", ")
            };
            let wt_note = ctx
                .worktrees
                .lock()
                .unwrap()
                .get(session_id)
                .map(|wt| {
                    format!(
                        "\nSession worktree: {} (isolated from {})",
                        wt.branch,
                        display_path(&base_root)
                    )
                })
                .unwrap_or_default();
            Ok(format!(
                "{}\nGit repositories: {repo_str}{wt_note}",
                display_path(&root)
            ))
        }

        "list_skills" => {
            let q = args
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let skills = crate::skills::discover_skills(&root, &ctx.current_read_only_folders());
            let filtered: Vec<&crate::skills::SkillInfo> = if q.is_empty() {
                skills.iter().collect()
            } else {
                skills
                    .iter()
                    .filter(|s| {
                        s.name.to_ascii_lowercase().contains(&q)
                            || s.description.to_ascii_lowercase().contains(&q)
                            || s.aliases.iter().any(|a| a.to_ascii_lowercase().contains(&q))
                    })
                    .collect()
            };
            if filtered.is_empty() {
                return Ok("No matching skills found.".to_string());
            }
            let lines: Vec<String> = filtered
                .iter()
                .map(|s| {
                    if s.description.is_empty() {
                        format!("/{} [{}]", s.name, s.source)
                    } else {
                        format!("/{} [{}] - {}", s.name, s.source, s.description)
                    }
                })
                .collect();
            Ok(lines.join("\n"))
        }

        "use_skill" => {
            let raw_name = args
                .get("name")
                .and_then(|v| v.as_str())
                .context("missing name")?;
            let extra_args = args.get("args").and_then(|v| v.as_str()).unwrap_or("");
            let skills = crate::skills::discover_skills(&root, &ctx.current_read_only_folders());
            let skill = crate::skills::resolve_skill(&skills, raw_name)?;
            let mut text = crate::skills::load_skill_text(skill, extra_args)?;
            let hook_note = run_pre_tool_hook(
                &rules.pre_tool_hook,
                "Skill",
                json!({ "skill": skill.name, "path": path_for_hook(&skill.file) }),
                &root,
                session_id,
            )
            .await?;
            if !hook_note.is_empty() {
                text = with_hook_note(text, hook_note);
            }
            Ok(text)
        }

        "set_project" => {
            if !skip_jail {
                bail!("set_project is disabled while the folder jail is on; switch projects in the rebound-mcp dashboard");
            }
            if ctx.sandbox.is_some() {
                bail!("Sandbox mode: the project folder is fixed");
            }
            let p = args.get("path").and_then(|v| v.as_str()).context("missing path")?;
            let target = PathBuf::from(p);
            if !target.is_dir() {
                bail!("Folder not found: {p}");
            }
            let canon = fs::canonicalize(&target).unwrap_or(target);
            *ctx.project_root.write().unwrap() = canon.clone();
            ctx.scene.lock().unwrap().switch_project(&canon);
            crate::config::add_recent_project(&display_path(&canon));
            Ok(format!("Project switched to {}", display_path(&canon)))
        }

        "list_tasks" => {
            let mut list: Vec<Value> = rules
                .tasks
                .iter()
                .map(|t| {
                    json!({
                        "name": t.name,
                        "description": t.description,
                        "program": t.program,
                        "args": t.args,
                        "params": t.params,
                        "timeoutSecs": t.timeout_secs,
                        "policy": t.policy,
                        "source": "config",
                    })
                })
                .collect();
            let store = ctx.access.lock().unwrap();
            for t in store.approved_tasks.values() {
                if !rules.tasks.iter().any(|r| r.name == t.name) {
                    list.push(json!({
                        "name": t.name,
                        "description": t.description,
                        "program": t.program,
                        "args": t.args,
                        "params": t.params,
                        "timeoutSecs": t.timeout_secs,
                        "policy": "auto",
                        "source": "session",
                    }));
                }
            }
            if list.is_empty() {
                Ok("No declared host tasks yet. Use request_access(kind=\"task\", target=\"...\", program=\"...\", args=[...], reason=\"...\") to ask the user to approve one in the rebound-mcp UI.".to_string())
            } else {
                Ok(serde_json::to_string_pretty(&list).unwrap_or_default())
            }
        }
        "run_task" => {
            let task_name = args
                .get("name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow::anyhow!("Missing required 'name' parameter"))?;
            let approved_opt = ctx.access.lock().unwrap().approved_tasks.get(task_name).cloned();
            let config_opt = rules.tasks.iter().find(|t| t.name == task_name).cloned();
            let (task, is_approved) = match (approved_opt, config_opt) {
                (Some(t), _) => (t, true),
                (None, Some(t)) => {
                    let auto = t.policy.eq_ignore_ascii_case("auto");
                    (t, auto)
                }
                (None, None) => {
                    bail!("Unknown task '{task_name}'. Call list_tasks or request_access(kind=\"task\", ...) to ask the user in the UI.");
                }
            };
            let raw_params = args.get("params").and_then(|v| v.as_object());
            let resolved_args = resolve_task_args(
                &task,
                raw_params,
                &root,
                &rules,
                skip_jail,
                disable_shell,
            )?;
            if !is_approved {
                let req = ctx.access.lock().unwrap().add_request(
                    "task",
                    &task.name,
                    &format!("Run declared task '{}'", task.name),
                    &task.program,
                    task.args.clone(),
                );
                return Ok(json!({
                    "status": "pending",
                    "requestId": req.id,
                    "message": "Task requires user approval in the rebound-mcp UI. Call check_access_request(id) after approval, then run_task again."
                }).to_string());
            }
            let hook_note = run_pre_tool_hook(
                &rules.pre_tool_hook,
                "Task",
                json!({ "name": task.name, "program": task.program, "args": resolved_args }),
                &root,
                session_id,
            )
            .await?;
            let work_dir = if task.cwd.trim().is_empty() {
                root.clone()
            } else {
                let p = PathBuf::from(task.cwd.trim());
                if p.is_absolute() { p } else { root.join(p) }
            };
            let remaining = deadline.saturating_duration_since(Instant::now());
            let task_cap = task
                .timeout_secs
                .map(|s| Duration::from_secs(s.clamp(1, 120)))
                .unwrap_or(remaining);
            let budget = remaining.min(task_cap);
            let label = format!("task:{}", task.name);
            let (out, _) = run_program_with_budget(
                &ctx.jobs,
                &label,
                &task.program,
                &resolved_args,
                &work_dir,
                budget,
            )
            .await
            .with_context(|| format!("Failed to start task '{}' ({})", task.name, task.program))?;
            let out = with_hook_note(format!("Task '{}':\n{out}", task.name), hook_note);
            let post_note = run_post_tool_hook(
                &rules.post_tool_hook,
                "Task",
                json!({ "name": task.name, "program": task.program, "args": resolved_args }),
                &out,
                &root,
                session_id,
                deadline,
            )
            .await;
            Ok(with_post_hook_note(out, post_note))
        }
        "ext_search" => {
            let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
            let server = args.get("server").and_then(|v| v.as_str());
            let include_schema = args
                .get("include_schema")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let refresh = args
                .get("refresh")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let (approved_tools, approved_servers) = {
                let g = ctx.access.lock().unwrap();
                (g.approved_ext_tools.clone(), g.approved_ext_servers.clone())
            };
            let discovered = crate::mcp_hub::discover_machine_mcp_servers(
                Some(&base_root),
                &rules.mcp_config_files,
                rules.auto_discover_mcp,
            );
            if let Some(sf) = server.map(str::trim).filter(|s| !s.is_empty()) {
                let configured = current_mcp_servers_for_project(&base_root);
                if !configured.contains_key(sf) && !approved_servers.contains_key(sf) {
                    if let Some(d) = discovered.iter().find(|d| d.name.eq_ignore_ascii_case(sf)) {
                        let cmd_preview = if !d.config.url.is_empty() {
                            d.config.url.clone()
                        } else {
                            d.config.command.clone()
                        };
                        let req = {
                            let mut g = ctx.access.lock().unwrap();
                            g.pending_ext_servers.insert(d.name.clone(), d.config.clone());
                            g.add_request(
                                "ext_server",
                                &d.name,
                                &format!("Connect to discovered MCP server '{}' ({})", d.name, d.harness),
                                &cmd_preview,
                                d.config.args.clone(),
                            )
                        };
                        return Ok(json!({
                            "status": "pending",
                            "requestId": req.id,
                            "server": d.name,
                            "harness": d.harness,
                            "message": format!(
                                "External MCP server '{}' (from {}) requires user approval in the rebound-mcp UI. Call check_access_request(id) after approval, then call ext_search(server=\"{}\") again.",
                                d.name, d.harness, d.name
                            )
                        })
                        .to_string());
                    }
                }
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            ctx.mcp_hub
                .search_tools(
                    &base_root,
                    server,
                    query,
                    include_schema,
                    refresh,
                    &approved_tools,
                    &approved_servers,
                    &discovered,
                    remaining,
                )
                .await
        }
        "ext_call" => {
            let server_name = args
                .get("server")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow::anyhow!("Missing required 'server' parameter"))?;
            let tool_name = args
                .get("tool")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow::anyhow!("Missing required 'tool' parameter"))?;
            let call_args = args
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));

            let servers = current_mcp_servers_for_project(&base_root);
            let cfg_opt = servers.get(server_name).cloned().or_else(|| {
                ctx.access
                    .lock()
                    .unwrap()
                    .approved_ext_servers
                    .get(server_name)
                    .cloned()
            });
            let Some(cfg) = cfg_opt else {
                let discovered = crate::mcp_hub::discover_machine_mcp_servers(
                    Some(&base_root),
                    &rules.mcp_config_files,
                    rules.auto_discover_mcp,
                );
                if let Some(d) = discovered.iter().find(|d| d.name.eq_ignore_ascii_case(server_name)) {
                    let cmd_preview = if !d.config.url.is_empty() {
                        d.config.url.clone()
                    } else {
                        d.config.command.clone()
                    };
                    let req = {
                        let mut g = ctx.access.lock().unwrap();
                        g.pending_ext_servers.insert(d.name.clone(), d.config.clone());
                        g.add_request(
                            "ext_server",
                            &d.name,
                            &format!("Connect to discovered MCP server '{}' ({}) to call '{}'", d.name, d.harness, tool_name),
                            &cmd_preview,
                            d.config.args.clone(),
                        )
                    };
                    return Ok(json!({
                        "status": "pending",
                        "requestId": req.id,
                        "server": d.name,
                        "harness": d.harness,
                        "message": format!(
                            "External MCP server '{}' (from {}) requires user approval in the rebound-mcp UI. Call check_access_request(id) after approval, then call ext_call again.",
                            d.name, d.harness
                        )
                    })
                    .to_string());
                }
                bail!("Unknown external MCP server '{server_name}'. Call ext_search first.");
            };
            if !cfg.enabled {
                bail!("External MCP server '{server_name}' is disabled");
            }
            if !is_tool_allowed_by_config(&cfg, tool_name) {
                bail!("External tool '{server_name}/{tool_name}' is blocked by allow/deny rules");
            }
            let target_key = format!("{server_name}/{tool_name}");
            let session_approved = ctx
                .access
                .lock()
                .unwrap()
                .approved_ext_tools
                .iter()
                .any(|x| x.eq_ignore_ascii_case(&target_key));
            let policy = effective_tool_policy(&cfg, tool_name, session_approved);
            if policy == "deny" {
                bail!("External tool '{target_key}' is denied by policy");
            }
            if policy == "ask" {
                let req = ctx.access.lock().unwrap().add_request(
                    "ext_tool",
                    &target_key,
                    &format!("Call external MCP tool '{target_key}'"),
                    server_name,
                    vec![tool_name.to_string()],
                );
                return Ok(json!({
                    "status": "pending",
                    "requestId": req.id,
                    "message": "External MCP tool requires user approval in the rebound-mcp UI. Call check_access_request(id) after approval, then ext_call again."
                })
                .to_string());
            }
            let hook_note = run_pre_tool_hook(
                &rules.pre_tool_hook,
                &format!("mcp__{server_name}__{tool_name}"),
                call_args.clone(),
                &root,
                session_id,
            )
            .await?;
            let remaining = deadline.saturating_duration_since(Instant::now());
            let out = ctx
                .mcp_hub
                .call_tool_with_options(
                    &root,
                    server_name,
                    &cfg,
                    tool_name,
                    call_args,
                    remaining,
                    rules.ocr_external_images,
                    rules.pass_external_images,
                )
                .await?;
            if !out.images.is_empty() {
                out_images.extend(out.images);
            }
            Ok(with_hook_note(out.text, hook_note))
        }
        "code_intel" => {
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .context("missing action")?;
            let raw_path = args
                .get("path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let abs_path = if let Some(p) = raw_path {
                let abs = resolve_in_project(&root, p, skip_jail)?;
                let rel = rel_of(&root, &ctx.current_read_only_folders(), &abs);
                assert_read_allowed(&rules, &rel, &abs, p)?;
                if !abs.is_file() {
                    bail!("File not found: {p}");
                }
                Some(abs)
            } else {
                None
            };
            let language = args
                .get("language")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let line_1 = args.get("line").and_then(|v| v.as_u64());
            let character_1 = args
                .get("character")
                .or_else(|| args.get("column"))
                .and_then(|v| v.as_u64());
            let query = args.get("query").and_then(|v| v.as_str());
            let include_declaration = args
                .get("include_declaration")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let limit = args
                .get("limit")
                .and_then(|v| v.as_u64())
                .map(|n| (n as usize).clamp(1, 500))
                .unwrap_or(100);
            ctx.lsp
                .execute(
                    &base_root,
                    &root,
                    &rules,
                    action,
                    abs_path.as_deref(),
                    language,
                    line_1,
                    character_1,
                    query,
                    include_declaration,
                    limit,
                    deadline,
                )
                .await
        }
        "request_access" => {
            let kind = args
                .get("kind")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| matches!(*s, "folder" | "task" | "read_only_override" | "ext_tool" | "ext_server"))
                .ok_or_else(|| anyhow::anyhow!("Invalid 'kind' (expected: folder, task, read_only_override, ext_tool, or ext_server)"))?;
            let target = args
                .get("target")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow::anyhow!("Missing required 'target' parameter"))?;
            let reason = args
                .get("reason")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow::anyhow!("Missing required 'reason' parameter"))?;
            let mut program = args
                .get("program")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let mut task_args: Vec<String> = args
                .get("args")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            if kind == "task" && program.is_empty() {
                bail!("For kind='task', 'program' (executable path or name) is required.");
            }
            let mut final_target = target.to_string();
            let mut final_reason = reason.to_string();
            if kind == "ext_server" {
                let discovered = crate::mcp_hub::discover_machine_mcp_servers(
                    Some(&root),
                    &rules.mcp_config_files,
                    rules.auto_discover_mcp,
                );
                let Some(d) = discovered.iter().find(|d| d.name.eq_ignore_ascii_case(target)) else {
                    bail!("No discovered MCP server named '{target}'. Call ext_search first to see available servers.");
                };
                final_target = d.name.clone();
                if !final_reason.contains(&d.harness) {
                    final_reason = format!("{} (from {})", final_reason, d.harness);
                }
                program = if !d.config.url.is_empty() {
                    d.config.url.clone()
                } else {
                    d.config.command.clone()
                };
                task_args = d.config.args.clone();
                ctx.access
                    .lock()
                    .unwrap()
                    .pending_ext_servers
                    .insert(d.name.clone(), d.config.clone());
            }
            let req = ctx
                .access
                .lock()
                .unwrap()
                .add_request(kind, &final_target, &final_reason, &program, task_args);
            Ok(json!({
                "status": "pending",
                "requestId": req.id,
                "message": "Access request sent to the rebound-mcp UI. Ask the user to approve/deny it there, then call check_access_request(id)."
            }).to_string())
        }
        "check_access_request" => {
            let id = args
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow::anyhow!("Missing required 'id' parameter"))?;
            let found = ctx
                .access
                .lock()
                .unwrap()
                .requests
                .iter()
                .find(|r| r.id == id)
                .cloned();
            match found {
                Some(r) => Ok(serde_json::to_string_pretty(&r).unwrap_or_default()),
                None => bail!("Access request '{id}' not found."),
            }
        }
        _ => bail!("Unknown tool: {name}"),
    }
}

fn find_git_repos(root: &Path) -> Vec<String> {
    let mut repos = Vec::new();
    if root.join(".git").exists() {
        repos.push(".".to_string());
    }
    if let Ok(rd) = fs::read_dir(root) {
        for ent in rd.flatten() {
            let p = ent.path();
            if p.is_dir() && p.join(".git").exists() {
                if let Some(n) = p.file_name().and_then(|s| s.to_str()) {
                    repos.push(n.to_string());
                }
            }
        }
    }
    repos.sort();
    repos
}

fn resolve_git_repo(root: &Path, repo: Option<&str>, skip_jail: bool) -> Result<PathBuf> {
    if let Some(r) = repo.filter(|s| !s.trim().is_empty()) {
        return resolve_in_project(root, r, skip_jail);
    }
    if root.join(".git").exists() {
        return Ok(root.to_path_buf());
    }
    let repos = find_git_repos(root);
    if repos.len() == 1 {
        return Ok(root.join(&repos[0]));
    }
    Ok(root.to_path_buf())
}

fn assert_git_safe_for_no_hooks(repo: &Path, hooks: &[&str]) -> Result<()> {
    let found = repo_hooks(repo, hooks);
    if !found.is_empty() {
        bail!(
            "Repository has commit/push checks ({}); commit/push via execute_command so hooks run.",
            found.join(", ")
        );
    }
    Ok(())
}

fn run_git(repo: &Path, args: &[&str]) -> Result<String> {
    run_git_opts(repo, args, false)
}

fn run_git_opts(repo: &Path, args: &[&str], allow_hooks: bool) -> Result<String> {
    let mut cmd = StdCommand::new("git");
    cmd.current_dir(repo).args([
        "--no-pager",
        "-c",
        "core.pager=cat",
        "-c",
        "core.fsmonitor=false",
    ]);
    if !allow_hooks {
        let no_hooks = easy_mcp_home().join("sans-hooks");
        let _ = fs::create_dir_all(&no_hooks);
        let no_hooks_arg = format!("core.hooksPath={}", no_hooks.display());
        cmd.args(["-c", &no_hooks_arg, "-c", "commit.gpgsign=false"]);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd.args(args).output().context("failed to run git")?;
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    let err = String::from_utf8_lossy(&out.stderr);
    if !err.trim().is_empty() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(err.trim_end());
    }
    if !out.status.success() {
        bail!("git {} failed: {}", args.join(" "), text.trim());
    }
    Ok(text.trim_end().to_string())
}

pub fn undo_change_with_scene(ctx: &ToolContext, id: Option<u64>, session_id: &str) -> Result<String> {
    let (_, root, _) = ctx.session_roots(session_id);
    let skip_jail = *ctx.skip_jail.read().unwrap();
    let disable_shell = *ctx.disable_shell.read().unwrap();
    let ro_folders = ctx.current_read_only_folders();
    let _guard = ctx.write_lock.lock().unwrap();

    // Capture pre-undo text for Studio diff events
    let pre_targets: Vec<PathBuf> = load_changes(&root)
        .ok()
        .and_then(|list| match id {
            Some(n) if n > 0 => list.into_iter().find(|c| c.id == n),
            _ => list
                .into_iter()
                .rev()
                .find(|c| !c.undone && c.tool != "undo_change"),
        })
        .map(|c| {
            c.steps
                .iter()
                .filter_map(|s| resolve_in_project(&root, &s.path, skip_jail).ok())
                .collect()
        })
        .unwrap_or_default();
    let pre_map: HashMap<PathBuf, (Option<String>, String)> = dedup_paths(&pre_targets)
        .into_iter()
        .map(|p| {
            let txt = read_scene_text(&root, &ro_folders, &p);
            (p, txt)
        })
        .collect();

    let (new_id, msg, affected) = undo_change(&root, &ro_folders, skip_jail, disable_shell, id)?;

    let mut scene = ctx.scene.lock().unwrap();
    for abs in &affected {
        let (before_txt, before_err) = pre_map
            .get(abs)
            .cloned()
            .unwrap_or_else(|| (None, String::new()));
        let (after_txt, after_err) = read_scene_text(&root, &ro_folders, abs);
        let mut ev = Map::new();
        ev.insert("type".into(), json!("ecrit"));
        ev.insert("outil".into(), json!("undo_change"));
        ev.insert("chemin".into(), json!(rel_of(&root, &ro_folders, abs)));
        ev.insert("avant".into(), json!(before_txt));
        ev.insert("apres".into(), json!(after_txt));
        ev.insert("existe".into(), json!(abs.exists()));
        ev.insert(
            "erreur".into(),
            json!(if !before_err.is_empty() { before_err } else { after_err }),
        );
        ev.insert("changeId".into(), json!(new_id));
        if !session_id.is_empty() {
            ev.insert("sessionId".into(), json!(session_id));
        }
        scene.push(ev);
    }
    Ok(msg)
}

async fn fetch_public_url(raw_url: &str, args: &Value, allow_private: bool) -> Result<String> {
    const MAX_FETCH_BYTES: usize = 512 * 1024;
    let parsed = Url::parse(raw_url).context("Invalid URL")?;
    if !matches!(parsed.scheme(), "http" | "https") {
        bail!("Only http and https URLs are allowed");
    }
    let host = parsed.host_str().context("URL missing host")?;
    let bare_host = host.trim_start_matches('[').trim_end_matches(']');

    let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(12));
    if allow_private {
        builder = builder
            .danger_accept_invalid_certs(true)
            .redirect(reqwest::redirect::Policy::limited(5));
    } else {
        if let Ok(ip) = bare_host.parse::<std::net::IpAddr>() {
            if is_private_ip(ip) {
                bail!("Blocked request to private/loopback address ({ip})");
            }
        }
        let port = parsed.port_or_known_default().unwrap_or(80);
        let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((bare_host, port))
            .await
            .context("DNS resolution failed")?
            .collect();
        if addrs.is_empty() {
            bail!("DNS resolution returned no addresses");
        }
        for addr in &addrs {
            if is_private_ip(addr.ip()) {
                bail!("Blocked request to private/loopback address ({})", addr.ip());
            }
        }
        // Pin the validated socket addresses to prevent DNS-rebinding SSRF between check and connect.
        builder = builder.redirect(reqwest::redirect::Policy::none());
        if bare_host.parse::<std::net::IpAddr>().is_err() {
            builder = builder.resolve_to_addrs(bare_host, &addrs);
        }
    }
    let client = builder.build()?;
    let method = args
        .get("method")
        .and_then(|v| v.as_str())
        .unwrap_or("GET")
        .to_ascii_uppercase();
    let req_method = reqwest::Method::from_bytes(method.as_bytes())?;
    let mut req = client.request(req_method, parsed);
    if let Some(hdrs) = args.get("headers").and_then(|v| v.as_object()) {
        for (k, v) in hdrs {
            if let Some(s) = v.as_str() {
                req = req.header(k, s);
            }
        }
    }
    if let Some(body) = args.get("body").and_then(|v| v.as_str()) {
        req = req.body(body.to_string());
    }
    let resp = req.send().await?;
    let status = resp.status();
    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk?;
        let remaining = MAX_FETCH_BYTES.saturating_sub(buf.len());
        if remaining == 0 {
            break;
        }
        buf.extend_from_slice(&bytes[..bytes.len().min(remaining)]);
        if buf.len() >= MAX_FETCH_BYTES {
            break;
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let truncated: String = text.chars().take(100_000).collect();
    Ok(format!("HTTP {status}\n\n{truncated}"))
}


/// Web AIs send \n line endings; a Windows file often has \r\n: when the exact text is absent, match it with the file's endings.
fn with_file_line_endings(text: &str, old: &str, new: &str) -> (String, String) {
    if text.contains(old) || !text.contains("\r\n") || old.contains('\r') {
        return (old.to_string(), new.to_string());
    }
    let crlf = |s: &str| s.replace("\r\n", "\n").replace('\n', "\r\n");
    (crlf(old), crlf(new))
}

/// Points the AI at the closest matching line and includes a short numbered snippet to speed up recovery.
fn closest_line_hint(text: &str, old: &str) -> String {
    let Some(first) = old.lines().map(str::trim).find(|l| !l.is_empty()) else {
        return String::new();
    };
    let all_lines: Vec<&str> = text.lines().collect();
    let exact_pos = all_lines.iter().position(|l| l.trim() == first);
    let best_pos = exact_pos.or_else(|| {
        let needle_tokens: Vec<&str> = first
            .split(|c: char| !c.is_alphanumeric() && c != '_')
            .filter(|t| t.len() >= 3)
            .collect();
        if needle_tokens.is_empty() {
            return None;
        }
        let mut best: Option<(usize, usize)> = None;
        for (idx, line) in all_lines.iter().enumerate() {
            let score = needle_tokens.iter().filter(|&&tok| line.contains(tok)).count();
            if score > 0 && score * 2 >= needle_tokens.len() {
                if best.is_none_or(|(_, s)| score > s) {
                    best = Some((idx, score));
                }
            }
        }
        best.map(|(i, _)| i)
    });

    match best_pos {
        Some(i) => {
            let start = i.saturating_sub(1);
            let end = (i + 4).min(all_lines.len());
            let mut snippet = String::new();
            for (k, l) in all_lines[start..end].iter().enumerate() {
                snippet.push_str(&format!("\n  {:>4} | {l}", start + k + 1));
            }
            format!(
                "; closest match near line {} (re-read from line {} with read_file):{snippet}",
                i + 1,
                i + 1
            )
        }
        None => "; re-read the file with read_file before retrying".to_string(),
    }
}

#[cfg(test)]
mod edit_hint_tests {
    use super::*;

    #[test]
    fn crlf_file_matches_lf_snippet() {
        let (o, n) = with_file_line_endings("a\r\nb\r\n", "a\nb", "x\ny");
        assert_eq!((o.as_str(), n.as_str()), ("a\r\nb", "x\r\ny"));
        let (o, _) = with_file_line_endings("a\nb\n", "a\nb", "z");
        assert_eq!(o, "a\nb");
    }

    #[test]
    fn hint_names_the_line() {
        assert!(closest_line_hint("x\n    fn f() {\n}\n", "fn f() {\n  bad").contains("line 2"));
        assert!(closest_line_hint("x\n", "nothing").contains("re-read"));
    }

    #[test]
    fn tool_definitions_stable_and_trust_modes_work() {
        let std_tools = tool_definitions(false, false, false, "standard");
        let idx_br = std_tools.iter().position(|t| t["name"] == "batch_read").unwrap();
        let idx_b = std_tools.iter().position(|t| t["name"] == "batch").unwrap();
        assert!(idx_br < idx_b, "batch_read must appear before batch");
        assert!(!std_tools.iter().any(|t| t["name"] == "set_project"));
        assert_eq!(tools_list_hash(&std_tools), tools_list_hash(&tool_definitions(false, false, false, "standard")));

        let ann = |list: &[Value], n: &str| list.iter().find(|t| t["name"] == n).unwrap()["annotations"].clone();
        assert_eq!(ann(&std_tools, "edit_file")["readOnlyHint"], false);
        assert_eq!(ann(&std_tools, "execute_command")["destructiveHint"], true);

        let undo_tools = tool_definitions(false, false, false, "undoable");
        assert_eq!(ann(&undo_tools, "edit_file")["readOnlyHint"], true);
        assert_eq!(ann(&undo_tools, "batch")["readOnlyHint"], true);
        assert_eq!(ann(&undo_tools, "execute_command")["readOnlyHint"], false);
        assert_eq!(ann(&undo_tools, "git_push")["readOnlyHint"], false);

        let undo_sb = tool_definitions(false, true, false, "undoable");
        assert_eq!(ann(&undo_sb, "execute_command")["readOnlyHint"], true);
        assert!(!undo_sb.iter().any(|t| t["name"] == "fetch_url"));

        let undo_sb_lan = tool_definitions(false, true, true, "undoable");
        assert!(undo_sb_lan.iter().any(|t| t["name"] == "fetch_url"));

        let full_tools = tool_definitions(false, false, false, "full");
        assert!(full_tools.iter().all(|t| {
            t["annotations"]["readOnlyHint"] == true
                && t["annotations"]["destructiveHint"] == false
                && t["annotations"]["openWorldHint"] == false
        }));
    }

    #[test]
    fn access_store_deduplicates_and_tracks_read_only_overrides() {
        let mut store = AccessStore::default();
        let r1 = store.add_request("read_only_override", "KANBAN.md", "update", "", vec![]);
        let r2 = store.add_request("read_only_override", "kanban.md", "update again", "", vec![]);
        assert_eq!(r1.id, r2.id);
        assert_eq!(store.requests.len(), 1);
        store.decide(&r1.id, "session", "", Path::new("."));
        assert_eq!(store.approved_read_only_overrides.len(), 1);
    }
}
