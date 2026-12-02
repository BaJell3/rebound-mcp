//! External MCP gateway hub with progressive discovery (`ext_search` / `ext_call`).
//! Connects lazily to user-configured stdio or Streamable HTTP MCP servers defined under
//! `"mcpServers"` in `~/.easy-mcp/config.json`, enforces allow/deny/ask policies, and flattens
//! upstream responses into a single text block for universal web AI compatibility.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

use crate::config::{current_mcp_servers, expand_env_vars, ExternalMcpServerConfig, APP_VERSION};

const PROTOCOL_VERSION: &str = "2025-06-18";

#[derive(Debug, Clone)]
pub struct ExternalToolInfo {
    pub server: String,
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub policy: String, // effective: auto | ask | deny
}

struct StdioClient {
    config_sig: String,
    _child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

impl StdioClient {
    async fn spawn(cfg: &ExternalMcpServerConfig, project_root: &Path, config_sig: String) -> Result<Self> {
        let program = expand_env_vars(cfg.command.trim());
        if program.is_empty() {
            bail!("External MCP server is missing 'command'");
        }
        let mut cmd = Command::new(&program);
        for a in &cfg.args {
            cmd.arg(expand_env_vars(a));
        }
        if !cfg.cwd.trim().is_empty() {
            let expanded = expand_env_vars(cfg.cwd.trim());
            let p = Path::new(&expanded);
            if p.is_absolute() {
                cmd.current_dir(p);
            } else {
                cmd.current_dir(project_root.join(p));
            }
        } else {
            cmd.current_dir(project_root);
        }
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
            .with_context(|| format!("Failed to spawn external MCP server '{}'", program))?;
        let stdin = child.stdin.take().context("Failed to capture child stdin")?;
        let stdout = BufReader::new(child.stdout.take().context("Failed to capture child stdout")?);

        let mut client = Self {
            config_sig,
            _child: child,
            stdin,
            stdout,
            next_id: 1,
        };
        let timeout = Duration::from_millis(cfg.timeout_ms.clamp(1000, 30_000));
        let _ = client
            .request(
                "initialize",
                json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": { "name": "rebound-mcp-hub", "version": APP_VERSION }
                }),
                timeout,
            )
            .await
            .context("External MCP stdio initialize failed")?;
        client
            .notify("notifications/initialized", json!({}))
            .await?;
        Ok(client)
    }

    async fn notify(&mut self, method: &str, params: Value) -> Result<()> {
        let msg = json!({ "jsonrpc": "2.0", "method": method, "params": params });
        let line = format!("{}\n", msg);
        self.stdin.write_all(line.as_bytes()).await?;
        self.stdin.flush().await?;
        Ok(())
    }

    async fn request(&mut self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        let line = format!("{}\n", msg);
        self.stdin.write_all(line.as_bytes()).await?;
        self.stdin.flush().await?;

        let read_fut = async {
            let mut buf = String::new();
            loop {
                buf.clear();
                let n = self.stdout.read_line(&mut buf).await?;
                if n == 0 {
                    bail!("External MCP stdio server closed stdout unexpectedly");
                }
                let trimmed = buf.trim();
                if trimmed.is_empty() || !trimmed.starts_with('{') {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                // Skip server notifications / unrelated responses
                if val.get("id").and_then(|v| v.as_u64()) != Some(id) {
                    continue;
                }
                if let Some(err) = val.get("error") {
                    let emsg = err
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("External MCP error");
                    bail!("{emsg}");
                }
                return Ok(val.get("result").cloned().unwrap_or_else(|| json!({})));
            }
        };
        tokio::time::timeout(timeout, read_fut)
            .await
            .map_err(|_| anyhow::anyhow!("External MCP request '{method}' timed out"))?
    }
}

struct HttpClientState {
    config_sig: String,
    session_id: Option<String>,
    initialized: bool,
    next_id: u64,
}

async fn http_rpc(
    http: &reqwest::Client,
    cfg: &ExternalMcpServerConfig,
    st: &mut HttpClientState,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value> {
    let id = st.next_id;
    st.next_id += 1;
    let body = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params
    });
    let mut req = http
        .post(expand_env_vars(cfg.url.trim()))
        .timeout(timeout)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .json(&body);
    if let Some(ref sid) = st.session_id {
        req = req.header("Mcp-Session-Id", sid);
    }
    for (k, v) in &cfg.headers {
        req = req.header(k, expand_env_vars(v));
    }
    let resp = req
        .send()
        .await
        .with_context(|| format!("External MCP HTTP call '{method}' failed"))?;
    if let Some(sid) = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
    {
        if !sid.is_empty() {
            st.session_id = Some(sid.to_string());
        }
    }
    let status = resp.status();
    let raw = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        bail!("External MCP HTTP {status}: {}", raw.chars().take(300).collect::<String>());
    }
    let val = parse_json_or_sse(&raw)
        .ok_or_else(|| anyhow::anyhow!("External MCP HTTP returned unparseable body"))?;
    if let Some(err) = val.get("error") {
        let emsg = err
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("External MCP error");
        bail!("{emsg}");
    }
    Ok(val.get("result").cloned().unwrap_or_else(|| json!({})))
}

fn parse_json_or_sse(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if trimmed.starts_with('{') {
        if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
            return Some(v);
        }
    }
    for line in trimmed.lines().rev() {
        if let Some(data) = line.strip_prefix("data:").map(str::trim) {
            if data.starts_with('{') {
                if let Ok(v) = serde_json::from_str::<Value>(data) {
                    return Some(v);
                }
            }
        }
    }
    None
}

struct CachedTools {
    config_sig: String,
    tools: Vec<Value>,
}

#[derive(Default)]
pub struct ExternalMcpHub {
    stdio_clients: Mutex<HashMap<String, Arc<Mutex<StdioClient>>>>,
    http_states: Mutex<HashMap<String, Arc<Mutex<HttpClientState>>>>,
    tools_cache: Mutex<HashMap<String, CachedTools>>,
    http: reqwest::Client,
}

fn config_signature(cfg: &ExternalMcpServerConfig) -> String {
    serde_json::to_string(cfg).unwrap_or_default()
}

pub fn tool_pattern_matches(pattern: &str, tool_name: &str) -> bool {
    let p = pattern.trim().to_ascii_lowercase();
    let t = tool_name.trim().to_ascii_lowercase();
    if p.is_empty() {
        return false;
    }
    if p == "*" {
        return true;
    }
    if let Some(prefix) = p.strip_suffix('*') {
        return t.starts_with(prefix);
    }
    if let Some(suffix) = p.strip_prefix('*') {
        return t.ends_with(suffix);
    }
    p == t
}

pub fn is_tool_allowed_by_config(cfg: &ExternalMcpServerConfig, tool_name: &str) -> bool {
    if cfg.deny_tools.iter().any(|p| tool_pattern_matches(p, tool_name)) {
        return false;
    }
    if !cfg.allow_tools.is_empty()
        && !cfg.allow_tools.iter().any(|p| tool_pattern_matches(p, tool_name))
    {
        return false;
    }
    true
}

pub fn effective_tool_policy(
    cfg: &ExternalMcpServerConfig,
    tool_name: &str,
    session_approved: bool,
) -> &'static str {
    if !cfg.enabled || !is_tool_allowed_by_config(cfg, tool_name) {
        return "deny";
    }
    let base = cfg.policy.trim().to_ascii_lowercase();
    if base == "deny" {
        return "deny";
    }
    if base == "auto"
        || session_approved
        || cfg.auto_tools.iter().any(|p| tool_pattern_matches(p, tool_name))
    {
        return "auto";
    }
    "ask"
}

pub fn flatten_mcp_call_result(result: &Value) -> Result<String> {
    let is_error = result.get("isError").and_then(|v| v.as_bool()).unwrap_or(false);
    let mut parts: Vec<String> = Vec::new();
    if let Some(arr) = result.get("content").and_then(|v| v.as_array()) {
        for item in arr {
            let kind = item.get("type").and_then(|v| v.as_str()).unwrap_or("text");
            match kind {
                "text" => {
                    if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                        parts.push(t.to_string());
                    }
                }
                "image" => {
                    let mime = item.get("mimeType").and_then(|v| v.as_str()).unwrap_or("image");
                    let len = item.get("data").and_then(|v| v.as_str()).map(|s| s.len()).unwrap_or(0);
                    parts.push(format!("[image {mime}, {len} base64 chars]"));
                }
                "resource" => {
                    let uri = item
                        .pointer("/resource/uri")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if let Some(t) = item.pointer("/resource/text").and_then(|v| v.as_str()) {
                        parts.push(format!("[resource {uri}]\n{t}"));
                    } else {
                        parts.push(format!("[resource {uri}]"));
                    }
                }
                _ => {
                    parts.push(item.to_string());
                }
            }
        }
    }
    if parts.is_empty() {
        if let Some(sc) = result.get("structuredContent") {
            parts.push(serde_json::to_string_pretty(sc).unwrap_or_else(|_| sc.to_string()));
        } else {
            parts.push(serde_json::to_string_pretty(result).unwrap_or_default());
        }
    }
    let joined = parts.join("\n\n");
    if is_error {
        bail!("{joined}");
    }
    Ok(joined)
}

impl ExternalMcpHub {
    async fn call_upstream(
        &self,
        server_name: &str,
        cfg: &ExternalMcpServerConfig,
        project_root: &Path,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value> {
        let sig = config_signature(cfg);
        if !cfg.url.trim().is_empty() {
            let state_arc = {
                let mut map = self.http_states.lock().await;
                let entry = map.entry(server_name.to_string()).or_insert_with(|| {
                    Arc::new(Mutex::new(HttpClientState {
                        config_sig: sig.clone(),
                        session_id: None,
                        initialized: false,
                        next_id: 1,
                    }))
                });
                Arc::clone(entry)
            };
            let mut st = state_arc.lock().await;
            if st.config_sig != sig {
                st.config_sig = sig;
                st.session_id = None;
                st.initialized = false;
            }
            if !st.initialized {
                let _ = http_rpc(
                    &self.http,
                    cfg,
                    &mut st,
                    "initialize",
                    json!({
                        "protocolVersion": PROTOCOL_VERSION,
                        "capabilities": {},
                        "clientInfo": { "name": "rebound-mcp-hub", "version": APP_VERSION }
                    }),
                    timeout,
                )
                .await?;
                st.initialized = true;
            }
            return http_rpc(&self.http, cfg, &mut st, method, params, timeout).await;
        }

        if cfg.command.trim().is_empty() {
            bail!("External MCP server '{server_name}' has neither 'command' nor 'url'");
        }

        // Stdio transport with automatic lazy spawn and reconnect once on failure
        for attempt in 0..2 {
            let client_arc = {
                let mut map = self.stdio_clients.lock().await;
                let needs_new = match map.get(server_name) {
                    Some(c) => {
                        let g = c.lock().await;
                        g.config_sig != sig
                    }
                    None => true,
                };
                if needs_new {
                    let fresh = StdioClient::spawn(cfg, project_root, sig.clone()).await?;
                    let arc = Arc::new(Mutex::new(fresh));
                    map.insert(server_name.to_string(), Arc::clone(&arc));
                    arc
                } else {
                    Arc::clone(map.get(server_name).unwrap())
                }
            };
            let res = {
                let mut c = client_arc.lock().await;
                c.request(method, params.clone(), timeout).await
            };
            match res {
                Ok(v) => return Ok(v),
                Err(e) => {
                    self.stdio_clients.lock().await.remove(server_name);
                    if attempt == 1 {
                        return Err(e);
                    }
                }
            }
        }
        unreachable!()
    }

    async fn list_server_tools(
        &self,
        server_name: &str,
        cfg: &ExternalMcpServerConfig,
        project_root: &Path,
        timeout: Duration,
        refresh: bool,
    ) -> Result<Vec<Value>> {
        let sig = config_signature(cfg);
        if !refresh {
            let cache = self.tools_cache.lock().await;
            if let Some(c) = cache.get(server_name) {
                if c.config_sig == sig {
                    return Ok(c.tools.clone());
                }
            }
        }
        let res = self
            .call_upstream(server_name, cfg, project_root, "tools/list", json!({}), timeout)
            .await?;
        let tools = res
            .get("tools")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        self.tools_cache.lock().await.insert(
            server_name.to_string(),
            CachedTools {
                config_sig: sig,
                tools: tools.clone(),
            },
        );
        Ok(tools)
    }

    pub async fn search_tools(
        &self,
        project_root: &Path,
        server_filter: Option<&str>,
        query: &str,
        include_schema: bool,
        refresh: bool,
        approved_ext_tools: &[String],
        budget: Duration,
    ) -> Result<String> {
        let servers = current_mcp_servers();
        if servers.is_empty() {
            return Ok(
                "No external MCP servers configured yet. Add an \"mcpServers\" object in ~/.easy-mcp/config.json (stdio command/args or Streamable HTTP url, with policy: \"auto\" | \"ask\" | \"deny\")."
                    .to_string(),
            );
        }

        let q = query.trim().to_ascii_lowercase();
        let mut names: Vec<String> = servers.keys().cloned().collect();
        names.sort();

        if let Some(sf) = server_filter.map(str::trim).filter(|s| !s.is_empty()) {
            if !servers.contains_key(sf) {
                bail!(
                    "Unknown external MCP server '{sf}' (configured: {})",
                    names.join(", ")
                );
            }
            names.retain(|n| n == sf);
        }

        let mut out = String::new();
        let mut total_matched = 0usize;

        for sname in names {
            let cfg = &servers[&sname];
            if !cfg.enabled {
                out.push_str(&format!("## {sname} [disabled]\n\n"));
                continue;
            }
            let per_timeout = Duration::from_millis(cfg.timeout_ms.clamp(1000, 15_000)).min(budget);
            match self
                .list_server_tools(&sname, cfg, project_root, per_timeout, refresh)
                .await
            {
                Ok(raw_tools) => {
                    let mut matched = Vec::new();
                    for t in raw_tools {
                        let tname = t.get("name").and_then(|v| v.as_str()).unwrap_or("");
                        if tname.is_empty() || !is_tool_allowed_by_config(cfg, tname) {
                            continue;
                        }
                        let desc = t.get("description").and_then(|v| v.as_str()).unwrap_or("");
                        if !q.is_empty()
                            && !tname.to_ascii_lowercase().contains(&q)
                            && !desc.to_ascii_lowercase().contains(&q)
                            && !sname.to_ascii_lowercase().contains(&q)
                        {
                            continue;
                        }
                        let key = format!("{sname}/{tname}");
                        let sess_ok = approved_ext_tools
                            .iter()
                            .any(|x| x.eq_ignore_ascii_case(&key));
                        let pol = effective_tool_policy(cfg, tname, sess_ok);
                        if pol == "deny" {
                            continue;
                        }
                        matched.push(ExternalToolInfo {
                            server: sname.clone(),
                            name: tname.to_string(),
                            description: desc.to_string(),
                            input_schema: t.get("inputSchema").cloned().unwrap_or_else(|| json!({})),
                            policy: pol.to_string(),
                        });
                    }
                    total_matched += matched.len();
                    out.push_str(&format!(
                        "## {sname} ({} tool(s), default policy: {})\n",
                        matched.len(),
                        cfg.policy
                    ));
                    for info in matched {
                        let short_desc: String = info.description.chars().take(180).collect();
                        out.push_str(&format!(
                            "- {}/{} [{}]: {}\n",
                            info.server, info.name, info.policy, short_desc
                        ));
                        if include_schema {
                            out.push_str(&format!(
                                "  schema: {}\n",
                                serde_json::to_string(&info.input_schema).unwrap_or_default()
                            ));
                        }
                    }
                    out.push('\n');
                }
                Err(e) => {
                    out.push_str(&format!("## {sname} [error: {e}]\n\n"));
                }
            }
        }

        if total_matched == 0 && !q.is_empty() {
            out.push_str(&format!("No external tools matched query '{query}'."));
        } else if !include_schema && total_matched > 0 {
            out.push_str("Tip: call ext_search with include_schema=true (and a server/query filter) to inspect exact input schemas before calling ext_call.");
        }
        Ok(out.trim_end().to_string())
    }

    pub async fn call_tool(
        &self,
        project_root: &Path,
        server_name: &str,
        tool_name: &str,
        arguments: Value,
        budget: Duration,
    ) -> Result<String> {
        let servers = current_mcp_servers();
        let cfg = servers
            .get(server_name)
            .ok_or_else(|| anyhow::anyhow!("Unknown external MCP server '{server_name}'"))?;
        if !cfg.enabled {
            bail!("External MCP server '{server_name}' is disabled");
        }
        if !is_tool_allowed_by_config(cfg, tool_name) {
            bail!("External tool '{server_name}/{tool_name}' is blocked by server allow/deny rules");
        }
        let timeout = Duration::from_millis(cfg.timeout_ms.clamp(1000, 30_000)).min(budget);
        let result = self
            .call_upstream(
                server_name,
                cfg,
                project_root,
                "tools/call",
                json!({
                    "name": tool_name,
                    "arguments": arguments
                }),
                timeout,
            )
            .await?;
        flatten_mcp_call_result(&result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pattern_matching_and_policy_work() {
        assert!(tool_pattern_matches("*", "anything"));
        assert!(tool_pattern_matches("read_*", "read_page"));
        assert!(!tool_pattern_matches("read_*", "write_page"));
        assert!(tool_pattern_matches("*_get", "item_get"));
        assert!(tool_pattern_matches("Exact", "exact"));

        let cfg = ExternalMcpServerConfig {
            enabled: true,
            command: "node".into(),
            args: vec![],
            env: HashMap::new(),
            cwd: String::new(),
            url: String::new(),
            headers: HashMap::new(),
            policy: "ask".into(),
            allow_tools: vec!["read_*".into(), "write_*".into()],
            deny_tools: vec!["write_secret".into()],
            auto_tools: vec!["read_doc".into()],
            timeout_ms: 5000,
        };
        assert_eq!(effective_tool_policy(&cfg, "read_doc", false), "auto");
        assert_eq!(effective_tool_policy(&cfg, "write_doc", false), "ask");
        assert_eq!(effective_tool_policy(&cfg, "write_doc", true), "auto");
        assert_eq!(effective_tool_policy(&cfg, "write_secret", true), "deny");
        assert_eq!(effective_tool_policy(&cfg, "delete_all", true), "deny");
    }

    #[test]
    fn flatten_result_combines_blocks_and_propagates_error() {
        let ok = json!({
            "content": [
                { "type": "text", "text": "part1" },
                { "type": "image", "mimeType": "image/png", "data": "abcd" }
            ],
            "isError": false
        });
        let txt = flatten_mcp_call_result(&ok).unwrap();
        assert!(txt.contains("part1") && txt.contains("image/png"));

        let err = json!({
            "content": [{ "type": "text", "text": "boom" }],
            "isError": true
        });
        assert!(flatten_mcp_call_result(&err).is_err());
    }
}
