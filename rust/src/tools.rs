use std::collections::HashMap;
use std::fs;
use std::net::ToSocketAddrs;
use std::path::{Path, PathBuf};
use std::process::Command as StdCommand;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use futures_util::future::join_all;
use globset::Glob;
use ignore::WalkBuilder;
use regex::RegexBuilder;
use serde_json::{json, Map, Value};
use url::Url;

use crate::history::{dedup_paths, load_changes, record_change, snapshot_path, undo_change};
use crate::jobs::{format_job_status, run_command_with_budget, spawn_background_job, JobManager};
use crate::sandbox::docker_bin;
use crate::scene::{read_scene_text, SceneLog};
use crate::security::{
    assert_not_git_internal, is_private_ip, is_secret_rel_path, rel_of, resolve_in_project,
    resolve_read,
};

#[derive(Clone)]
pub struct ToolContext {
    pub project_root: Arc<RwLock<PathBuf>>,
    pub read_only: Arc<RwLock<bool>>,
    pub disable_shell: Arc<RwLock<bool>>,
    pub skip_jail: Arc<RwLock<bool>>,
    pub sandbox: Option<String>,
    pub sandbox_dir: String,
    pub jobs: Arc<Mutex<JobManager>>,
    pub scene: Arc<Mutex<SceneLog>>,
    pub write_lock: Arc<Mutex<()>>,
    pub git_lock: Arc<Mutex<()>>,
    pub budget_ms: u64,
}

impl ToolContext {
    pub fn current_read_only_folders(&self) -> Arc<HashMap<String, PathBuf>> {
        crate::config::current_read_only_folders()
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
];

const SHELL_TOOLS: &[&str] = &[
    "execute_command",
    "start_job",
    "job_status",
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

pub fn tool_definitions(read_only: bool, disable_shell: bool, sandbox: bool) -> Vec<Value> {
    let all = vec![
        tool_def("read_file", "Read a UTF-8 text file from the project folder. Returns line-numbered content. For big files, pass offset (first line, 1-based) and limit (number of lines).",
            json!({"type":"object","properties":{"path":{"type":"string"},"offset":{"type":"number"},"limit":{"type":"number"}},"required":["path"]}), true, false),
        tool_def("read_files", "Read several text files at once.",
            json!({"type":"object","properties":{"paths":{"type":"array","items":{"type":"string"}}},"required":["paths"]}), true, false),
        tool_def("batch", "Run several tool calls in ONE request (up to 50). Consecutive read-only calls run in parallel.",
            json!({"type":"object","properties":{"calls":{"type":"array","items":{"type":"object","properties":{"tool":{"type":"string"},"arguments":{"type":"object"}},"required":["tool"]}},"stop_on_error":{"type":"boolean"}},"required":["calls"]}), false, false),
        tool_def("batch_read", "Same as batch, for read-only calls only: all run in parallel.",
            json!({"type":"object","properties":{"calls":{"type":"array","items":{"type":"object","properties":{"tool":{"type":"string"},"arguments":{"type":"object"}},"required":["tool"]}},"stop_on_error":{"type":"boolean"}},"required":["calls"]}), true, false),
        tool_def("write_file", "Create or overwrite a text file in the project folder. Kept in undo history.",
            json!({"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","content"]}), false, false),
        tool_def("write_files", "Create or overwrite several text files at once (one undo history entry).",
            json!({"type":"object","properties":{"files":{"type":"array","items":{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","content"]}}},"required":["files"]}), false, false),
        tool_def("edit_file", "Replace exact text snippets in a file. Either old_text/new_text, or edits: [{old_text, new_text}] applied in order, all-or-nothing.",
            json!({"type":"object","properties":{"path":{"type":"string"},"old_text":{"type":"string"},"new_text":{"type":"string"},"replace_all":{"type":"boolean"},"edits":{"type":"array","items":{"type":"object","properties":{"old_text":{"type":"string"},"new_text":{"type":"string"},"replace_all":{"type":"boolean"}},"required":["old_text","new_text"]}}},"required":["path"]}), false, false),
        tool_def("move_path", "Move or rename a file or folder inside the project. Refuses to overwrite an existing destination.",
            json!({"type":"object","properties":{"from":{"type":"string"},"to":{"type":"string"}},"required":["from","to"]}), false, false),
        tool_def("delete_path", "Delete a file or folder in the project (recoverable with undo_change).",
            json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}), false, false),
        tool_def("list_changes", "List the latest file changes made through this server, newest first.",
            json!({"type":"object","properties":{"limit":{"type":"number"}}}), true, false),
        tool_def("undo_change", "Revert a change made through this server (latest by default, or by id).",
            json!({"type":"object","properties":{"id":{"type":"number"}}}), false, false),
        tool_def("find_files", "Find files by name across the project using a glob pattern (e.g. '**/*.rs').",
            json!({"type":"object","properties":{"pattern":{"type":"string"},"path":{"type":"string"}},"required":["pattern"]}), true, false),
        tool_def("list_directory", "List files and folders in a project directory.",
            json!({"type":"object","properties":{"path":{"type":"string"}}}), true, false),
        tool_def("search_files", "Search file contents for a text or regex query across the project.",
            json!({"type":"object","properties":{"query":{"type":"string"},"path":{"type":"string"},"glob":{"type":"string"},"regex":{"type":"boolean"},"ignore_case":{"type":"boolean"}},"required":["query"]}), true, false),
        tool_def("get_file_info", "Get size, type, and timestamps for a file or folder.",
            json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}), true, false),
        tool_def("execute_command", if sandbox { "Run a shell command inside the isolated Linux Docker sandbox." } else { "Run a shell command in the project folder. Commands exceeding the call budget continue as background jobs." },
            json!({"type":"object","properties":{"command":{"type":"string"},"timeout_ms":{"type":"number"}},"required":["command"]}), false, true),
        tool_def("start_job", "Start a long-running background command. Returns a job id.",
            json!({"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}), false, true),
        tool_def("job_status", "Check a background job status and recent output.",
            json!({"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}), true, false),
        tool_def("stop_job", "Stop a background job.",
            json!({"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}), false, true),
        tool_def("list_jobs", "List background jobs.",
            json!({"type":"object","properties":{}}), true, false),
        tool_def("git_status", "Run git status.",
            json!({"type":"object","properties":{"repo":{"type":"string"}}}), true, false),
        tool_def("git_diff", "Run git diff.",
            json!({"type":"object","properties":{"path":{"type":"string"},"repo":{"type":"string"}}}), true, false),
        tool_def("git_commit", "Commit changes in a git repository.",
            json!({"type":"object","properties":{"message":{"type":"string"},"paths":{"type":"array","items":{"type":"string"}},"repo":{"type":"string"}},"required":["message"]}), false, false),
        tool_def("git_push", "Push the current branch to its configured remote.",
            json!({"type":"object","properties":{"repo":{"type":"string"}}}), false, false),
        tool_def("fetch_url", "Fetch a public HTTP/HTTPS URL (SSRF-protected).",
            json!({"type":"object","properties":{"url":{"type":"string"},"method":{"type":"string"},"headers":{"type":"object"},"body":{"type":"string"}},"required":["url"]}), true, false),
        tool_def("get_current_project", "Return the current project folder and git repositories inside it.",
            json!({"type":"object","properties":{}}), true, false),
        tool_def("set_project", "Switch the active project folder (disabled in sandbox or read-only mode).",
            json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}), false, false),
    ];

    all.into_iter()
        .filter(|t| {
            let name = t["name"].as_str().unwrap_or("");
            if read_only && !is_read_only_tool(name) {
                return false;
            }
            if disable_shell && is_shell_tool(name) {
                return false;
            }
            if sandbox && name == "set_project" {
                return false;
            }
            true
        })
        .collect()
}

fn tool_def(
    name: &str,
    description: &str,
    input_schema: Value,
    read_only_hint: bool,
    destructive_hint: bool,
) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": input_schema,
        "annotations": {
            "title": name.replace('_', " "),
            "readOnlyHint": read_only_hint,
            "destructiveHint": destructive_hint,
            "idempotentHint": read_only_hint,
            "openWorldHint": name == "fetch_url"
        }
    })
}

pub fn extract_target(name: &str, args: &Value) -> String {
    if let Some(p) = args.get("path").and_then(|v| v.as_str()) {
        return p.to_string();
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
    if name == "undo_change" {
        if let Some(id) = args.get("id").and_then(|v| v.as_u64()) {
            return format!("#{id}");
        }
    }
    String::new()
}

pub async fn execute_tool(
    ctx: &ToolContext,
    name: &str,
    args: Value,
    deadline: Instant,
    session_id: &str,
) -> Result<String> {
    let read_only = *ctx.read_only.read().unwrap();
    let disable_shell = *ctx.disable_shell.read().unwrap();
    let skip_jail = *ctx.skip_jail.read().unwrap();

    if read_only && !is_read_only_tool(name) {
        bail!("Read-only mode is ON: tool '{name}' is blocked");
    }
    if disable_shell && is_shell_tool(name) {
        bail!("Shell is off: tool '{name}' is blocked");
    }

    let res = match name {
        "batch" => run_batch(ctx, &args, false, deadline, session_id).await,
        "batch_read" => run_batch(ctx, &args, true, deadline, session_id).await,
        _ => execute_single_tool(ctx, name, &args, skip_jail, disable_shell, deadline, session_id).await,
    };

    // Record live Studio scene events for reads & shell commands
    let ok = res.is_ok();
    let text_preview = res.as_ref().map(|s| s.as_str()).unwrap_or("");
    record_scene_call(ctx, name, &args, text_preview, ok, skip_jail, session_id);

    res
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
    let root = ctx.project_root.read().unwrap().clone();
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
            while i < calls.len()
                && is_read_only_tool(calls[i].get("tool").and_then(|v| v.as_str()).unwrap_or(""))
            {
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
    let root = ctx.project_root.read().unwrap().clone();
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

async fn execute_single_tool(
    ctx: &ToolContext,
    name: &str,
    args: &Value,
    skip_jail: bool,
    disable_shell: bool,
    deadline: Instant,
    session_id: &str,
) -> Result<String> {
    let root = ctx.project_root.read().unwrap().clone();

    match name {
        "read_file" => {
            let p = args.get("path").and_then(|v| v.as_str()).context("missing path")?;
            let abs = resolve_read(&root, &ctx.current_read_only_folders(), p, skip_jail)?;
            let rel = rel_of(&root, &ctx.current_read_only_folders(), &abs);
            if is_secret_rel_path(&rel) {
                bail!("Secret file is never lent: {p}");
            }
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
            let mut out = format!("File: {rel} ({total} lines");
            if start > 0 || end < total {
                out.push_str(&format!(", lines {}-{}", start + 1, end));
            }
            out.push_str(")\n\n");
            for (idx, line) in lines[start..end].iter().enumerate() {
                out.push_str(&format!("{:>4} | {line}\n", start + idx + 1));
            }
            Ok(out)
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
                        if is_secret_rel_path(&rel) {
                            out.push_str("ERROR: Secret file is never lent\n\n");
                            continue;
                        }
                        match fs::read_to_string(&abs) {
                            Ok(txt) => {
                                out.push_str(&txt);
                                out.push_str("\n\n");
                            }
                            Err(e) => out.push_str(&format!("ERROR: {e}\n\n")),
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
            let _guard = ctx.write_lock.lock().unwrap();
            let id = with_write_history(ctx, "write_file", &[abs.clone()], &format!("write {p}"), session_id, || {
                if let Some(parent) = abs.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::write(&abs, content)?;
                Ok(())
            })?;
            Ok(format!("Wrote {p} ({} bytes) [change #{id}; undo_change to revert]", content.len()))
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
                targets.push(abs.clone());
                pairs.push((p.to_string(), abs, content.to_string()));
            }
            let summary = format!("write {} files", pairs.len());
            let _guard = ctx.write_lock.lock().unwrap();
            let id = with_write_history(ctx, "write_files", &targets, &summary, session_id, || {
                for (_, abs, content) in &pairs {
                    if let Some(parent) = abs.parent() {
                        fs::create_dir_all(parent)?;
                    }
                    fs::write(abs, content)?;
                }
                Ok(())
            })?;
            let names: Vec<String> = pairs.iter().map(|(p, _, _)| format!("Wrote {p}")).collect();
            Ok(format!("{} [change #{id}; undo_change to revert]", names.join("\n")))
        }

        "edit_file" => {
            let p = args.get("path").and_then(|v| v.as_str()).context("missing path")?;
            let abs = resolve_in_project(&root, p, skip_jail)?;
            assert_not_git_internal(&root, &abs, disable_shell)?;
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
                let count = updated.matches(old_t.as_str()).count();
                if count == 0 {
                    bail!("old_text not found (edit {}) in {p}", idx + 1);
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
            Ok(format!("Edited {p} ({} replacement(s)) [change #{id}; undo_change to revert]", edits.len()))
        }

        "move_path" => {
            let from = args.get("from").and_then(|v| v.as_str()).context("missing from")?;
            let to = args.get("to").and_then(|v| v.as_str()).context("missing to")?;
            let abs_from = resolve_in_project(&root, from, skip_jail)?;
            let abs_to = resolve_in_project(&root, to, skip_jail)?;
            assert_not_git_internal(&root, &abs_from, disable_shell)?;
            assert_not_git_internal(&root, &abs_to, disable_shell)?;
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
            Ok(format!("Moved {from} -> {to} [change #{id}; undo_change to revert]"))
        }

        "delete_path" => {
            let p = args.get("path").and_then(|v| v.as_str()).context("missing path")?;
            let abs = resolve_in_project(&root, p, skip_jail)?;
            assert_not_git_internal(&root, &abs, disable_shell)?;
            let _guard = ctx.write_lock.lock().unwrap();
            if !abs.exists() {
                bail!("Path does not exist: {p}");
            }
            if abs == root {
                bail!("Cannot delete the project folder itself");
            }
            let id = with_write_history(ctx, "delete_path", &[abs.clone()], &format!("delete {p}"), session_id, || {
                if abs.is_dir() {
                    fs::remove_dir_all(&abs)?;
                } else {
                    fs::remove_file(&abs)?;
                }
                Ok(())
            })?;
            Ok(format!("Deleted {p} [change #{id}; undo_change to revert]"))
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
            let _guard = ctx.write_lock.lock().unwrap();
            let (_, msg, _) = undo_change(&root, &ctx.current_read_only_folders(), skip_jail, disable_shell, id)?;
            Ok(msg)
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
            let mut entries = Vec::new();
            for ent in fs::read_dir(&abs)? {
                let ent = ent?;
                let fname = ent.file_name().to_string_lossy().into_owned();
                if is_secret_rel_path(&fname) {
                    continue;
                }
                let meta = ent.metadata()?;
                if meta.is_dir() {
                    entries.push((fname.clone(), format!("[DIR]  {fname}/")));
                } else {
                    entries.push((fname.clone(), format!("[FILE] {fname} ({} bytes)", meta.len())));
                }
            }
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            let rel = rel_of(&root, &ctx.current_read_only_folders(), &abs);
            let body: Vec<String> = entries.into_iter().map(|(_, s)| s).collect();
            Ok(format!("Directory: {rel}\n\n{}", body.join("\n")))
        }

        "find_files" => {
            let pattern = args
                .get("pattern")
                .and_then(|v| v.as_str())
                .context("missing pattern")?;
            let sub = args.get("path").and_then(|v| v.as_str()).unwrap_or(".");
            let base = resolve_read(&root, &ctx.current_read_only_folders(), sub, skip_jail)?;
            let glob = Glob::new(pattern)?.compile_matcher();
            let bare_match = !pattern.contains('/');
            let mut found = Vec::new();
            let walker = WalkBuilder::new(&base)
                .hidden(false)
                .git_ignore(true)
                .filter_entry(|e| {
                    let n = e.file_name().to_string_lossy();
                    !matches!(n.as_ref(), ".git" | "node_modules" | ".venv" | "venv" | "target")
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
                if is_secret_rel_path(&rel) {
                    continue;
                }
                let fname = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
                if glob.is_match(&rel) || (bare_match && glob.is_match(fname)) {
                    found.push(rel);
                }
            }
            found.sort();
            Ok(found.join("\n"))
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
                    !matches!(n.as_ref(), ".git" | "node_modules" | ".venv" | "venv" | "target")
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
                if is_secret_rel_path(&rel) {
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
            Ok(if hits.is_empty() {
                "No matches.".to_string()
            } else {
                hits.join("\n")
            })
        }

        "get_file_info" => {
            let p = args.get("path").and_then(|v| v.as_str()).context("missing path")?;
            let abs = resolve_read(&root, &ctx.current_read_only_folders(), p, skip_jail)?;
            let meta = fs::metadata(&abs)?;
            let kind = if meta.is_dir() { "directory" } else { "file" };
            let mtime = meta
                .modified()
                .ok()
                .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
                .unwrap_or_default();
            Ok(format!(
                "Path: {}\nType: {kind}\nSize: {} bytes\nModified: {mtime}",
                rel_of(&root, &ctx.current_read_only_folders(), &abs),
                meta.len()
            ))
        }

        "execute_command" => {
            let cmd = args.get("command").and_then(|v| v.as_str()).context("missing command")?;
            let req_ms = args
                .get("timeout_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(ctx.budget_ms);
            let remaining = deadline.saturating_duration_since(Instant::now());
            let budget = remaining.min(Duration::from_millis(req_ms));
            let (out, _) = run_command_with_budget(
                &ctx.jobs,
                cmd,
                &root,
                ctx.sandbox.as_deref(),
                &ctx.sandbox_dir,
                &docker_bin(),
                budget,
            )
            .await?;
            Ok(out)
        }

        "start_job" => {
            let cmd = args.get("command").and_then(|v| v.as_str()).context("missing command")?;
            let entry = spawn_background_job(
                &ctx.jobs,
                cmd,
                &root,
                ctx.sandbox.as_deref(),
                &ctx.sandbox_dir,
                &docker_bin(),
            )?;
            let g = entry.lock().unwrap();
            Ok(format!("Started {} (pid {:?}): {}", g.id, g.pid, g.command))
        }

        "job_status" => {
            let id = args.get("id").and_then(|v| v.as_str()).context("missing id")?;
            format_job_status(&ctx.jobs, id)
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
            let mut gargs = vec!["diff"];
            let target_rel;
            if let Some(p) = args.get("path").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                let abs = resolve_read(&root, &ctx.current_read_only_folders(), p, skip_jail)?;
                target_rel = abs
                    .strip_prefix(&repo)
                    .unwrap_or(&abs)
                    .to_string_lossy()
                    .into_owned();
                gargs.push("--");
                gargs.push(&target_rel);
            }
            run_git(&repo, &gargs)
        }

        "git_commit" => {
            let message = args.get("message").and_then(|v| v.as_str()).context("missing message")?;
            let repo = resolve_git_repo(&root, args.get("repo").and_then(|v| v.as_str()), skip_jail)?;
            assert_git_safe_for_no_hooks(&repo, &["pre-commit", "commit-msg"])?;
            let _git_guard = ctx.git_lock.lock().unwrap();
            if let Some(paths) = args.get("paths").and_then(|v| v.as_array()) {
                for p in paths.iter().filter_map(|v| v.as_str()) {
                    let abs = resolve_in_project(&root, p, skip_jail)?;
                    let rel = abs.strip_prefix(&repo).unwrap_or(&abs).to_string_lossy().into_owned();
                    run_git(&repo, &["add", "--", &rel])?;
                }
            } else {
                run_git(&repo, &["add", "-A"])?;
            }
            run_git(&repo, &["commit", "-m", message])
        }

        "git_push" => {
            let repo = resolve_git_repo(&root, args.get("repo").and_then(|v| v.as_str()), skip_jail)?;
            assert_git_safe_for_no_hooks(&repo, &["pre-push"])?;
            let _git_guard = ctx.git_lock.lock().unwrap();
            run_git(&repo, &["push"])
        }

        "fetch_url" => {
            let raw_url = args.get("url").and_then(|v| v.as_str()).context("missing url")?;
            fetch_public_url(raw_url, args).await
        }

        "get_current_project" => {
            let repos = find_git_repos(&root);
            let repo_str = if repos.is_empty() {
                "none".to_string()
            } else {
                repos.join(", ")
            };
            Ok(format!("{}\nGit repositories: {repo_str}", root.display()))
        }

        "set_project" => {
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
            crate::config::add_recent_project(&canon.to_string_lossy());
            Ok(format!("Project switched to {}", canon.display()))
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
    let hooks_dir = repo.join(".git").join("hooks");
    for h in hooks {
        if hooks_dir.join(h).is_file() {
            bail!("Repository has a {h} hook; commit/push via execute_command so hooks run.");
        }
    }
    Ok(())
}

fn run_git(repo: &Path, args: &[&str]) -> Result<String> {
    let out = StdCommand::new("git")
        .current_dir(repo)
        .args(args)
        .output()
        .context("failed to run git")?;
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

async fn fetch_public_url(raw_url: &str, args: &Value) -> Result<String> {
    let parsed = Url::parse(raw_url).context("Invalid URL")?;
    if !matches!(parsed.scheme(), "http" | "https") {
        bail!("Only http and https URLs are allowed");
    }
    let host = parsed.host_str().context("URL missing host")?;
    let bare_host = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare_host.parse::<std::net::IpAddr>() {
        if is_private_ip(ip) {
            bail!("Blocked request to private/loopback address ({ip})");
        }
    }
    let port = parsed.port_or_known_default().unwrap_or(80);
    let addrs: Vec<_> = (bare_host, port)
        .to_socket_addrs()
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

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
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
    let text = resp.text().await?;
    let truncated: String = text.chars().take(100_000).collect();
    Ok(format!("HTTP {status}\n\n{truncated}"))
}
