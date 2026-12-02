use std::collections::HashMap;
use std::path::Path;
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
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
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

pub fn build_shell_command(
    command: &str,
    cwd: &Path,
    sandbox: Option<&str>,
    sandbox_dir: &str,
    docker_bin: &str,
) -> Command {
    if let Some(container) = sandbox.filter(|s| !s.is_empty()) {
        let mut cmd = Command::new(docker_bin);
        cmd.args(["exec", "-i", "-w", sandbox_dir, container, "sh", "-c", command]);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        return cmd;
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

    manager.lock().unwrap().jobs.insert(id, entry.clone());

    if let Some(mut out) = child.stdout.take() {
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
        });
    }
    if let Some(mut err) = child.stderr.take() {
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
        });
    }

    let e_wait = entry.clone();
    tokio::spawn(async move {
        match child.wait().await {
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

pub fn spawn_background_job(
    manager: &Arc<Mutex<JobManager>>,
    command: &str,
    cwd: &Path,
    sandbox: Option<&str>,
    sandbox_dir: &str,
    docker_bin: &str,
) -> Result<Arc<Mutex<JobEntry>>> {
    let mut cmd = build_shell_command(command, cwd, sandbox, sandbox_dir, docker_bin);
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
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000);
    }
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
    sandbox: Option<&str>,
    sandbox_dir: &str,
    docker_bin: &str,
    budget: Duration,
) -> Result<(String, bool)> {
    let entry = spawn_background_job(manager, command, cwd, sandbox, sandbox_dir, docker_bin)?;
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

    #[tokio::test]
    async fn interact_job_exchanges_stdin_and_stdout() {
        let mgr = Arc::new(Mutex::new(JobManager::default()));
        let cwd = std::env::temp_dir();
        let cmd = "node -e \"process.stdin.setEncoding('utf8');process.stdin.on('data',d=>{process.stdout.write('GOT:'+d.trim()+'\\n');if(d.includes('bye'))process.exit(0);});\"";
        let entry = spawn_background_job(&mgr, cmd, &cwd, None, "/work", "docker").unwrap();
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
