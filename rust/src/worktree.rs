//! Per-session Git worktree isolation for parallel AI sessions (especially in sandbox mode).
//! Creates lightweight linked worktrees under `<repo>/.rebound-worktrees/<slug>` on dedicated
//! branches (`rebound/session-<slug>`), normalizes `.git` pointers to POSIX relative paths so
//! they work identically on Windows hosts and inside Linux Docker containers (`/travail/...`),
//! and cleans up clean/empty worktrees automatically while preserving dirty or committed work.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{bail, Context, Result};
use chrono::Utc;
use serde::Serialize;
use serde_json::{json, Value};

use crate::config::{display_path, easy_mcp_home};
use crate::security::sha256_hex;

pub const WORKTREES_DIR_NAME: &str = ".rebound-worktrees";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionWorktree {
    pub session_id: String,
    pub slug: String,
    pub branch: String,
    pub base_root: PathBuf,
    pub worktree_path: PathBuf,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupOutcome {
    pub session_id: String,
    pub slug: String,
    pub branch: String,
    pub path: String,
    pub removed: bool,
    pub branch_deleted: bool,
    pub preserved_reason: String,
}

#[derive(Debug, Default)]
pub struct WorktreeManager {
    pub enabled: bool,
    entries: HashMap<String, SessionWorktree>,
}

fn run_git_plain(repo: &Path, args: &[&str]) -> Result<String> {
    let mut cmd = Command::new("git");
    let no_hooks = easy_mcp_home().join("sans-hooks");
    let _ = fs::create_dir_all(&no_hooks);
    let no_hooks_arg = format!("core.hooksPath={}", no_hooks.display());
    cmd.current_dir(repo).args([
        "--no-pager",
        "-c",
        "core.pager=cat",
        "-c",
        "core.fsmonitor=false",
        "-c",
        &no_hooks_arg,
        "-c",
        "commit.gpgsign=false",
    ]);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd.args(args).output().context("failed to execute git")?;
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

pub fn sandbox_dir_for(base_sandbox_dir: &str, slug: &str) -> String {
    let base = base_sandbox_dir.trim_end_matches('/');
    format!("{base}/{WORKTREES_DIR_NAME}/{slug}")
}

/// Derives a filesystem- and branch-safe deterministic slug from a session ID.
pub fn session_slug(session_id: &str) -> String {
    let trimmed = session_id.trim();
    let mut cleaned = String::new();
    let mut prev_dash = false;
    for ch in trimmed.chars() {
        if ch.is_ascii_alphanumeric() {
            cleaned.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !cleaned.is_empty() {
            cleaned.push('-');
            prev_dash = true;
        }
        if cleaned.len() >= 14 {
            break;
        }
    }
    let prefix = cleaned.trim_matches('-');
    let hash = &sha256_hex(trimmed)[..8];
    if prefix.is_empty() {
        format!("s-{hash}")
    } else if trimmed.len() <= 14
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        format!("{prefix}-{hash}")
    } else {
        format!("{prefix}-{hash}")
    }
}

/// Ensures `.rebound-worktrees/` is listed in `<repo>/.git/info/exclude` without touching `.gitignore`.
pub fn ensure_git_info_exclude(base_root: &Path) -> Result<()> {
    let info_dir = base_root.join(".git").join("info");
    if !info_dir.exists() {
        fs::create_dir_all(&info_dir)?;
    }
    let exclude_file = info_dir.join("exclude");
    let existing = fs::read_to_string(&exclude_file).unwrap_or_default();
    let needle = format!("{WORKTREES_DIR_NAME}/");
    let already = existing.lines().any(|l| {
        let t = l.trim();
        t == WORKTREES_DIR_NAME || t == needle || t == format!("/{needle}")
    });
    if !already {
        let mut updated = existing;
        if !updated.is_empty() && !updated.ends_with('\n') {
            updated.push('\n');
        }
        updated.push_str(&needle);
        updated.push('\n');
        fs::write(&exclude_file, updated)?;
    }
    Ok(())
}

/// Rewrites `<worktree>/.git` to use a POSIX relative `gitdir: ../../.git/worktrees/<name>`
/// pointer so both Windows host git and Linux Docker container git resolve it identically.
fn rewrite_worktree_gitfile_relative(base_root: &Path, worktree_path: &Path) -> Result<()> {
    let dotgit_file = worktree_path.join(".git");
    if !dotgit_file.is_file() {
        return Ok(());
    }
    let content = fs::read_to_string(&dotgit_file)?;
    let raw_target = content
        .lines()
        .find_map(|l| l.trim().strip_prefix("gitdir:"))
        .map(str::trim)
        .unwrap_or("");
    if raw_target.is_empty() {
        return Ok(());
    }
    let normalized = raw_target.replace('\\', "/");
    let wt_admin_name = normalized
        .rsplit('/')
        .find(|s| !s.is_empty())
        .unwrap_or("");
    if wt_admin_name.is_empty() {
        return Ok(());
    }
    let admin_dir = base_root.join(".git").join("worktrees").join(wt_admin_name);
    if !admin_dir.is_dir() {
        return Ok(());
    }
    let rel_gitdir = format!("gitdir: ../../.git/worktrees/{wt_admin_name}\n");
    fs::write(&dotgit_file, rel_gitdir)?;
    Ok(())
}

fn worktree_is_dirty(wt_path: &Path) -> bool {
    run_git_plain(wt_path, &["status", "--porcelain"])
        .map(|s| !s.trim().is_empty())
        .unwrap_or(true)
}

fn branch_commits_ahead(base_root: &Path, branch: &str) -> u64 {
    let range = format!("HEAD..{branch}");
    run_git_plain(base_root, &["rev-list", "--count", &range])
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0)
}

fn branch_exists(base_root: &Path, branch: &str) -> bool {
    let ref_name = format!("refs/heads/{branch}");
    run_git_plain(base_root, &["show-ref", "--verify", "--quiet", &ref_name]).is_ok()
}

fn repo_has_head(base_root: &Path) -> bool {
    base_root.join(".git").is_dir()
        && run_git_plain(base_root, &["rev-parse", "--verify", "HEAD"]).is_ok()
}

impl WorktreeManager {
    pub fn new(enabled: bool) -> Self {
        Self {
            enabled,
            entries: HashMap::new(),
        }
    }

    pub fn ensure_session(
        &mut self,
        base_root: &Path,
        session_id: &str,
    ) -> Result<Option<SessionWorktree>> {
        if !self.enabled || session_id.trim().is_empty() {
            return Ok(None);
        }
        let canon_base = fs::canonicalize(base_root).unwrap_or_else(|_| base_root.to_path_buf());
        if let Some(existing) = self.entries.get(session_id) {
            if existing.base_root == canon_base && existing.worktree_path.is_dir() {
                return Ok(Some(existing.clone()));
            }
        }
        if !repo_has_head(&canon_base) {
            return Ok(None);
        }
        let _ = ensure_git_info_exclude(&canon_base);

        let slug = session_slug(session_id);
        let container_dir = canon_base.join(WORKTREES_DIR_NAME);
        fs::create_dir_all(&container_dir)?;
        let wt_path = container_dir.join(&slug);
        let mut branch = format!("rebound/session-{slug}");

        if !wt_path.join(".git").is_file() {
            if wt_path.exists() {
                let _ = fs::remove_dir_all(&wt_path);
            }
            let wt_str = display_path(&wt_path);
            if branch_exists(&canon_base, &branch) {
                // Reuse branch if free, otherwise pick a unique suffix
                if run_git_plain(&canon_base, &["worktree", "add", "--force", &wt_str, &branch])
                    .is_err()
                {
                    let suffix = Utc::now().format("%H%M%S").to_string();
                    branch = format!("rebound/session-{slug}-{suffix}");
                    run_git_plain(
                        &canon_base,
                        &["worktree", "add", "-b", &branch, &wt_str, "HEAD"],
                    )?;
                }
            } else {
                run_git_plain(
                    &canon_base,
                    &["worktree", "add", "-b", &branch, &wt_str, "HEAD"],
                )?;
            }
            rewrite_worktree_gitfile_relative(&canon_base, &wt_path)?;
        }

        let canon_wt = fs::canonicalize(&wt_path).unwrap_or(wt_path);
        let entry = SessionWorktree {
            session_id: session_id.to_string(),
            slug,
            branch,
            base_root: canon_base,
            worktree_path: canon_wt,
            created_at: Utc::now().to_rfc3339(),
        };
        self.entries.insert(session_id.to_string(), entry.clone());
        Ok(Some(entry))
    }

    pub fn get(&self, session_id: &str) -> Option<SessionWorktree> {
        self.entries.get(session_id).cloned()
    }

    pub fn is_managed_worktree(&self, base_root: &Path, candidate: &Path) -> bool {
        let canon_base = fs::canonicalize(base_root).unwrap_or_else(|_| base_root.to_path_buf());
        let canon_cand = fs::canonicalize(candidate).unwrap_or_else(|_| candidate.to_path_buf());
        if self
            .entries
            .values()
            .any(|e| e.base_root == canon_base && e.worktree_path == canon_cand)
        {
            return true;
        }
        let parent = canon_base.join(WORKTREES_DIR_NAME);
        let canon_parent = fs::canonicalize(&parent).unwrap_or(parent);
        canon_cand.starts_with(&canon_parent) && canon_cand != canon_parent
    }

    pub fn list_info(&self, base_root: &Path) -> Vec<Value> {
        let canon_base = fs::canonicalize(base_root).unwrap_or_else(|_| base_root.to_path_buf());
        let mut items: Vec<Value> = self
            .entries
            .values()
            .filter(|e| e.base_root == canon_base)
            .map(|e| {
                let exists = e.worktree_path.is_dir();
                let dirty = exists && worktree_is_dirty(&e.worktree_path);
                let ahead = branch_commits_ahead(&e.base_root, &e.branch);
                json!({
                    "sessionId": e.session_id,
                    "slug": e.slug,
                    "branch": e.branch,
                    "path": display_path(&e.worktree_path),
                    "exists": exists,
                    "dirty": dirty,
                    "commitsAhead": ahead,
                    "createdAt": e.created_at,
                })
            })
            .collect();
        items.sort_by(|a, b| a["slug"].as_str().cmp(&b["slug"].as_str()));
        items
    }

    pub fn cleanup_session(
        &mut self,
        session_id: &str,
        force: bool,
        delete_branch: bool,
    ) -> Result<Option<CleanupOutcome>> {
        let Some(entry) = self.entries.get(session_id).cloned() else {
            return Ok(None);
        };
        let exists = entry.worktree_path.is_dir();
        let dirty = exists && worktree_is_dirty(&entry.worktree_path);
        let ahead = branch_commits_ahead(&entry.base_root, &entry.branch);

        if !force && (dirty || ahead > 0) {
            let reason = match (dirty, ahead > 0) {
                (true, true) => format!("uncommitted changes and {ahead} commit(s) ahead of HEAD"),
                (true, false) => "uncommitted changes".to_string(),
                (false, true) => format!("{ahead} commit(s) ahead of HEAD"),
                (false, false) => String::new(),
            };
            return Ok(Some(CleanupOutcome {
                session_id: entry.session_id,
                slug: entry.slug,
                branch: entry.branch,
                path: display_path(&entry.worktree_path),
                removed: false,
                branch_deleted: false,
                preserved_reason: reason,
            }));
        }

        if exists {
            let wt_str = display_path(&entry.worktree_path);
            if run_git_plain(&entry.base_root, &["worktree", "remove", "--force", &wt_str]).is_err()
            {
                let _ = fs::remove_dir_all(&entry.worktree_path);
                let _ = run_git_plain(&entry.base_root, &["worktree", "prune"]);
            }
        } else {
            let _ = run_git_plain(&entry.base_root, &["worktree", "prune"]);
        }

        let should_delete_branch = delete_branch || (!dirty && ahead == 0);
        let branch_deleted = if should_delete_branch && branch_exists(&entry.base_root, &entry.branch) {
            run_git_plain(&entry.base_root, &["branch", "-D", &entry.branch]).is_ok()
        } else {
            false
        };

        // Remove the parent `.rebound-worktrees` folder if now empty
        let container_dir = entry.base_root.join(WORKTREES_DIR_NAME);
        if container_dir.is_dir()
            && fs::read_dir(&container_dir)
                .map(|mut rd| rd.next().is_none())
                .unwrap_or(false)
        {
            let _ = fs::remove_dir(&container_dir);
        }

        self.entries.remove(session_id);
        Ok(Some(CleanupOutcome {
            session_id: entry.session_id,
            slug: entry.slug,
            branch: entry.branch,
            path: display_path(&entry.worktree_path),
            removed: true,
            branch_deleted,
            preserved_reason: String::new(),
        }))
    }

    pub fn cleanup_all(&mut self, force: bool, delete_branch: bool) -> Vec<CleanupOutcome> {
        let ids: Vec<String> = self.entries.keys().cloned().collect();
        let mut results = Vec::new();
        for sid in ids {
            if let Ok(Some(outcome)) = self.cleanup_session(&sid, force, delete_branch) {
                results.push(outcome);
            }
        }
        results
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn init_temp_repo(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "rebound-wt-test-{tag}-{}-{}",
            std::process::id(),
            crate::config::random_hex(4)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        run_git_plain(&dir, &["init"]).unwrap();
        run_git_plain(&dir, &["config", "user.name", "Test"]).unwrap();
        run_git_plain(&dir, &["config", "user.email", "test@example.com"]).unwrap();
        fs::write(dir.join("app.txt"), "base\n").unwrap();
        run_git_plain(&dir, &["add", "."]).unwrap();
        run_git_plain(&dir, &["commit", "-m", "initial"]).unwrap();
        dir
    }

    #[test]
    fn isolates_two_sessions_and_rewrites_relative_gitdir() {
        let repo = init_temp_repo("iso");
        let mut mgr = WorktreeManager::new(true);

        let wt_a = mgr.ensure_session(&repo, "sess-alpha").unwrap().unwrap();
        let wt_b = mgr.ensure_session(&repo, "sess-beta").unwrap().unwrap();
        assert_ne!(wt_a.worktree_path, wt_b.worktree_path);
        assert_ne!(wt_a.branch, wt_b.branch);
        assert!(mgr.is_managed_worktree(&repo, &wt_a.worktree_path));

        // .git file uses POSIX relative gitdir for Docker Linux compatibility
        let dotgit = fs::read_to_string(wt_a.worktree_path.join(".git")).unwrap();
        assert!(
            dotgit.starts_with("gitdir: ../../.git/worktrees/"),
            "unexpected .git file: {dotgit}"
        );

        // .git/info/exclude hides .rebound-worktrees/
        let exclude = fs::read_to_string(repo.join(".git").join("info").join("exclude")).unwrap();
        assert!(exclude.contains(".rebound-worktrees/"));

        // Edits in A do not affect B or main repo
        fs::write(wt_a.worktree_path.join("app.txt"), "from-A\n").unwrap();
        fs::write(wt_b.worktree_path.join("app.txt"), "from-B\n").unwrap();
        assert_eq!(fs::read_to_string(repo.join("app.txt")).unwrap(), "base\n");
        assert_eq!(fs::read_to_string(wt_a.worktree_path.join("app.txt")).unwrap(), "from-A\n");
        assert_eq!(fs::read_to_string(wt_b.worktree_path.join("app.txt")).unwrap(), "from-B\n");

        // Git operations work inside relative-gitdir worktrees
        run_git_plain(&wt_a.worktree_path, &["add", "app.txt"]).unwrap();
        run_git_plain(&wt_a.worktree_path, &["commit", "-m", "commit A"]).unwrap();
        assert_eq!(branch_commits_ahead(&repo, &wt_a.branch), 1);

        // Non-force cleanup preserves committed A and dirty B
        let res_a = mgr.cleanup_session("sess-alpha", false, false).unwrap().unwrap();
        assert!(!res_a.removed, "committed worktree must be preserved");
        assert!(res_a.preserved_reason.contains("commit"));
        let res_b = mgr.cleanup_session("sess-beta", false, false).unwrap().unwrap();
        assert!(!res_b.removed, "dirty worktree must be preserved");
        assert!(res_b.preserved_reason.contains("uncommitted"));

        // Force cleanup removes both cleanly
        let force_res = mgr.cleanup_all(true, true);
        assert_eq!(force_res.len(), 2);
        assert!(force_res.iter().all(|r| r.removed && r.branch_deleted));
        assert!(!repo.join(WORKTREES_DIR_NAME).exists());

        let _ = fs::remove_dir_all(&repo);
    }

    #[test]
    fn clean_worktree_is_removed_automatically_and_non_git_falls_back() {
        let repo = init_temp_repo("clean");
        let mut mgr = WorktreeManager::new(true);
        let wt = mgr.ensure_session(&repo, "sess-clean").unwrap().unwrap();
        assert!(wt.worktree_path.is_dir());

        let outcome = mgr.cleanup_session("sess-clean", false, false).unwrap().unwrap();
        assert!(outcome.removed);
        assert!(outcome.branch_deleted);
        assert!(!wt.worktree_path.exists());

        // Non-git folder gracefully returns None
        let plain = std::env::temp_dir().join(format!(
            "rebound-wt-nongit-{}-{}",
            std::process::id(),
            crate::config::random_hex(4)
        ));
        let _ = fs::create_dir_all(&plain);
        assert!(mgr.ensure_session(&plain, "sess-1").unwrap().is_none());

        let _ = fs::remove_dir_all(&repo);
        let _ = fs::remove_dir_all(&plain);
    }

    #[test]
    fn sandbox_dir_helper_appends_worktree_slug() {
        assert_eq!(
            sandbox_dir_for("/travail", "abc-1234"),
            "/travail/.rebound-worktrees/abc-1234"
        );
        assert_eq!(
            sandbox_dir_for("/travail/", "abc-1234"),
            "/travail/.rebound-worktrees/abc-1234"
        );
    }
}
