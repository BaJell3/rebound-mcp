//! External MCP gateway hub with progressive discovery (`ext_search` / `ext_call`).
//! Connects lazily to user-configured stdio or Streamable HTTP MCP servers defined under
//! `"mcpServers"` in `~/.easy-mcp/config.json`, enforces allow/deny/ask policies, and flattens
//! upstream responses into a single text block for universal web AI compatibility.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use serde_json::{json, Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

use crate::config::{
    captures_dir, current_mcp_servers_for_project, display_path, expand_env_vars,
    normalize_project_key, user_home, ExternalMcpServerConfig, APP_VERSION,
};
use crate::platform::resolve_command;

const PROTOCOL_VERSION: &str = "2025-06-18";

#[derive(Debug, Clone)]
pub struct ExternalToolInfo {
    pub server: String,
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub policy: String, // effective: auto | ask | deny
}

#[derive(Debug, Clone)]
pub struct DiscoveredMcpServer {
    pub name: String,
    pub harness: String,
    pub source_path: String,
    pub project_match: bool,
    pub config: ExternalMcpServerConfig,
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

enum UpstreamCallError {
    Rpc(String),
    Transport(anyhow::Error),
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
        let mut cmd = build_stdio_command(&program, &cfg.args);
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
            .map_err(|e| match e {
                UpstreamCallError::Rpc(m) => anyhow::anyhow!("{m}"),
                UpstreamCallError::Transport(err) => err,
            })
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

    async fn request(&mut self, method: &str, params: Value, timeout: Duration) -> std::result::Result<Value, UpstreamCallError> {
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        let line = format!("{}\n", msg);
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| UpstreamCallError::Transport(e.into()))?;
        self.stdin
            .flush()
            .await
            .map_err(|e| UpstreamCallError::Transport(e.into()))?;

        let read_fut = async {
            let mut buf = String::new();
            loop {
                buf.clear();
                let n = self
                    .stdout
                    .read_line(&mut buf)
                    .await
                    .map_err(|e| UpstreamCallError::Transport(e.into()))?;
                if n == 0 {
                    return Err(UpstreamCallError::Transport(anyhow::anyhow!(
                        "External MCP stdio server closed stdout unexpectedly"
                    )));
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
                    return Err(UpstreamCallError::Rpc(emsg.to_string()));
                }
                return Ok(val.get("result").cloned().unwrap_or_else(|| json!({})));
            }
        };
        tokio::time::timeout(timeout, read_fut)
            .await
            .map_err(|_| {
                UpstreamCallError::Transport(anyhow::anyhow!(
                    "External MCP request '{method}' timed out"
                ))
            })?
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

async fn http_notify(
    http: &reqwest::Client,
    cfg: &ExternalMcpServerConfig,
    st: &HttpClientState,
    method: &str,
    params: Value,
    timeout: Duration,
) {
    let body = json!({
        "jsonrpc": "2.0",
        "method": method,
        "params": params
    });
    let mut req = http
        .post(expand_env_vars(cfg.url.trim()))
        .timeout(timeout.min(Duration::from_secs(3)))
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .json(&body);
    if let Some(ref sid) = st.session_id {
        req = req.header("Mcp-Session-Id", sid);
    }
    for (k, v) in &cfg.headers {
        req = req.header(k, expand_env_vars(v));
    }
    let _ = req.send().await;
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

#[derive(Debug, Clone)]
pub struct ExternalCallOutput {
    pub text: String,
    pub images: Vec<(String, String)>,
}

const MAX_SAVED_CAPTURES: usize = 40;
const MAX_CAPTURE_BYTES: usize = 16 * 1024 * 1024;
const MAX_OCR_CHARS: usize = 8000;
#[cfg(any(not(target_os = "windows"), test))]
const MAX_OCR_LINES: usize = 120;

/// Minimal RFC 4648 base64 decoder (ignores ASCII whitespace; supports standard and URL-safe alphabets).
pub fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for &b in input.as_bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return None,
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Some(out)
}

/// Extracts `(width, height)` from PNG, JPEG, GIF, or WebP headers without external decoders.
pub fn image_dimensions_from_bytes(bytes: &[u8]) -> Option<(u32, u32)> {
    // PNG: 8-byte signature + IHDR chunk (width at 16..20, height at 20..24)
    if bytes.len() >= 24 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    // GIF: GIF87a / GIF89a (little-endian u16 at 6..10)
    if bytes.len() >= 10 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        let w = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
        let h = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    // JPEG: scan SOF0..SOF3 markers
    if bytes.len() >= 4 && bytes[0] == 0xff && bytes[1] == 0xd8 {
        let mut i = 2usize;
        while i + 9 < bytes.len() {
            if bytes[i] != 0xff {
                i += 1;
                continue;
            }
            while i < bytes.len() && bytes[i] == 0xff {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            let marker = bytes[i];
            i += 1;
            if matches!(marker, 0xd8 | 0xd9 | 0x01 | 0xd0..=0xd7) {
                continue;
            }
            if i + 2 > bytes.len() {
                break;
            }
            let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
            if seg_len < 2 || i + seg_len > bytes.len() {
                break;
            }
            if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf)
                && seg_len >= 7
            {
                let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
                let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
                if w > 0 && h > 0 {
                    return Some((w, h));
                }
            }
            i += seg_len;
        }
    }
    // WebP (VP8X / VP8 / VP8L)
    if bytes.len() >= 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        if &bytes[12..16] == b"VP8X" {
            let w = 1 + (bytes[24] as u32 | ((bytes[25] as u32) << 8) | ((bytes[26] as u32) << 16));
            let h = 1 + (bytes[27] as u32 | ((bytes[28] as u32) << 8) | ((bytes[29] as u32) << 16));
            return Some((w, h));
        }
    }
    None
}

fn mime_to_ext(mime: &str) -> &'static str {
    let low = mime.to_ascii_lowercase();
    if low.contains("jpeg") || low.contains("jpg") {
        "jpg"
    } else if low.contains("webp") {
        "webp"
    } else if low.contains("gif") {
        "gif"
    } else {
        "png"
    }
}

fn sanitize_slug(s: &str) -> String {
    let mut out: String = s
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .take(32)
        .collect();
    if out.is_empty() {
        out.push_str("ext");
    }
    out
}

fn save_external_capture(
    dir: &Path,
    server_name: &str,
    tool_name: &str,
    mime: &str,
    bytes: &[u8],
    index: usize,
) -> Option<PathBuf> {
    if bytes.is_empty() || bytes.len() > MAX_CAPTURE_BYTES {
        return None;
    }
    fs::create_dir_all(dir).ok()?;
    let ts = chrono::Utc::now().format("%Y%m%d-%H%M%S-%3f");
    let srv = sanitize_slug(server_name);
    let tl = sanitize_slug(tool_name);
    let ext = mime_to_ext(mime);
    let path = dir.join(format!("{ts}-{srv}-{tl}-{index}.{ext}"));
    fs::write(&path, bytes).ok()?;

    // Keep capture folder bounded (newest MAX_SAVED_CAPTURES files kept)
    if let Ok(rd) = fs::read_dir(dir) {
        let mut entries: Vec<(std::time::SystemTime, PathBuf)> = rd
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                if !p.is_file() {
                    return None;
                }
                let mt = e
                    .metadata()
                    .and_then(|m| m.modified())
                    .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
                Some((mt, p))
            })
            .collect();
        if entries.len() > MAX_SAVED_CAPTURES {
            entries.sort_by_key(|(mt, _)| *mt);
            let remove_count = entries.len() - MAX_SAVED_CAPTURES;
            for (_, old_p) in entries.into_iter().take(remove_count) {
                let _ = fs::remove_file(old_p);
            }
        }
    }
    Some(path)
}

/// Reports the name of the local OS OCR engine available on this machine (or empty string if none).
pub fn local_ocr_engine_name() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        if resolve_command("powershell.exe", &[]).is_some() {
            return "Windows WinRT OCR";
        }
        if resolve_command("tesseract", &[]).is_some() {
            return "tesseract";
        }
        ""
    }
    #[cfg(not(target_os = "windows"))]
    {
        if resolve_command("tesseract", &[]).is_some() {
            return "tesseract";
        }
        ""
    }
}

#[cfg(any(not(target_os = "windows"), test))]
fn parse_tesseract_tsv(tsv: &str) -> String {
    let mut lines_map: Vec<((i32, i32, i32, i32), Vec<(i32, i32, String)>)> = Vec::new();
    for raw_line in tsv.lines().skip(1) {
        let cols: Vec<&str> = raw_line.split('\t').collect();
        if cols.len() < 12 {
            continue;
        }
        let text = cols[11].trim();
        if text.is_empty() {
            continue;
        }
        let page = cols[1].parse::<i32>().unwrap_or(0);
        let block = cols[2].parse::<i32>().unwrap_or(0);
        let par = cols[3].parse::<i32>().unwrap_or(0);
        let line = cols[4].parse::<i32>().unwrap_or(0);
        let left = cols[6].parse::<i32>().unwrap_or(0);
        let top = cols[7].parse::<i32>().unwrap_or(0);
        let width = cols[8].parse::<i32>().unwrap_or(0);
        let height = cols[9].parse::<i32>().unwrap_or(0);
        let cx = left + width / 2;
        let cy = top + height / 2;
        let key = (page, block, par, line);
        if let Some((_, words)) = lines_map.iter_mut().find(|(k, _)| *k == key) {
            words.push((cx, cy, text.to_string()));
        } else {
            lines_map.push((key, vec![(cx, cy, text.to_string())]));
        }
    }
    let mut out_lines = Vec::new();
    for (_, words) in lines_map.into_iter().take(MAX_OCR_LINES) {
        if let Some((first_x, first_y, _)) = words.first() {
            let text = words
                .iter()
                .map(|(_, _, w)| w.as_str())
                .collect::<Vec<_>>()
                .join(" ");
            out_lines.push(format!("[{first_x},{first_y}] {text}"));
        }
    }
    let mut joined = out_lines.join("\n");
    if joined.len() > MAX_OCR_CHARS {
        let cut = joined.floor_char_boundary(MAX_OCR_CHARS);
        joined.truncate(cut);
        joined.push_str("\n... [OCR truncated]");
    }
    joined
}

/// Runs fast local OS OCR on a saved capture, returning clickable `[x,y] line` annotations.
async fn run_local_ocr(image_path: &Path, budget: Duration) -> Option<(&'static str, String)> {
    let timeout = budget.min(Duration::from_millis(3500));
    if timeout < Duration::from_millis(300) {
        return None;
    }

    #[cfg(target_os = "windows")]
    {
        let script = r#"$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Runtime.WindowsRuntime; $asTask=([System.WindowsRuntimeSystemExtensions].GetMethods()|Where-Object{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'})[0]; function Await($op,$t){$m=$asTask.MakeGenericMethod($t);$tk=$m.Invoke($null,@($op));$tk.Wait(-1)|Out-Null;$tk.Result}; [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]|Out-Null; [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]|Out-Null; [Windows.Media.Ocr.OcrEngine,Windows.Media.Ocr,ContentType=WindowsRuntime]|Out-Null; $f=Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:REBOUND_OCR_PATH)) ([Windows.Storage.StorageFile]); $s=Await ($f.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream]); $d=Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($s)) ([Windows.Graphics.Imaging.BitmapDecoder]); $sb=Await ($d.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap]); $e=[Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages(); if($null -eq $e){exit 0}; $r=Await ($e.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult]); $n=0; foreach($l in $r.Lines){if($n -ge 120){break}; $w=$l.Words|Select-Object -First 1; if($w){$cx=[int]($w.BoundingRect.X+$w.BoundingRect.Width/2); $cy=[int]($w.BoundingRect.Y+$w.BoundingRect.Height/2); Write-Output ('['+$cx+','+$cy+'] '+$l.Text); $n++}}"#;
        let mut cmd = Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", script])
            .env("REBOUND_OCR_PATH", image_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        cmd.creation_flags(0x08000000);
        if let Ok(Ok(out)) = tokio::time::timeout(timeout, cmd.output()).await {
            if out.status.success() {
                let mut txt = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !txt.is_empty() {
                    if txt.len() > MAX_OCR_CHARS {
                        let cut = txt.floor_char_boundary(MAX_OCR_CHARS);
                        txt.truncate(cut);
                        txt.push_str("\n... [OCR truncated]");
                    }
                    return Some(("Windows WinRT OCR", txt));
                }
            }
        }
        None
    }

    #[cfg(not(target_os = "windows"))]
    {
        let tess = resolve_command("tesseract", &[])?;
        let mut cmd = Command::new(tess);
        cmd.arg(image_path)
            .args(["stdout", "--psm", "6", "tsv"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if let Ok(Ok(out)) = tokio::time::timeout(timeout, cmd.output()).await {
            if out.status.success() {
                let raw = String::from_utf8_lossy(&out.stdout);
                let txt = parse_tesseract_tsv(&raw);
                if !txt.is_empty() {
                    return Some(("tesseract", txt));
                }
            }
        }
        None
    }
}

pub async fn process_mcp_call_result(
    result: &Value,
    server_name: &str,
    tool_name: &str,
    capture_root: &Path,
    ocr_images: bool,
    pass_images: bool,
    budget: Duration,
) -> Result<ExternalCallOutput> {
    let is_error = result.get("isError").and_then(|v| v.as_bool()).unwrap_or(false);
    let mut parts: Vec<String> = Vec::new();
    let mut images: Vec<(String, String)> = Vec::new();
    let mut img_idx = 0usize;
    let started = std::time::Instant::now();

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
                    img_idx += 1;
                    let mime = item.get("mimeType").and_then(|v| v.as_str()).unwrap_or("image/png");
                    let data = item.get("data").and_then(|v| v.as_str()).unwrap_or("");
                    if pass_images && !data.is_empty() {
                        images.push((mime.to_string(), data.to_string()));
                    }
                    if let Some(bytes) = decode_base64(data) {
                        let dims = image_dimensions_from_bytes(&bytes)
                            .map(|(w, h)| format!(" {w}x{h}"))
                            .unwrap_or_default();
                        if let Some(saved_path) =
                            save_external_capture(capture_root, server_name, tool_name, mime, &bytes, img_idx)
                        {
                            let mut block = format!(
                                "[image {mime}{dims}, {} bytes, saved: {}]",
                                bytes.len(),
                                display_path(&saved_path)
                            );
                            if ocr_images && img_idx <= 2 {
                                let rem = budget.saturating_sub(started.elapsed());
                                if let Some((engine, ocr_txt)) = run_local_ocr(&saved_path, rem).await {
                                    block.push_str(&format!(
                                        "\n[local OCR ({engine}) -- center pixel coordinates (x,y) in image space:]\n{ocr_txt}"
                                    ));
                                }
                            }
                            parts.push(block);
                        } else {
                            parts.push(format!("[image {mime}{dims}, {} bytes]", bytes.len()));
                        }
                    } else {
                        parts.push(format!("[image {mime}, {} base64 chars]", data.len()));
                    }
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
    Ok(ExternalCallOutput { text: joined, images })
}

#[allow(dead_code)]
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
                http_notify(
                    &self.http,
                    cfg,
                    &st,
                    "notifications/initialized",
                    json!({}),
                    timeout,
                )
                .await;
                st.initialized = true;
            }
            return http_rpc(&self.http, cfg, &mut st, method, params, timeout).await;
        }

        if cfg.command.trim().is_empty() {
            bail!("External MCP server '{server_name}' has neither 'command' nor 'url'");
        }

        // Stdio transport: reconnect once ONLY on transport failure (EOF/timeout/broken pipe),
        // never on a normal JSON-RPC application error (which would double-execute side effects).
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
                Err(UpstreamCallError::Rpc(msg)) => bail!("{msg}"),
                Err(UpstreamCallError::Transport(e)) => {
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

    pub async fn test_server(
        &self,
        server_name: &str,
        cfg: &ExternalMcpServerConfig,
        project_root: &Path,
        timeout: Duration,
    ) -> Result<Vec<Value>> {
        self.list_server_tools(server_name, cfg, project_root, timeout, true)
            .await
    }

    pub async fn search_tools(
        &self,
        project_root: &Path,
        server_filter: Option<&str>,
        query: &str,
        include_schema: bool,
        refresh: bool,
        approved_ext_tools: &[String],
        approved_ext_servers: &HashMap<String, ExternalMcpServerConfig>,
        discovered_servers: &[DiscoveredMcpServer],
        budget: Duration,
    ) -> Result<String> {
        let mut servers = (*current_mcp_servers_for_project(project_root)).clone();
        for (k, v) in approved_ext_servers {
            servers.entry(k.clone()).or_insert_with(|| v.clone());
        }
        let unconfigured_discovered: Vec<&DiscoveredMcpServer> = discovered_servers
            .iter()
            .filter(|d| !servers.contains_key(&d.name))
            .collect();

        if servers.is_empty() && unconfigured_discovered.is_empty() {
            return Ok(
                "No external MCP servers configured or discovered on this machine. Configure them in Settings -> External MCP Servers or ~/.easy-mcp/config.json."
                    .to_string(),
            );
        }

        let q = query.trim().to_ascii_lowercase();
        let mut names: Vec<String> = servers.keys().cloned().collect();
        names.sort();

        if let Some(sf) = server_filter.map(str::trim).filter(|s| !s.is_empty()) {
            if !servers.contains_key(sf) {
                let mut all_names = names.clone();
                for d in &unconfigured_discovered {
                    all_names.push(format!("{} [discovered]", d.name));
                }
                bail!(
                    "Unknown external MCP server '{sf}' (available: {})",
                    all_names.join(", ")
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

        if server_filter.map(str::trim).unwrap_or("").is_empty() && !unconfigured_discovered.is_empty() {
            let matching_disc: Vec<&&DiscoveredMcpServer> = unconfigured_discovered
                .iter()
                .filter(|d| {
                    q.is_empty()
                        || d.name.to_ascii_lowercase().contains(&q)
                        || d.harness.to_ascii_lowercase().contains(&q)
                })
                .collect();
            if !matching_disc.is_empty() {
                out.push_str("## Discovered on this machine (approval required before connecting)\n");
                for d in matching_disc {
                    let transport = if !d.config.url.trim().is_empty() { "http" } else { "stdio" };
                    let tag = if d.project_match { ", project match" } else { "" };
                    out.push_str(&format!(
                        "- {} [{}{}, {}]: call ext_search(server=\"{}\") or request_access(kind=\"ext_server\", target=\"{}\", reason=\"...\") to ask user approval.\n",
                        d.name, d.harness, tag, transport, d.name, d.name
                    ));
                    total_matched += 1;
                }
                out.push('\n');
            }
        }

        if total_matched == 0 && !q.is_empty() {
            out.push_str(&format!("No external tools matched query '{query}'."));
        } else if !include_schema && total_matched > 0 {
            out.push_str("Tip: call ext_search with include_schema=true (and a server/query filter) to inspect exact input schemas before calling ext_call.");
        }
        Ok(out.trim_end().to_string())
    }

    pub async fn call_tool_with_options(
        &self,
        project_root: &Path,
        server_name: &str,
        cfg: &ExternalMcpServerConfig,
        tool_name: &str,
        arguments: Value,
        budget: Duration,
        ocr_images: bool,
        pass_images: bool,
    ) -> Result<ExternalCallOutput> {
        if !cfg.enabled {
            bail!("External MCP server '{server_name}' is disabled");
        }
        if !is_tool_allowed_by_config(cfg, tool_name) {
            bail!("External tool '{server_name}/{tool_name}' is blocked by server allow/deny rules");
        }
        let started = std::time::Instant::now();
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
        let rem = budget.saturating_sub(started.elapsed());
        process_mcp_call_result(
            &result,
            server_name,
            tool_name,
            &captures_dir(),
            ocr_images,
            pass_images,
            rem,
        )
        .await
    }

    #[allow(dead_code)]
    pub async fn call_tool_with_config(
        &self,
        project_root: &Path,
        server_name: &str,
        cfg: &ExternalMcpServerConfig,
        tool_name: &str,
        arguments: Value,
        budget: Duration,
    ) -> Result<String> {
        self.call_tool_with_options(
            project_root,
            server_name,
            cfg,
            tool_name,
            arguments,
            budget,
            true,
            false,
        )
        .await
        .map(|o| o.text)
    }

    #[allow(dead_code)]
    pub async fn call_tool(
        &self,
        project_root: &Path,
        server_name: &str,
        tool_name: &str,
        arguments: Value,
        budget: Duration,
    ) -> Result<String> {
        let servers = current_mcp_servers_for_project(project_root);
        let cfg = servers
            .get(server_name)
            .ok_or_else(|| anyhow::anyhow!("Unknown external MCP server '{server_name}'"))?;
        self.call_tool_with_config(project_root, server_name, cfg, tool_name, arguments, budget)
            .await
    }
}

fn is_valid_server_name(name: &str) -> bool {
    let t = name.trim();
    !t.is_empty()
        && t.len() <= 80
        && t.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

fn is_self_mcp_server(name: &str, cfg: &ExternalMcpServerConfig) -> bool {
    let nl = name.to_ascii_lowercase();
    if nl.contains("rebound-mcp") || nl.contains("easy-mcp") {
        return true;
    }
    let cl = cfg.command.to_ascii_lowercase();
    if cl.contains("easy-mcp") || cl.contains("rebound-mcp") {
        return true;
    }
    if cfg.args.iter().any(|a| {
        let al = a.to_ascii_lowercase();
        al.contains("easy-mcp") || al.contains("rebound-mcp")
    }) {
        return true;
    }
    let ul = cfg.url.to_ascii_lowercase();
    if !ul.is_empty()
        && (ul.contains("rebound-mcp")
            || ul.contains("easy-mcp")
            || ((ul.contains("127.0.0.1") || ul.contains("localhost"))
                && (ul.contains(":9494/") || ul.contains(":950") || ul.contains(":951"))))
    {
        return true;
    }
    false
}

fn parse_string_map(v: Option<&Value>) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Some(obj) = v.and_then(|x| x.as_object()) else {
        return out;
    };
    for (k, val) in obj {
        if let Some(s) = val.as_str() {
            out.insert(k.clone(), s.to_string());
        } else if val.is_number() || val.is_boolean() {
            out.insert(k.clone(), val.to_string());
        }
    }
    out
}

fn parse_string_vec(v: Option<&Value>) -> Vec<String> {
    v.and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|i| i.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// Parses a single server object from any harness format (Claude, Cursor, VS Code, Windsurf,
/// Gemini CLI, OpenCode, Zed, Cline, Roo Code).
pub fn parse_single_server_entry(val: &Value) -> Option<ExternalMcpServerConfig> {
    let obj = val.as_object()?;
    if obj.get("disabled").and_then(|v| v.as_bool()) == Some(true) {
        return None;
    }

    let mut command = String::new();
    let mut args = parse_string_vec(obj.get("args"));

    // Standard: command: "npx", args: [...]
    // OpenCode: command: ["npx", "-y", "..."]
    // Zed: command: { path: "...", args: [...], env: {...} }
    let mut extra_env = HashMap::new();
    match obj.get("command") {
        Some(Value::String(s)) => command = s.trim().to_string(),
        Some(Value::Array(arr)) => {
            let parts: Vec<String> = arr
                .iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect();
            if let Some((first, rest)) = parts.split_first() {
                command = first.trim().to_string();
                if args.is_empty() {
                    args = rest.to_vec();
                }
            }
        }
        Some(Value::Object(cmd_obj)) => {
            if let Some(p) = cmd_obj.get("path").and_then(|v| v.as_str()) {
                command = p.trim().to_string();
            }
            if args.is_empty() {
                args = parse_string_vec(cmd_obj.get("args"));
            }
            extra_env = parse_string_map(cmd_obj.get("env"));
        }
        _ => {}
    }

    let url = obj
        .get("url")
        .or_else(|| obj.get("serverUrl"))
        .or_else(|| obj.get("httpUrl"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    if command.is_empty() && url.is_empty() {
        return None;
    }

    let mut env = parse_string_map(obj.get("env").or_else(|| obj.get("environment")));
    for (k, v) in extra_env {
        env.entry(k).or_insert(v);
    }
    let headers = parse_string_map(obj.get("headers").or_else(|| obj.get("httpHeaders")));
    let cwd = obj
        .get("cwd")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let enabled = obj.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    let policy = obj
        .get("policy")
        .and_then(|v| v.as_str())
        .map(|s| match s.trim().to_ascii_lowercase().as_str() {
            "auto" => "auto".to_string(),
            "deny" => "deny".to_string(),
            _ => "ask".to_string(),
        })
        .unwrap_or_else(|| "ask".to_string());
    let timeout_ms = obj
        .get("timeoutMs")
        .or_else(|| obj.get("timeout"))
        .and_then(|v| v.as_u64())
        .map(|t| if t > 0 && t <= 120 { t * 1000 } else { t })
        .unwrap_or(10_000)
        .clamp(1000, 60_000);

    Some(ExternalMcpServerConfig {
        enabled,
        command,
        args,
        env,
        cwd,
        url,
        headers,
        policy,
        allow_tools: parse_string_vec(obj.get("allowTools")),
        deny_tools: parse_string_vec(obj.get("denyTools")),
        auto_tools: parse_string_vec(obj.get("autoTools").or_else(|| obj.get("alwaysAllow"))),
        timeout_ms,
    })
}

fn extract_map_from_object(
    obj: &Map<String, Value>,
    out: &mut Vec<(String, ExternalMcpServerConfig)>,
) {
    for (name, entry) in obj {
        if !is_valid_server_name(name) {
            continue;
        }
        if let Some(cfg) = parse_single_server_entry(entry) {
            if !is_self_mcp_server(name, &cfg) {
                out.push((name.clone(), cfg));
            }
        }
    }
}

/// Parses a JSON snippet pasted by a user or read from any harness file.
/// Supports `{ "mcpServers": {...} }`, `{ "servers": {...} }`, `{ "mcp": {...} }`,
/// `{ "context_servers": {...} }`, or a bare `{ "<name>": { "command": ... } }` map.
pub fn parse_mcp_json_snippet(raw: &str) -> Result<Vec<(String, ExternalMcpServerConfig)>> {
    let val: Value = serde_json::from_str(raw.trim()).context("Invalid JSON")?;
    let Some(root) = val.as_object() else {
        bail!("Expected a JSON object");
    };
    let mut out = Vec::new();
    let mut found_container = false;
    for container_key in ["mcpServers", "servers", "mcp", "context_servers"] {
        if let Some(sub) = root.get(container_key).and_then(|v| v.as_object()) {
            found_container = true;
            if container_key == "mcp" {
                if let Some(inner) = sub.get("servers").and_then(|v| v.as_object()) {
                    extract_map_from_object(inner, &mut out);
                    continue;
                }
            }
            extract_map_from_object(sub, &mut out);
        }
    }
    if !found_container {
        extract_map_from_object(root, &mut out);
    }
    Ok(out)
}

fn unquote_toml(raw: &str) -> String {
    let t = raw.trim();
    if t.len() >= 2 && ((t.starts_with('"') && t.ends_with('"')) || (t.starts_with('\'') && t.ends_with('\''))) {
        let inner = &t[1..t.len() - 1];
        if t.starts_with('"') {
            return inner
                .replace("\\\"", "\"")
                .replace("\\\\", "\\");
        }
        return inner.to_string();
    }
    t.to_string()
}

fn parse_toml_string_array(raw: &str) -> Vec<String> {
    let t = raw.trim();
    let inner = t
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or("");
    let mut items = Vec::new();
    let mut cur = String::new();
    let mut in_quote: Option<char> = None;
    let mut escape = false;
    for ch in inner.chars() {
        if escape {
            cur.push(ch);
            escape = false;
            continue;
        }
        if let Some(q) = in_quote {
            if q == '"' && ch == '\\' {
                escape = true;
            } else if ch == q {
                in_quote = None;
            } else {
                cur.push(ch);
            }
        } else if ch == '"' || ch == '\'' {
            in_quote = Some(ch);
        } else if ch == ',' {
            let trimmed = cur.trim();
            if !trimmed.is_empty() {
                items.push(trimmed.to_string());
            }
            cur.clear();
        } else if !ch.is_whitespace() {
            cur.push(ch);
        }
    }
    let trimmed = cur.trim();
    if !trimmed.is_empty() {
        items.push(trimmed.to_string());
    }
    items
}

fn strip_toml_comment(raw: &str) -> &str {
    let mut in_quote: Option<char> = None;
    let mut escape = false;
    for (idx, ch) in raw.char_indices() {
        if escape {
            escape = false;
            continue;
        }
        if let Some(q) = in_quote {
            if q == '"' && ch == '\\' {
                escape = true;
            } else if ch == q {
                in_quote = None;
            }
        } else if ch == '"' || ch == '\'' {
            in_quote = Some(ch);
        } else if ch == '#' {
            return raw[..idx].trim();
        }
    }
    raw.trim()
}

/// Lightweight parser for OpenAI Codex CLI `config.toml` `[mcp_servers.<name>]` sections.
pub fn parse_codex_toml_servers(raw: &str) -> Vec<(String, ExternalMcpServerConfig)> {
    let mut map: HashMap<String, ExternalMcpServerConfig> = HashMap::new();
    let mut cur_server: Option<String> = None;
    let mut cur_sub: Option<String> = None; // "env" | "http_headers"

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            let header = trimmed[1..trimmed.len() - 1].trim();
            cur_server = None;
            cur_sub = None;
            if let Some(rest) = header.strip_prefix("mcp_servers.") {
                let parts: Vec<&str> = rest.split('.').collect();
                let sname = unquote_toml(parts[0]);
                if is_valid_server_name(&sname) {
                    map.entry(sname.clone()).or_insert_with(|| ExternalMcpServerConfig {
                        enabled: true,
                        command: String::new(),
                        args: Vec::new(),
                        env: HashMap::new(),
                        cwd: String::new(),
                        url: String::new(),
                        headers: HashMap::new(),
                        policy: "ask".to_string(),
                        allow_tools: Vec::new(),
                        deny_tools: Vec::new(),
                        auto_tools: Vec::new(),
                        timeout_ms: 10_000,
                    });
                    cur_server = Some(sname);
                    if parts.len() >= 2 {
                        cur_sub = Some(parts[1].trim().to_string());
                    }
                }
            }
            continue;
        }
        let Some(ref sname) = cur_server else {
            continue;
        };
        let Some((k_raw, v_raw)) = trimmed.split_once('=') else {
            continue;
        };
        let k = unquote_toml(k_raw);
        let v_clean = strip_toml_comment(v_raw);
        let Some(cfg) = map.get_mut(sname) else {
            continue;
        };
        match cur_sub.as_deref() {
            Some("env") => {
                cfg.env.insert(k, unquote_toml(v_clean));
            }
            Some("http_headers") | Some("headers") => {
                cfg.headers.insert(k, unquote_toml(v_clean));
            }
            None => match k.as_str() {
                "command" => cfg.command = unquote_toml(v_clean),
                "args" => cfg.args = parse_toml_string_array(v_clean),
                "url" => cfg.url = unquote_toml(v_clean),
                "cwd" => cfg.cwd = unquote_toml(v_clean),
                "enabled" => cfg.enabled = v_clean != "false",
                _ => {}
            },
            _ => {}
        }
    }

    let mut out: Vec<(String, ExternalMcpServerConfig)> = map
        .into_iter()
        .filter(|(name, cfg)| {
            (!cfg.command.is_empty() || !cfg.url.is_empty()) && !is_self_mcp_server(name, cfg)
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn unquote_yaml(raw: &str) -> String {
    let t = raw.trim();
    if t.len() >= 2 && ((t.starts_with('"') && t.ends_with('"')) || (t.starts_with('\'') && t.ends_with('\''))) {
        let inner = &t[1..t.len() - 1];
        if t.starts_with('"') {
            return inner.replace("\\\"", "\"").replace("\\\\", "\\");
        }
        return inner.replace("''", "'");
    }
    t.to_string()
}

/// Lightweight parser for YAML `mcp_servers:` / `mcpServers:` blocks (e.g. Hermes `config.yaml`).
pub fn parse_yaml_mcp_servers(raw: &str) -> Vec<(String, ExternalMcpServerConfig)> {
    let mut map: HashMap<String, ExternalMcpServerConfig> = HashMap::new();
    let mut in_mcp_block = false;
    let mut mcp_indent = 0usize;
    let mut cur_server: Option<(String, usize)> = None;
    let mut cur_field: Option<(String, usize)> = None; // "args" | "env" | "headers"

    for raw_line in raw.lines() {
        let clean = strip_toml_comment(raw_line);
        if clean.is_empty() {
            continue;
        }
        let indent = raw_line.chars().take_while(|c| *c == ' ').count();
        let trimmed = clean.trim();

        if !in_mcp_block {
            if trimmed == "mcp_servers:" || trimmed == "mcpServers:" {
                in_mcp_block = true;
                mcp_indent = indent;
                cur_server = None;
                cur_field = None;
            }
            continue;
        }

        if indent <= mcp_indent {
            in_mcp_block = false;
            cur_server = None;
            cur_field = None;
            if trimmed == "mcp_servers:" || trimmed == "mcpServers:" {
                in_mcp_block = true;
                mcp_indent = indent;
            }
            continue;
        }

        if let Some((_, srv_indent)) = &cur_server {
            if indent <= *srv_indent {
                cur_server = None;
                cur_field = None;
            }
        }
        if let Some((_, f_indent)) = &cur_field {
            if indent <= *f_indent && !trimmed.starts_with("- ") {
                cur_field = None;
            }
        }

        if cur_server.is_none() {
            if let Some(name_part) = trimmed.strip_suffix(':') {
                let sname = unquote_yaml(name_part);
                if is_valid_server_name(&sname) {
                    map.entry(sname.clone()).or_insert_with(|| ExternalMcpServerConfig {
                        enabled: true,
                        command: String::new(),
                        args: Vec::new(),
                        env: HashMap::new(),
                        cwd: String::new(),
                        url: String::new(),
                        headers: HashMap::new(),
                        policy: "ask".to_string(),
                        allow_tools: Vec::new(),
                        deny_tools: Vec::new(),
                        auto_tools: Vec::new(),
                        timeout_ms: 10_000,
                    });
                    cur_server = Some((sname, indent));
                }
            }
            continue;
        }

        let sname = cur_server.as_ref().unwrap().0.clone();
        let Some(cfg) = map.get_mut(&sname) else {
            continue;
        };

        if let Some((ref fld, _)) = cur_field {
            if fld == "args" {
                if let Some(item) = trimmed.strip_prefix("- ") {
                    cfg.args.push(unquote_yaml(item));
                    continue;
                }
            } else if fld == "env" || fld == "headers" {
                if let Some((k_raw, v_raw)) = trimmed.split_once(':') {
                    let k = unquote_yaml(k_raw);
                    let v = unquote_yaml(v_raw);
                    if !k.is_empty() {
                        if fld == "env" {
                            cfg.env.insert(k, v);
                        } else {
                            cfg.headers.insert(k, v);
                        }
                    }
                    continue;
                }
            }
        }

        if let Some((k_raw, v_raw)) = trimmed.split_once(':') {
            let k = unquote_yaml(k_raw);
            let v = v_raw.trim();
            match k.as_str() {
                "command" => cfg.command = unquote_yaml(v),
                "url" => cfg.url = unquote_yaml(v),
                "cwd" => cfg.cwd = unquote_yaml(v),
                "enabled" => cfg.enabled = v != "false",
                "disabled" => cfg.enabled = v != "true",
                "args" => {
                    if v.starts_with('[') && v.ends_with(']') {
                        cfg.args = parse_toml_string_array(v);
                    } else if v.is_empty() {
                        cur_field = Some(("args".to_string(), indent));
                    }
                }
                "env" | "headers" if v.is_empty() => {
                    cur_field = Some((k, indent));
                }
                _ => {}
            }
        }
    }

    let mut out: Vec<(String, ExternalMcpServerConfig)> = map
        .into_iter()
        .filter(|(name, cfg)| {
            (!cfg.command.is_empty() || !cfg.url.is_empty()) && !is_self_mcp_server(name, cfg)
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn scan_config_file(
    path: &Path,
    harness: &str,
    project_match: bool,
    seen: &mut HashSet<String>,
    out: &mut Vec<DiscoveredMcpServer>,
) {
    if !path.is_file() {
        return;
    }
    let Ok(raw) = fs::read_to_string(path) else {
        return;
    };
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    let entries = if ext == "toml" {
        parse_codex_toml_servers(&raw)
    } else if ext == "yaml" || ext == "yml" {
        parse_yaml_mcp_servers(&raw)
    } else {
        parse_mcp_json_snippet(&raw).unwrap_or_default()
    };
    let src_disp = display_path(path);
    for (name, cfg) in entries {
        let key = name.to_ascii_lowercase();
        if seen.insert(key) {
            out.push(DiscoveredMcpServer {
                name,
                harness: harness.to_string(),
                source_path: src_disp.clone(),
                project_match,
                config: cfg,
            });
        }
    }
}

/// Discovers external MCP servers installed across all major AI harnesses on this machine
/// (read-only scan; never spawns servers).
pub fn discover_machine_mcp_servers(
    project_root: Option<&Path>,
    extra_files: &[String],
    include_standard_harnesses: bool,
) -> Vec<DiscoveredMcpServer> {
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let home = user_home();
    let claude_json_path = home.join(".claude.json");
    let claude_json_val: Option<Value> = if include_standard_harnesses && claude_json_path.is_file() {
        fs::read_to_string(&claude_json_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
    } else {
        None
    };

    // 1. Project-local harness configs (highest priority)
    if let Some(root) = project_root {
        if include_standard_harnesses {
            scan_config_file(&root.join(".mcp.json"), "Project (.mcp.json)", true, &mut seen, &mut out);
            scan_config_file(&root.join(".cursor").join("mcp.json"), "Cursor (project)", true, &mut seen, &mut out);
            scan_config_file(&root.join(".vscode").join("mcp.json"), "VS Code (project)", true, &mut seen, &mut out);
            scan_config_file(&root.join(".gemini").join("settings.json"), "Gemini CLI (project)", true, &mut seen, &mut out);
            scan_config_file(&root.join(".codex").join("config.toml"), "Codex (project)", true, &mut seen, &mut out);

            // Matching project entry inside ~/.claude.json
            if let Some(projects) = claude_json_val
                .as_ref()
                .and_then(|v| v.get("projects"))
                .and_then(|v| v.as_object())
            {
                let target_norm = normalize_project_key(root);
                let src_disp = display_path(&claude_json_path);
                for (pk, pv) in projects {
                    if normalize_project_key(Path::new(pk)) != target_norm {
                        continue;
                    }
                    if let Some(ms) = pv.get("mcpServers").and_then(|v| v.as_object()) {
                        let mut parsed = Vec::new();
                        extract_map_from_object(ms, &mut parsed);
                        for (name, cfg) in parsed {
                            if seen.insert(name.to_ascii_lowercase()) {
                                out.push(DiscoveredMcpServer {
                                    name,
                                    harness: "Claude Code (project)".to_string(),
                                    source_path: src_disp.clone(),
                                    project_match: true,
                                    config: cfg,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. User-configured custom MCP config files (always scanned even if autoDiscoverMcp=false)
    for raw_file in extra_files {
        let expanded = expand_env_vars(raw_file.trim());
        if expanded.is_empty() {
            continue;
        }
        let p = PathBuf::from(&expanded);
        let resolved = if p.is_absolute() {
            p
        } else if let Some(root) = project_root {
            root.join(p)
        } else {
            p
        };
        scan_config_file(&resolved, "Custom", false, &mut seen, &mut out);
    }

    if !include_standard_harnesses {
        return out;
    }

    // 3. Global harness configurations
    if let Some(ref cj) = claude_json_val {
        let src_disp = display_path(&claude_json_path);
        if let Some(ms) = cj.get("mcpServers").and_then(|v| v.as_object()) {
            let mut parsed = Vec::new();
            extract_map_from_object(ms, &mut parsed);
            for (name, cfg) in parsed {
                if seen.insert(name.to_ascii_lowercase()) {
                    out.push(DiscoveredMcpServer {
                        name,
                        harness: "Claude Code".to_string(),
                        source_path: src_disp.clone(),
                        project_match: false,
                        config: cfg,
                    });
                }
            }
        }
    }

    let appdata = std::env::var_os("APPDATA").map(PathBuf::from);
    let mut global_sources: Vec<(PathBuf, &str)> = vec![
        (home.join(".cursor").join("mcp.json"), "Cursor"),
        (home.join(".codeium").join("windsurf").join("mcp_config.json"), "Windsurf"),
        (home.join(".gemini").join("settings.json"), "Gemini CLI"),
        (home.join(".gemini").join("config").join("mcp_config.json"), "Gemini"),
        (home.join(".config").join("gemini").join("mcp_config.json"), "Gemini"),
        (home.join(".gemini").join("antigravity").join("mcp_config.json"), "Antigravity"),
        (home.join(".codex").join("config.toml"), "Codex"),
        (home.join(".config").join("opencode").join("opencode.json"), "OpenCode"),
        (home.join(".config").join("zed").join("settings.json"), "Zed"),
        (home.join(".config").join("Claude").join("claude_desktop_config.json"), "Claude Desktop"),
        (home.join(".config").join("Code").join("User").join("mcp.json"), "VS Code"),
        (home.join("Library").join("Application Support").join("Claude").join("claude_desktop_config.json"), "Claude Desktop"),
        (home.join("Library").join("Application Support").join("Code").join("User").join("mcp.json"), "VS Code"),
    ];
    let mut hermes_roots: Vec<PathBuf> = vec![home.join(".hermes")];
    if let Ok(hh) = std::env::var("HERMES_HOME") {
        let trimmed = hh.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if !hermes_roots.contains(&p) {
                hermes_roots.insert(0, p);
            }
        }
    }
    for hroot in hermes_roots {
        global_sources.push((hroot.join("config.yaml"), "Hermes"));
        if let Ok(rd) = fs::read_dir(hroot.join("profiles")) {
            let mut dirs: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
            dirs.sort();
            for pdir in dirs {
                global_sources.push((pdir.join("config.yaml"), "Hermes"));
            }
        }
    }
    if let Some(ad) = appdata {
        global_sources.push((ad.join("Claude").join("claude_desktop_config.json"), "Claude Desktop"));
        global_sources.push((ad.join("Code").join("User").join("mcp.json"), "VS Code"));
        global_sources.push((
            ad.join("Code")
                .join("User")
                .join("globalStorage")
                .join("saoudrizwan.claude-dev")
                .join("settings")
                .join("cline_mcp_settings.json"),
            "Cline",
        ));
        global_sources.push((
            ad.join("Code")
                .join("User")
                .join("globalStorage")
                .join("rooveterinaryinc.roo-cline")
                .join("settings")
                .join("mcp_settings.json"),
            "Roo Code",
        ));
        global_sources.push((ad.join("Zed").join("settings.json"), "Zed"));
    }

    for (path, harness) in global_sources {
        scan_config_file(&path, harness, false, &mut seen, &mut out);
    }

    // 4. Other project entries in ~/.claude.json (fallback: makes e.g. Roblox_Studio / obsidian
    // configured for another project discoverable on the machine too)
    if let Some(projects) = claude_json_val
        .as_ref()
        .and_then(|v| v.get("projects"))
        .and_then(|v| v.as_object())
    {
        let src_disp = display_path(&claude_json_path);
        let mut pkeys: Vec<&String> = projects.keys().collect();
        pkeys.sort();
        for pk in pkeys {
            if let Some(ms) = projects
                .get(pk)
                .and_then(|v| v.get("mcpServers"))
                .and_then(|v| v.as_object())
            {
                let mut parsed = Vec::new();
                extract_map_from_object(ms, &mut parsed);
                for (name, cfg) in parsed {
                    if seen.insert(name.to_ascii_lowercase()) {
                        out.push(DiscoveredMcpServer {
                            name,
                            harness: "Claude Code".to_string(),
                            source_path: src_disp.clone(),
                            project_match: false,
                            config: cfg,
                        });
                    }
                }
            }
        }
    }

    out.sort_by(|a, b| {
        b.project_match
            .cmp(&a.project_match)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });
    out
}

/// Safe UI summary of a server config (exposes env/header key names only, never secret values).
pub fn server_ui_summary(cfg: &ExternalMcpServerConfig) -> Value {
    let mut env_keys: Vec<String> = cfg.env.keys().cloned().collect();
    env_keys.sort();
    let mut header_keys: Vec<String> = cfg.headers.keys().cloned().collect();
    header_keys.sort();
    let transport = if !cfg.url.trim().is_empty() { "http" } else { "stdio" };
    json!({
        "enabled": cfg.enabled,
        "transport": transport,
        "command": cfg.command,
        "args": cfg.args,
        "cwd": cfg.cwd,
        "url": cfg.url,
        "policy": cfg.policy,
        "allowTools": cfg.allow_tools,
        "denyTools": cfg.deny_tools,
        "autoTools": cfg.auto_tools,
        "timeoutMs": cfg.timeout_ms,
        "envKeys": env_keys,
        "headerKeys": header_keys,
    })
}

#[derive(Debug, Clone)]
pub struct ComputerUsePreset {
    pub id: &'static str,
    pub category: &'static str, // "desktop" | "browser"
    pub desc_key: &'static str,
    pub requires: &'static str,
    pub install_hint: &'static str,
    pub available: bool,
    pub config: ExternalMcpServerConfig,
}

/// Builds the universal, cross-platform Computer Use & Browser MCP preset catalog.
/// Every preset defaults to `policy: "ask"` so users must explicitly approve sensitive actions.
pub fn computer_use_presets() -> Vec<ComputerUsePreset> {
    let has_cua = resolve_command("cua-driver", &[]).is_some();
    let pw_bin = resolve_command("playwright-mcp", &[]);
    let has_npx = resolve_command("npx", &[]).is_some();
    let has_uvx = resolve_command("uvx", &[]).is_some();

    let (pw_cmd, pw_base_args): (String, Vec<String>) = if pw_bin.is_some() {
        ("playwright-mcp".to_string(), vec![])
    } else {
        ("npx".to_string(), vec!["-y".to_string(), "@playwright/mcp@latest".to_string()])
    };
    let mut pw_chrome_args = pw_base_args.clone();
    pw_chrome_args.push("--extension".to_string());

    let mk_cfg = |command: String, args: Vec<String>, timeout_ms: u64| ExternalMcpServerConfig {
        enabled: true,
        command,
        args,
        env: HashMap::new(),
        cwd: String::new(),
        url: String::new(),
        headers: HashMap::new(),
        policy: "ask".to_string(),
        allow_tools: Vec::new(),
        deny_tools: Vec::new(),
        auto_tools: Vec::new(),
        timeout_ms,
    };

    let mut list = vec![
        ComputerUsePreset {
            id: "cua-driver",
            category: "desktop",
            desc_key: "ui.settings.mcp_preset_cua_desc",
            requires: "cua-driver",
            install_hint: "https://cua.ai/docs/cua-driver",
            available: has_cua,
            config: mk_cfg("cua-driver".into(), vec!["mcp".into()], 20_000),
        },
        ComputerUsePreset {
            id: "playwright",
            category: "browser",
            desc_key: "ui.settings.mcp_preset_pw_desc",
            requires: if pw_bin.is_some() { "playwright-mcp" } else { "npx" },
            install_hint: "npm i -g @playwright/mcp",
            available: pw_bin.is_some() || has_npx,
            config: mk_cfg(pw_cmd.clone(), pw_base_args, 20_000),
        },
        ComputerUsePreset {
            id: "playwright-chrome",
            category: "browser",
            desc_key: "ui.settings.mcp_preset_pw_chrome_desc",
            requires: if pw_bin.is_some() { "playwright-mcp" } else { "npx" },
            install_hint: "Install Playwright MCP Bridge extension in Chrome",
            available: pw_bin.is_some() || has_npx,
            config: mk_cfg(pw_cmd, pw_chrome_args, 20_000),
        },
        ComputerUsePreset {
            id: "chrome-devtools",
            category: "browser",
            desc_key: "ui.settings.mcp_preset_cdp_desc",
            requires: "npx",
            install_hint: "Enable chrome://inspect/#remote-debugging in Chrome 144+",
            available: has_npx,
            config: mk_cfg(
                "npx".into(),
                vec!["-y".into(), "chrome-devtools-mcp@latest".into(), "--autoConnect".into()],
                20_000,
            ),
        },
    ];

    #[cfg(target_os = "windows")]
    list.push(ComputerUsePreset {
        id: "windows-mcp",
        category: "desktop",
        desc_key: "ui.settings.mcp_preset_winmcp_desc",
        requires: "uvx",
        install_hint: "https://github.com/CursorTouch/Windows-MCP",
        available: has_uvx,
        config: mk_cfg("uvx".into(), vec!["windows-mcp".into()], 20_000),
    });
    #[cfg(not(target_os = "windows"))]
    let _ = has_uvx;

    list
}

pub fn computer_use_preset_config(id: &str) -> Option<ExternalMcpServerConfig> {
    computer_use_presets()
        .into_iter()
        .find(|p| p.id.eq_ignore_ascii_case(id.trim()))
        .map(|p| p.config)
}

pub fn computer_use_presets_ui(configured_names: &HashSet<String>) -> Vec<Value> {
    computer_use_presets()
        .into_iter()
        .map(|p| {
            let already = configured_names
                .iter()
                .any(|k| k.eq_ignore_ascii_case(p.id));
            json!({
                "id": p.id,
                "category": p.category,
                "descKey": p.desc_key,
                "requires": p.requires,
                "installHint": p.install_hint,
                "available": p.available,
                "alreadyConfigured": already,
                "command": p.config.command,
                "args": p.config.args,
                "policy": p.config.policy,
            })
        })
        .collect()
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

    #[test]
    fn multi_harness_parsers_handle_json_variants_toml_and_skip_self() {
        let vscode = r#"{
            "servers": {
                "blender": { "command": "uvx", "args": ["blender-mcp"], "env": { "SECRET": "x" } },
                "rebound-mcp": { "url": "http://127.0.0.1:9501/mcp/tok" }
            }
        }"#;
        let parsed_vs = parse_mcp_json_snippet(vscode).unwrap();
        assert_eq!(parsed_vs.len(), 1);
        assert_eq!(parsed_vs[0].0, "blender");
        assert_eq!(parsed_vs[0].1.command, "uvx");

        let opencode = r#"{
            "mcp": {
                "azgaar": { "type": "local", "command": ["node", "azgaar-mcp.js"], "environment": { "A": "1" } },
                "remote_api": { "type": "remote", "url": "https://mcp.example.com/mcp" }
            }
        }"#;
        let parsed_oc = parse_mcp_json_snippet(opencode).unwrap();
        assert_eq!(parsed_oc.len(), 2);

        let zed = r#"{
            "context_servers": {
                "roblox": { "command": { "path": "rbx-studio-mcp.exe", "args": ["--stdio"] } }
            }
        }"#;
        let parsed_zed = parse_mcp_json_snippet(zed).unwrap();
        assert_eq!(parsed_zed.len(), 1);
        assert_eq!(parsed_zed[0].1.command, "rbx-studio-mcp.exe");

        let codex = r#"
[mcp_servers.blender]
command = "uvx"
args = ["blender-mcp", "--port", "9876"]

[mcp_servers.blender.env]
BLENDER_HOST = "127.0.0.1"
"#;
        let parsed_cx = parse_codex_toml_servers(codex);
        assert_eq!(parsed_cx.len(), 1);
        assert_eq!(parsed_cx[0].0, "blender");
        assert_eq!(parsed_cx[0].1.args, vec!["blender-mcp", "--port", "9876"]);
        assert_eq!(parsed_cx[0].1.env.get("BLENDER_HOST").map(String::as_str), Some("127.0.0.1"));

        let hermes_yaml = r#"
model: gemini
mcp_servers:
  bladebro:
    command: bladebro
    args:
      - mcp
    env:
      BLADE_NO_UPDATE_CHECK: "1"
  playwright:
    command: npx
    args: ["-y", "@playwright/mcp@latest"]
  rebound-mcp:
    url: http://127.0.0.1:9502/mcp/tok
other_section:
  foo: bar
"#;
        let parsed_hm = parse_yaml_mcp_servers(hermes_yaml);
        assert_eq!(parsed_hm.len(), 2);
        assert_eq!(parsed_hm[0].0, "bladebro");
        assert_eq!(parsed_hm[0].1.args, vec!["mcp"]);
        assert_eq!(
            parsed_hm[0].1.env.get("BLADE_NO_UPDATE_CHECK").map(String::as_str),
            Some("1")
        );
        assert_eq!(parsed_hm[1].0, "playwright");
        assert_eq!(parsed_hm[1].1.args, vec!["-y", "@playwright/mcp@latest"]);
    }

    #[test]
    fn base64_png_dimensions_capture_and_presets_work() {
        // Minimal 1x1 PNG
        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        let decoded = decode_base64(png_b64).unwrap();
        assert_eq!(image_dimensions_from_bytes(&decoded), Some((1, 1)));

        let tmp = std::env::temp_dir().join(format!("rebound-cap-test-{}", crate::config::random_hex(4)));
        let res = json!({
            "content": [
                { "type": "text", "text": "window snapped" },
                { "type": "image", "mimeType": "image/png", "data": png_b64 }
            ],
            "isError": false
        });
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let out = rt
            .block_on(process_mcp_call_result(
                &res,
                "cua-driver",
                "get_window_state",
                &tmp,
                false,
                true,
                Duration::from_secs(2),
            ))
            .unwrap();
        assert!(out.text.contains("window snapped"));
        assert!(out.text.contains("1x1"));
        assert!(out.text.contains("saved:"));
        assert_eq!(out.images.len(), 1);
        assert_eq!(out.images[0].0, "image/png");
        let _ = fs::remove_dir_all(&tmp);

        let presets = computer_use_presets();
        assert!(presets.iter().any(|p| p.id == "cua-driver"));
        assert!(presets.iter().any(|p| p.id == "playwright"));
        assert!(presets.iter().any(|p| p.id == "playwright-chrome"));
        assert!(presets.iter().any(|p| p.id == "chrome-devtools"));
        assert!(presets.iter().all(|p| p.config.policy == "ask"));

        // Capture folder rotation: stays capped at MAX_SAVED_CAPTURES
        let rot_dir = std::env::temp_dir().join(format!("rebound-rot-test-{}", crate::config::random_hex(4)));
        for i in 0..(MAX_SAVED_CAPTURES + 5) {
            assert!(save_external_capture(&rot_dir, "cua", "snap", "image/png", &decoded, i).is_some());
        }
        let kept = fs::read_dir(&rot_dir).unwrap().flatten().filter(|e| e.path().is_file()).count();
        assert_eq!(kept, MAX_SAVED_CAPTURES);
        let _ = fs::remove_dir_all(&rot_dir);

        // Tesseract TSV OCR parser: groups words into lines with center [x,y] coordinates
        let sample_tsv = concat!(
            "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n",
            "5\t1\t1\t1\t1\t1\t10\t20\t40\t10\t95\tSign\n",
            "5\t1\t1\t1\t1\t2\t55\t20\t30\t10\t95\tin\n",
            "5\t1\t1\t1\t2\t1\t100\t80\t60\t20\t90\tSubmit\n",
            "4\t1\t1\t1\t2\t0\t0\t0\t0\t0\t-1\t\n"
        );
        let parsed_ocr = parse_tesseract_tsv(sample_tsv);
        assert_eq!(parsed_ocr, "[30,25] Sign in\n[130,90] Submit");
    }
}
