use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{bail, Result};
use chrono::Utc;
use serde::Serialize;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

use crate::platform::kill_process_tree;

const MAX_LOG_CHARS: usize = 64 * 1024;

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
        cmd.args(["exec", "-w", sandbox_dir, container, "sh", "-c", command]);
        cmd.stdin(Stdio::null())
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
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

fn append_log(entry: &Arc<Mutex<JobEntry>>, chunk: &str) {
    let mut g = entry.lock().unwrap();
    g.log.push_str(chunk);
    if g.log.len() > MAX_LOG_CHARS {
        let drain_to = g.log.len() - MAX_LOG_CHARS;
        let boundary = g.log.ceil_char_boundary(drain_to);
        g.log.drain(0..boundary);
    }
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
    let mut child = cmd.spawn()?;
    let pid = child.id();

    let id = {
        let mut m = manager.lock().unwrap();
        m.seq += 1;
        format!("job-{}", m.seq)
    };

    let entry = Arc::new(Mutex::new(JobEntry {
        id: id.clone(),
        command: command.to_string(),
        pid,
        started_at: Utc::now().to_rfc3339(),
        status: "running".to_string(),
        exit_code: None,
        log: String::new(),
    }));

    manager.lock().unwrap().jobs.insert(id, entry.clone());

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    if let Some(out) = stdout {
        let e = entry.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(out).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                append_log(&e, &format!("{line}\n"));
            }
        });
    }
    if let Some(err) = stderr {
        let e = entry.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(err).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                append_log(&e, &format!("{line}\n"));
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
            }
            Err(err) => {
                let mut g = e_wait.lock().unwrap();
                g.status = "error".to_string();
                g.log.push_str(&format!("\n[process error: {err}]\n"));
            }
        }
    });

    Ok(entry)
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
                "Command still running after {} s — detached as background job {} (pid {:?}). Use job_status(\"{}\") to check progress.\n\nRecent output:\n{}",
                budget.as_secs(),
                g.id,
                g.pid,
                g.id,
                g.log.trim_end()
            );
            return Ok((msg, true));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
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
