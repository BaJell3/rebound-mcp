use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{bail, Result};
use chrono::Utc;
use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::mpsc;

use crate::platform::kill_process_tree;

const MAX_LOG_CHARS: usize = 64 * 1024;
const MAX_JOBS_HISTORY: usize = 200;

/// Active sandbox execution backend for shell commands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SandboxSpec {
    /// Docker container (existing backend: `docker exec -i -w <dir> <container> sh -c <cmd>`).
    Docker {
        container: String,
        docker_bin: String,
    },
    /// Native Linux bubblewrap backend without Docker or WSL (Linux only, lightweight namespaces).
    LinuxBwrap {
        bwrap_bin: String,
        unshare_net: bool,
        tools_dir: Option<PathBuf>,
    },
    /// Lightweight WSL2 + bubblewrap backend without Docker Desktop (D-0002 = A, Windows).
    WslBwrap {
        distro: String,
        wsl_bin: String,
        unshare_net: bool,
        tools_dir: Option<PathBuf>,
    },
}

impl SandboxSpec {
    pub fn engine_name(&self) -> &'static str {
        match self {
            SandboxSpec::Docker { .. } => "docker",
            SandboxSpec::LinuxBwrap { .. } => "bwrap",
            SandboxSpec::WslBwrap { .. } => "wsl-bwrap",
        }
    }

    pub fn summary(&self) -> String {
        match self {
            SandboxSpec::Docker { container, .. } => format!("docker:{container}"),
            SandboxSpec::LinuxBwrap { unshare_net, .. } => format!(
                "bwrap:linux (net={})",
                if *unshare_net { "none" } else { "shared" }
            ),
            SandboxSpec::WslBwrap {
                distro,
                unshare_net,
                ..
            } => format!(
                "wsl-bwrap:{distro} (net={})",
                if *unshare_net { "none" } else { "shared" }
            ),
        }
    }
}

pub fn bwrap_bin() -> String {
    if let Ok(env_b) = std::env::var("EASY_MCP_BWRAP") {
        if !env_b.trim().is_empty() {
            return env_b;
        }
    }
    crate::platform::resolve_command("bwrap", &["/usr/bin/bwrap", "/usr/local/bin/bwrap"])
        .unwrap_or_else(|| "bwrap".to_string())
}

pub fn wsl_bin() -> String {
    if let Ok(env_w) = std::env::var("EASY_MCP_WSL") {
        if !env_w.trim().is_empty() {
            return env_w;
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(sr) = std::env::var("SystemRoot") {
            let p = Path::new(&sr).join("System32").join("wsl.exe");
            if p.is_file() {
                return p.to_string_lossy().into_owned();
            }
        }
    }
    "wsl.exe".to_string()
}

/// Converts a Windows path (e.g. `\\?\X:\work\proj` or `C:\work`) into a WSL `/mnt/<drive>/...` path.
/// Already-POSIX paths (`/work/...`) are returned unchanged.
pub fn windows_to_wsl_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    let bytes = stripped.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let drive = (bytes[0] as char).to_ascii_lowercase();
        let rest = stripped[2..].replace('\\', "/");
        let clean = rest.trim_start_matches('/');
        if clean.is_empty() {
            return format!("/mnt/{drive}");
        }
        return format!("/mnt/{drive}/{clean}");
    }
    stripped.replace('\\', "/")
}

/// POSIX sh launcher executed inside WSL2 that builds the bubblewrap sandbox dynamically
/// (only binds `/lib64` or `/outils` when present, strips host env, hides `/mnt/*`, and
/// passes the user command via positional `$5` to avoid quoting/injection issues).
pub const BWRAP_LAUNCHER_SCRIPT: &str = concat!(
    "set -eu; ",
    "WORKDIR=\"$1\"; CWD=\"$2\"; TOOLS=\"$3\"; UNSHARE_NET=\"$4\"; CMD=\"$5\"; ",
    "set -- --die-with-parent --new-session --unshare-pid --unshare-ipc --unshare-uts --unshare-cgroup-try; ",
    "if [ \"$UNSHARE_NET\" = \"1\" ]; then set -- \"$@\" --unshare-net; fi; ",
    "for d in /usr /bin /sbin /lib /lib64 /etc; do ",
    "  if [ -L \"$d\" ]; then set -- \"$@\" --symlink \"$(readlink \"$d\")\" \"$d\"; ",
    "  elif [ -d \"$d\" ]; then set -- \"$@\" --ro-bind \"$d\" \"$d\"; fi; ",
    "done; ",
    "set -- \"$@\" --proc /proc --dev /dev --tmpfs /tmp --tmpfs /run --tmpfs /home/sandbox ",
    "--dir /travail --bind \"$WORKDIR\" /travail; ",
    "if [ -n \"$TOOLS\" ] && [ -d \"$TOOLS\" ]; then set -- \"$@\" --dir /outils --ro-bind \"$TOOLS\" /outils; fi; ",
    "exec bwrap \"$@\" --clearenv ",
    "--setenv PATH /outils/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin ",
    "--setenv HOME /home/sandbox --setenv TMPDIR /tmp --setenv TERM xterm-256color ",
    "--setenv DEBIAN_FRONTEND noninteractive ",
    "--chdir \"$CWD\" -- sh -c \"$CMD\""
);

fn strip_easy_mcp_env(cmd: &mut Command) {
    for (k, _) in std::env::vars() {
        if k.to_ascii_uppercase().starts_with("EASY_MCP_") {
            cmd.env_remove(&k);
        }
    }
}

#[derive(Debug)]
enum StdinMsg {
    Data(Vec<u8>),
    Close,
}

#[derive(Debug, Clone, Serialize)]
pub struct JobSnapshot {
    pub id: String,
    pub command: String,
    pub status: String,
    #[serde(rename = "startedAt")]
    pub started_at: String,
    #[serde(rename = "exitCode")]
    pub exit_code: Option<i32>,
    pub log: String,
}

#[derive(Debug)]
pub struct JobEntry {
    pub id: String,
    pub command: String,
    pub pid: Option<u32>,
    pub started_at: String,
    pub status: String,
    pub exit_code: Option<i32>,
    pub log: String,
    pub total_log_bytes: usize,
    stdin_tx: Option<mpsc::UnboundedSender<StdinMsg>>,
}

#[derive(Debug, Default)]
pub struct JobManager {
    pub seq: u64,
    pub jobs: HashMap<String, Arc<Mutex<JobEntry>>>,
}

impl JobManager {
    pub fn running_count(&self) -> usize {
        self.jobs
            .values()
            .filter(|j| j.lock().unwrap().status == "running")
            .count()
    }

    pub fn list_snapshots(&self) -> Vec<JobSnapshot> {
        let mut out: Vec<JobSnapshot> = self
            .jobs
            .values()
            .map(|j| {
                let g = j.lock().unwrap();
                JobSnapshot {
                    id: g.id.clone(),
                    command: g.command.clone(),
                    status: g.status.clone(),
                    started_at: g.started_at.clone(),
                    exit_code: g.exit_code,
                    log: g.log.clone(),
                }
            })
            .collect();
        out.sort_by_key(|j| {
            let num = j
                .id
                .strip_prefix("job-")
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(u64::MAX);
            (num, j.id.clone())
        });
        out
    }

    fn prune_finished(&mut self) {
        if self.jobs.len() <= MAX_JOBS_HISTORY {
            return;
        }
        let mut finished: Vec<(u64, String)> = self
            .jobs
            .iter()
            .filter(|(_, j)| j.lock().unwrap().status != "running")
            .map(|(id, _)| {
                let num = id
                    .strip_prefix("job-")
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(0);
                (num, id.clone())
            })
            .collect();
        finished.sort_by_key(|(n, _)| *n);
        let to_drop = self.jobs.len().saturating_sub(MAX_JOBS_HISTORY);
        for (_, id) in finished.into_iter().take(to_drop) {
            self.jobs.remove(&id);
        }
    }

    pub fn stop_job(&self, id: &str) -> bool {
        let Some(entry) = self.jobs.get(id) else {
            return false;
        };
        let mut g = entry.lock().unwrap();
        g.stdin_tx = None;
        if let Some(pid) = g.pid {
            kill_process_tree(pid);
        }
        g.status = "stopped".to_string();
        true
    }
}

pub fn build_wsl_bwrap_args(
    distro: &str,
    base_root: &Path,
    sandbox_dir: &str,
    tools_dir: Option<&Path>,
    unshare_net: bool,
    command: &str,
) -> Vec<String> {
    let wsl_work = windows_to_wsl_path(base_root);
    let wsl_tools = tools_dir.map(windows_to_wsl_path).unwrap_or_default();
    let net_flag = if unshare_net { "1" } else { "0" };
    vec![
        "-d".to_string(),
        distro.to_string(),
        "--".to_string(),
        "sh".to_string(),
        "-c".to_string(),
        BWRAP_LAUNCHER_SCRIPT.to_string(),
        "sh".to_string(),
        wsl_work,
        sandbox_dir.to_string(),
        wsl_tools,
        net_flag.to_string(),
        command.to_string(),
    ]
}

/// Builds `sh` arguments for executing `command` inside a native Linux bubblewrap sandbox.
pub fn build_linux_bwrap_args(
    base_root: &Path,
    sandbox_dir: &str,
    tools_dir: Option<&Path>,
    unshare_net: bool,
    bwrap_bin: &str,
    command: &str,
) -> Vec<String> {
    let work = crate::config::display_path(base_root);
    let tools = tools_dir
        .map(crate::config::display_path)
        .unwrap_or_default();
    let net_flag = if unshare_net { "1" } else { "0" };
    let script = BWRAP_LAUNCHER_SCRIPT.replace("exec bwrap ", "exec \"${6:-bwrap}\" ");
    vec![
        "-c".to_string(),
        script,
        "sh".to_string(),
        work,
        sandbox_dir.to_string(),
        tools,
        net_flag.to_string(),
        command.to_string(),
        bwrap_bin.to_string(),
    ]
}

pub fn build_shell_command(
    command: &str,
    cwd: &Path,
    base_root: &Path,
    sandbox: Option<&SandboxSpec>,
    sandbox_dir: &str,
) -> Command {
    if let Some(spec) = sandbox {
        match spec {
            SandboxSpec::Docker {
                container,
                docker_bin,
            } => {
                let mut cmd = Command::new(docker_bin);
                cmd.args(["exec", "-i", "-w", sandbox_dir, container, "sh", "-c", command]);
                #[cfg(target_os = "windows")]
                {
                    cmd.creation_flags(0x0800_0000);
                }
                strip_easy_mcp_env(&mut cmd);
                cmd.stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                return cmd;
            }
            SandboxSpec::LinuxBwrap {
                bwrap_bin,
                unshare_net,
                tools_dir,
            } => {
                let args = build_linux_bwrap_args(
                    base_root,
                    sandbox_dir,
                    tools_dir.as_deref(),
                    *unshare_net,
                    bwrap_bin,
                    command,
                );
                let mut cmd = Command::new("sh");
                cmd.args(&args);
                strip_easy_mcp_env(&mut cmd);
                cmd.stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                return cmd;
            }
            SandboxSpec::WslBwrap {
                distro,
                wsl_bin,
                unshare_net,
                tools_dir,
            } => {
                let args = build_wsl_bwrap_args(
                    distro,
                    base_root,
                    sandbox_dir,
                    tools_dir.as_deref(),
                    *unshare_net,
                    command,
                );
                let mut cmd = Command::new(wsl_bin);
                cmd.args(&args);
                #[cfg(target_os = "windows")]
                {
                    cmd.creation_flags(0x0800_0000);
                }
                strip_easy_mcp_env(&mut cmd);
                cmd.stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                return cmd;
            }
        }
    }

    #[cfg(target_os = "windows")]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let mut sc = std::process::Command::new("cmd");
        sc.creation_flags(0x08000000);
        sc.raw_arg(format!("/d /s /c \"{command}\""));
        Command::from(sc)
    };

    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", command]);
        c
    };

    strip_easy_mcp_env(&mut cmd);
    cmd.current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

fn append_log(entry: &Arc<Mutex<JobEntry>>, chunk: &str) {
    let mut g = entry.lock().unwrap();
    g.log.push_str(chunk);
    g.total_log_bytes = g.total_log_bytes.saturating_add(chunk.len());
    if g.log.len() > MAX_LOG_CHARS {
        let drain_to = g.log.len() - MAX_LOG_CHARS;
        let boundary = g.log.ceil_char_boundary(drain_to);
        g.log.drain(0..boundary);
    }
}

fn attach_child_to_manager(
    manager: &Arc<Mutex<JobManager>>,
    label: &str,
    mut child: tokio::process::Child,
) -> Arc<Mutex<JobEntry>> {
    let pid = child.id();

    let id = {
        let mut m = manager.lock().unwrap();
        m.seq += 1;
        format!("job-{}", m.seq)
    };

    let stdin_tx = child.stdin.take().map(|mut stdin| {
        let (tx, mut rx) = mpsc::unbounded_channel::<StdinMsg>();
        tokio::spawn(async move {
            while let Some(msg) = rx.recv().await {
                match msg {
                    StdinMsg::Data(bytes) => {
                        if stdin.write_all(&bytes).await.is_err() {
                            break;
                        }
                        let _ = stdin.flush().await;
                    }
                    StdinMsg::Close => {
                        let _ = stdin.shutdown().await;
                        break;
                    }
                }
            }
        });
        tx
    });

    let entry = Arc::new(Mutex::new(JobEntry {
        id: id.clone(),
        command: label.to_string(),
        pid,
        started_at: Utc::now().to_rfc3339(),
        status: "running".to_string(),
        exit_code: None,
        log: String::new(),
        total_log_bytes: 0,
        stdin_tx,
    }));

    {
        let mut m = manager.lock().unwrap();
        m.jobs.insert(id, entry.clone());
        m.prune_finished();
    }

    let stdout_task = child.stdout.take().map(|mut out| {
        let e = entry.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = out.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let chunk = String::from_utf8_lossy(&buf[..n]);
                append_log(&e, &chunk);
            }
        })
    });
    let stderr_task = child.stderr.take().map(|mut err| {
        let e = entry.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = err.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let chunk = String::from_utf8_lossy(&buf[..n]);
                append_log(&e, &chunk);
            }
        })
    });

    let e_wait = entry.clone();
    tokio::spawn(async move {
        let wait_res = child.wait().await;
        if let Some(t) = stdout_task {
            let _ = t.await;
        }
        if let Some(t) = stderr_task {
            let _ = t.await;
        }
        match wait_res {
            Ok(status) => {
                let mut g = e_wait.lock().unwrap();
                if g.status == "running" {
                    g.status = "exited".to_string();
                }
                g.exit_code = status.code();
                g.stdin_tx = None;
            }
            Err(err) => {
                let mut g = e_wait.lock().unwrap();
                g.status = "error".to_string();
                g.log.push_str(&format!("\n[process error: {err}]\n"));
                g.stdin_tx = None;
            }
        }
    });

    entry
}

/// Builds a shell-free program Command, transparently routing Windows `.cmd`/`.bat` shims
/// (such as `npm`, `npx`, `pnpm`) through `cmd.exe /D /C` with `CREATE_NO_WINDOW`.
pub fn build_program_command(program: &str, args: &[String]) -> Command {
    #[cfg(windows)]
    let cmd = {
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
        let mut c = if use_cmd_shim {
            let mut sh = Command::new("cmd.exe");
            sh.arg("/D").arg("/C").arg(program).args(args);
            sh
        } else {
            let mut direct = Command::new(program);
            direct.args(args);
            direct
        };
        c.creation_flags(0x0800_0000);
        c
    };
    #[cfg(not(windows))]
    let cmd = {
        let mut c = Command::new(program);
        c.args(args);
        c
    };
    cmd
}

pub fn spawn_background_job(
    manager: &Arc<Mutex<JobManager>>,
    command: &str,
    cwd: &Path,
    base_root: &Path,
    sandbox: Option<&SandboxSpec>,
    sandbox_dir: &str,
) -> Result<Arc<Mutex<JobEntry>>> {
    let mut cmd = build_shell_command(command, cwd, base_root, sandbox, sandbox_dir);
    let child = cmd.spawn()?;
    Ok(attach_child_to_manager(manager, command, child))
}

/// Spawns a shell-free program (e.g. a declared `run_task`) managed as a background job.
pub fn spawn_program_job(
    manager: &Arc<Mutex<JobManager>>,
    label: &str,
    program: &str,
    args: &[String],
    cwd: &Path,
) -> Result<Arc<Mutex<JobEntry>>> {
    let mut cmd = build_program_command(program, args);
    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = cmd.spawn()?;
    Ok(attach_child_to_manager(manager, label, child))
}

async fn wait_entry_with_budget(
    entry: Arc<Mutex<JobEntry>>,
    budget: Duration,
    kind_label: &str,
) -> Result<(String, bool)> {
    let deadline = tokio::time::Instant::now() + budget;

    loop {
        {
            let g = entry.lock().unwrap();
            if g.status != "running" {
                let code = g.exit_code.unwrap_or(-1);
                let out = format!("Exit code: {code}\n\n{}", g.log.trim_end());
                return Ok((out, code == 0));
            }
        }
        if tokio::time::Instant::now() >= deadline {
            let g = entry.lock().unwrap();
            let msg = format!(
                "{kind_label} still running after {} s — detached as background job {} (pid {:?}). Use job_status(\"{}\") or interact_job(\"{}\") to check progress.\n\nRecent output:\n{}",
                budget.as_secs(),
                g.id,
                g.pid,
                g.id,
                g.id,
                g.log.trim_end()
            );
            return Ok((msg, true));
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

/// Runs a shell command up to `budget`. If it finishes within the budget, returns its output;
/// otherwise keeps it running as a background job and returns a message with the job ID.
pub async fn run_command_with_budget(
    manager: &Arc<Mutex<JobManager>>,
    command: &str,
    cwd: &Path,
    base_root: &Path,
    sandbox: Option<&SandboxSpec>,
    sandbox_dir: &str,
    budget: Duration,
) -> Result<(String, bool)> {
    let entry = spawn_background_job(manager, command, cwd, base_root, sandbox, sandbox_dir)?;
    wait_entry_with_budget(entry, budget, "Command").await
}

/// Runs a shell-free program task up to `budget`, detaching as a background job if it takes longer.
pub async fn run_program_with_budget(
    manager: &Arc<Mutex<JobManager>>,
    label: &str,
    program: &str,
    args: &[String],
    cwd: &Path,
    budget: Duration,
) -> Result<(String, bool)> {
    let entry = spawn_program_job(manager, label, program, args, cwd)?;
    wait_entry_with_budget(entry, budget, "Task").await
}

/// Sends stdin data (and/or EOF) to a running job and waits briefly for new output.
pub async fn interact_with_job(
    manager: &Arc<Mutex<JobManager>>,
    id: &str,
    input: Option<&str>,
    close_stdin: bool,
    wait_for: Duration,
) -> Result<String> {
    let entry = {
        let m = manager.lock().unwrap();
        m.jobs
            .get(id)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("Unknown job: {id}"))?
    };

    let before_total = {
        let mut g = entry.lock().unwrap();
        let before = g.total_log_bytes;
        if let Some(txt) = input {
            let Some(ref tx) = g.stdin_tx else {
                bail!("Job {id} does not accept stdin (status: {})", g.status);
            };
            if tx.send(StdinMsg::Data(txt.as_bytes().to_vec())).is_err() {
                bail!("Job {id} stdin pipe is closed");
            }
        }
        if close_stdin {
            if let Some(tx) = g.stdin_tx.take() {
                let _ = tx.send(StdinMsg::Close);
            }
        }
        before
    };

    let deadline = tokio::time::Instant::now() + wait_for;
    let mut last_seen = before_total;
    let mut quiet_ticks = 0u32;

    loop {
        tokio::time::sleep(Duration::from_millis(40)).await;
        let (done, now_total) = {
            let g = entry.lock().unwrap();
            (g.status != "running", g.total_log_bytes)
        };
        if done {
            // Allow stdout reader tasks a brief moment to drain final bytes
            tokio::time::sleep(Duration::from_millis(30)).await;
            break;
        }
        if now_total > last_seen {
            last_seen = now_total;
            quiet_ticks = 0;
        } else if now_total > before_total {
            quiet_ticks += 1;
            if quiet_ticks >= 4 {
                break;
            }
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
    }

    let g = entry.lock().unwrap();
    let status_line = match g.exit_code {
        Some(c) => format!("{}: {} (exit {c})", g.id, g.status),
        None => format!("{}: {}", g.id, g.status),
    };
    let delta_bytes = g.total_log_bytes.saturating_sub(before_total);
    let new_out = if delta_bytes == 0 {
        "(no new output)".to_string()
    } else if delta_bytes >= g.log.len() {
        g.log.clone()
    } else {
        let start = g.log.ceil_char_boundary(g.log.len() - delta_bytes);
        g.log[start..].to_string()
    };
    Ok(format!("{status_line}\n\n{}", new_out.trim_end()))
}

pub fn format_job_status(manager: &Arc<Mutex<JobManager>>, id: &str) -> Result<String> {
    let m = manager.lock().unwrap();
    let Some(entry) = m.jobs.get(id) else {
        bail!("Unknown job: {id}");
    };
    let g = entry.lock().unwrap();
    let status_line = match g.exit_code {
        Some(c) => format!("{}: {} (exit {c})", g.id, g.status),
        None => format!("{}: {}", g.id, g.status),
    };
    Ok(format!(
        "{status_line}\nCommand: {}\nStarted: {}\n\n{}",
        g.command,
        g.started_at,
        g.log.trim_end()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_to_wsl_path_handles_drives_unc_and_posix() {
        assert_eq!(
            windows_to_wsl_path(Path::new(r"X:\workspace\app")),
            "/mnt/x/workspace/app"
        );
        assert_eq!(
            windows_to_wsl_path(Path::new(r"\\?\C:\work\demo\proj")),
            "/mnt/c/work/demo/proj"
        );
        assert_eq!(windows_to_wsl_path(Path::new("E:\\")), "/mnt/e");
        assert_eq!(
            windows_to_wsl_path(Path::new("/srv/dev/project")),
            "/srv/dev/project"
        );
    }

    #[test]
    fn wsl_bwrap_args_isolate_mounts_and_toggle_network() {
        let args = build_wsl_bwrap_args(
            "rebound-sandbox",
            Path::new(r"X:\workspace\proj"),
            "/travail/.rebound-worktrees/sess-a",
            Some(Path::new(r"X:\workspace\tools")),
            true,
            "echo hi && id",
        );
        assert_eq!(args[0], "-d");
        assert_eq!(args[1], "rebound-sandbox");
        assert_eq!(args[2], "--");
        assert_eq!(args[3], "sh");
        assert_eq!(args[4], "-c");
        assert!(args[5].contains("exec bwrap"));
        assert!(args[5].contains("--die-with-parent"));
        assert!(args[5].contains("--unshare-net"));
        assert!(args[5].contains("--clearenv"));
        assert_eq!(args[7], "/mnt/x/workspace/proj");
        assert_eq!(args[8], "/travail/.rebound-worktrees/sess-a");
        assert_eq!(args[9], "/mnt/x/workspace/tools");
        assert_eq!(args[10], "1");
        assert_eq!(args[11], "echo hi && id");

        let shared = build_wsl_bwrap_args(
            "Ubuntu",
            Path::new(r"C:\work"),
            "/travail",
            None,
            false,
            "pwd",
        );
        assert_eq!(shared[9], "");
        assert_eq!(shared[10], "0");
    }

    #[test]
    fn linux_bwrap_args_isolate_mounts_and_toggle_network() {
        let args = build_linux_bwrap_args(
            Path::new("/workspace/proj"),
            "/travail",
            Some(Path::new("/workspace/tools")),
            true,
            "/usr/bin/bwrap",
            "ls -la",
        );
        assert_eq!(args[0], "-c");
        assert!(args[1].contains("--unshare-net"));
        assert!(args[1].contains("${6:-bwrap}"));
        assert_eq!(args[3], "/workspace/proj");
        assert_eq!(args[4], "/travail");
        assert_eq!(args[5], "/workspace/tools");
        assert_eq!(args[6], "1");
        assert_eq!(args[7], "ls -la");
        assert_eq!(args[8], "/usr/bin/bwrap");
    }

    #[tokio::test]
    async fn interact_job_exchanges_stdin_and_stdout() {
        let mgr = Arc::new(Mutex::new(JobManager::default()));
        let cwd = std::env::temp_dir();
        let cmd = "node -e \"process.stdin.setEncoding('utf8');process.stdin.on('data',d=>{process.stdout.write('GOT:'+d.trim()+'\\n');if(d.includes('bye'))process.exit(0);});\"";
        let entry = spawn_background_job(&mgr, cmd, &cwd, &cwd, None, "/work").unwrap();
        let id = entry.lock().unwrap().id.clone();

        let r1 = interact_with_job(&mgr, &id, Some("hello\n"), false, Duration::from_secs(3))
            .await
            .unwrap();
        assert!(r1.contains("GOT:hello"), "unexpected r1: {r1}");

        let r2 = interact_with_job(&mgr, &id, Some("bye\n"), true, Duration::from_secs(3))
            .await
            .unwrap();
        assert!(r2.contains("GOT:bye") && r2.contains("exited"), "unexpected r2: {r2}");
    }
}
