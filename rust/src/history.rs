use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

use crate::config::{current_rules_for_project, easy_mcp_home, random_hex, write_atomic};
use crate::security::{assert_not_git_internal, assert_write_allowed, rel_of, resolve_in_project, sha256_hex};

const HIST_MAX: usize = 1000;
const HIST_DIR_MAX_FILES: usize = 5000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HistoryStep {
    pub path: String,
    pub existed: bool,
    pub copy: Option<String>,
    pub dir: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChangeRecord {
    pub id: u64,
    pub ts: String,
    pub tool: String,
    pub summary: String,
    pub steps: Vec<HistoryStep>,
    pub undone: bool,
    #[serde(rename = "sessionId", default, skip_serializing_if = "String::is_empty")]
    pub session_id: String,
}

pub fn hist_dir(project_root: &Path) -> PathBuf {
    let key = project_root.to_string_lossy().to_ascii_lowercase();
    let hash = &sha256_hex(&key)[..16];
    easy_mcp_home().join("historique").join(hash)
}

fn hist_journal(project_root: &Path) -> PathBuf {
    hist_dir(project_root).join("journal.jsonl")
}

pub fn load_changes(project_root: &Path) -> Result<Vec<ChangeRecord>> {
    let path = hist_journal(project_root);
    match fs::read_to_string(&path) {
        Ok(content) => {
            let mut out = Vec::new();
            for line in content.lines().filter(|l| !l.trim().is_empty()) {
                let rec: ChangeRecord = serde_json::from_str(line)
                    .with_context(|| format!("History unreadable ({})", path.display()))?;
                out.push(rec);
            }
            Ok(out)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => bail!("History unreadable ({}): {e}", path.display()),
    }
}

pub fn save_changes(project_root: &Path, list: &mut Vec<ChangeRecord>) -> Result<()> {
    let dir = hist_dir(project_root);
    let max_changes = crate::config::effective_config_for_project(project_root)
        .get("historyMaxChanges")
        .and_then(|v| v.as_u64())
        .map(|n| (n as usize).clamp(10, 10_000))
        .unwrap_or(HIST_MAX);
    if list.len() > max_changes {
        let drop_count = list.len() - max_changes;
        for c in list.drain(0..drop_count) {
            for s in c.steps {
                if let Some(copy) = s.copy {
                    let _ = fs::remove_dir_all(dir.join(&copy))
                        .or_else(|_| fs::remove_file(dir.join(&copy)));
                }
            }
        }
    }
    fs::create_dir_all(&dir)?;
    let mut lines = String::new();
    for rec in list.iter() {
        lines.push_str(&serde_json::to_string(rec)?);
        lines.push('\n');
    }
    write_atomic(&hist_journal(project_root), lines.as_bytes(), false)?;
    Ok(())
}

fn copy_recursive(src: &Path, dst: &Path) -> Result<()> {
    if src.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &dst.join(entry.file_name()))?;
        }
    } else {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(src, dst)?;
    }
    Ok(())
}

fn remove_any(path: &Path) -> Result<()> {
    if !path.exists() && path.symlink_metadata().is_err() {
        return Ok(());
    }
    if path.is_dir() {
        fs::remove_dir_all(path)?;
    } else {
        fs::remove_file(path)?;
    }
    Ok(())
}

pub fn snapshot_path(
    project_root: &Path,
    read_only_folders: &std::collections::HashMap<String, PathBuf>,
    abs: &Path,
) -> Result<HistoryStep> {
    let rel = rel_of(project_root, read_only_folders, abs);
    if !abs.exists() {
        return Ok(HistoryStep {
            path: rel,
            existed: false,
            copy: None,
            dir: false,
        });
    }
    let is_dir = abs.is_dir();
    if is_dir {
        let count = WalkDir::new(abs).into_iter().take(HIST_DIR_MAX_FILES + 1).count();
        if count > HIST_DIR_MAX_FILES {
            bail!(
                "Folder too large to keep in history (more than {HIST_DIR_MAX_FILES} files): nothing was modified"
            );
        }
    }
    let dir = hist_dir(project_root);
    fs::create_dir_all(&dir)?;
    let copy_name = format!("{}-{}", Utc::now().timestamp_millis(), random_hex(4));
    copy_recursive(abs, &dir.join(&copy_name))?;
    Ok(HistoryStep {
        path: rel,
        existed: true,
        copy: Some(copy_name),
        dir: is_dir,
    })
}

pub fn record_change(
    project_root: &Path,
    tool: &str,
    summary: &str,
    steps: Vec<HistoryStep>,
    session_id: &str,
) -> Result<u64> {
    let mut list = load_changes(project_root)?;
    let id = list.last().map(|c| c.id + 1).unwrap_or(1);
    list.push(ChangeRecord {
        id,
        ts: Utc::now().to_rfc3339(),
        tool: tool.to_string(),
        summary: summary.to_string(),
        steps,
        undone: false,
        session_id: session_id.to_string(),
    });
    save_changes(project_root, &mut list)?;
    Ok(id)
}

pub fn dedup_paths(paths: &[PathBuf]) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for p in paths {
        if seen.insert(p.clone()) {
            out.push(p.clone());
        }
    }
    out
}

pub fn undo_change(
    project_root: &Path,
    read_only_folders: &std::collections::HashMap<String, PathBuf>,
    skip_jail: bool,
    disable_shell: bool,
    id: Option<u64>,
) -> Result<(u64, String, Vec<PathBuf>)> {
    let list = load_changes(project_root)?;
    let target = match id {
        Some(n) if n > 0 => list.iter().find(|c| c.id == n).cloned(),
        _ => list
            .iter()
            .rev()
            .find(|c| !c.undone && c.tool != "undo_change")
            .cloned(),
    };
    let Some(c) = target else {
        match id {
            Some(n) if n > 0 => bail!("Change #{n} not found"),
            _ => bail!("Nothing to undo"),
        }
    };
    if c.undone {
        bail!("Change #{} already undone", c.id);
    }

    let rules = current_rules_for_project(project_root);
    let mut affected = Vec::new();
    for s in &c.steps {
        let abs = resolve_in_project(project_root, &s.path, skip_jail)?;
        assert_not_git_internal(project_root, &abs, disable_shell)?;
        assert_write_allowed(&rules, &s.path, &abs, &s.path)?;
        affected.push(abs);
    }
    let uniques = dedup_paths(&affected);
    let mut new_steps = Vec::new();
    for abs in &uniques {
        new_steps.push(snapshot_path(project_root, read_only_folders, abs)?);
    }

    let dir = hist_dir(project_root);
    for s in c.steps.iter().rev() {
        let abs = resolve_in_project(project_root, &s.path, skip_jail)?;
        assert_not_git_internal(project_root, &abs, disable_shell)?;
        remove_any(&abs)?;
        if s.existed {
            if let Some(copy) = &s.copy {
                copy_recursive(&dir.join(copy), &abs)?;
            }
        }
    }

    let mut list = load_changes(project_root)?;
    let new_id = list.last().map(|x| x.id + 1).unwrap_or(1);
    if let Some(orig) = list.iter_mut().find(|x| x.id == c.id) {
        orig.undone = true;
    }
    list.push(ChangeRecord {
        id: new_id,
        ts: Utc::now().to_rfc3339(),
        tool: "undo_change".to_string(),
        summary: format!("undo #{} ({})", c.id, c.summary),
        steps: new_steps,
        undone: false,
        session_id: String::new(),
    });
    save_changes(project_root, &mut list)?;

    let msg = format!(
        "Change #{} undone ({}); this undo is change #{new_id}, itself undoable.",
        c.id, c.summary
    );
    Ok((new_id, msg, uniques))
}
