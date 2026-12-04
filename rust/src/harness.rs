//! Agent harness primitives: optional idempotency cache, persistent session plan,
//! atomic multi-file unified diff (`apply_patch`), and typed parameter validation for `run_task`.

use std::collections::{HashMap, VecDeque};
use std::path::Path;

use anyhow::{bail, Context, Result};
use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::config::{ProjectTask, RulesConfig};
use crate::security::{
    assert_not_git_internal, is_path_blocked_by_rules, is_secret_rel_path, resolve_in_project,
    sha256_hex,
};

const MAX_IDEMPOTENCY_ENTRIES: usize = 256;

#[derive(Debug, Clone)]
struct IdempotencyEntry {
    tool: String,
    args_hash: String,
    result: String,
}

#[derive(Debug, Default)]
pub struct IdempotencyStore {
    order: VecDeque<String>,
    entries: HashMap<String, IdempotencyEntry>,
}

impl IdempotencyStore {
    pub fn compute_args_hash(tool: &str, args: &Value) -> String {
        let mut clean = args.clone();
        if let Some(obj) = clean.as_object_mut() {
            obj.remove("idempotency_key");
        }
        let serialized = serde_json::to_string(&clean).unwrap_or_default();
        sha256_hex(&format!("{tool}\0{serialized}"))
    }

    pub fn lookup(&self, key: &str, tool: &str, args_hash: &str) -> Result<Option<String>> {
        let Some(entry) = self.entries.get(key) else {
            return Ok(None);
        };
        if entry.tool != tool || entry.args_hash != args_hash {
            bail!(
                "idempotency_key '{key}' was already used for a different tool or arguments (original tool: '{}')",
                entry.tool
            );
        }
        Ok(Some(entry.result.clone()))
    }

    pub fn store(&mut self, key: String, tool: String, args_hash: String, result: String) {
        if self.entries.contains_key(&key) {
            return;
        }
        self.order.push_back(key.clone());
        self.entries.insert(
            key,
            IdempotencyEntry {
                tool,
                args_hash,
                result,
            },
        );
        while self.order.len() > MAX_IDEMPOTENCY_ENTRIES {
            if let Some(old) = self.order.pop_front() {
                self.entries.remove(&old);
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanStep {
    pub id: String,
    pub title: String,
    pub status: String, // pending | in_progress | done | blocked
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionPlan {
    pub goal: String,
    pub steps: Vec<PlanStep>,
    pub updated_at: String,
}

#[derive(Debug, Default)]
pub struct PlanStore {
    plans: HashMap<String, SessionPlan>,
}

fn normalize_step_status(raw: &str) -> Result<String> {
    let s = raw.trim().to_ascii_lowercase();
    match s.as_str() {
        "" | "pending" | "todo" => Ok("pending".to_string()),
        "in_progress" | "in-progress" | "active" | "running" => Ok("in_progress".to_string()),
        "done" | "completed" | "complete" => Ok("done".to_string()),
        "blocked" | "failed" | "skipped" => Ok("blocked".to_string()),
        _ => bail!("Invalid step status '{raw}' (expected: pending, in_progress, done, blocked)"),
    }
}

impl PlanStore {
    fn key(scope: &str) -> String {
        let t = scope.trim();
        if t.is_empty() {
            "default".to_string()
        } else {
            t.to_string()
        }
    }

    pub fn get(&self, scope: &str) -> Option<SessionPlan> {
        self.plans.get(&Self::key(scope)).cloned()
    }

    pub fn set(&mut self, scope: &str, goal: String, steps: Vec<PlanStep>) -> Result<SessionPlan> {
        let mut normalized = Vec::with_capacity(steps.len());
        for (i, mut st) in steps.into_iter().enumerate() {
            if st.id.trim().is_empty() {
                st.id = format!("{}", i + 1);
            }
            st.title = st.title.trim().to_string();
            if st.title.is_empty() {
                bail!("Step '{}' is missing a title", st.id);
            }
            st.status = normalize_step_status(&st.status)?;
            st.note = st.note.trim().to_string();
            normalized.push(st);
        }
        let plan = SessionPlan {
            goal: goal.trim().to_string(),
            steps: normalized,
            updated_at: Utc::now().to_rfc3339(),
        };
        self.plans.insert(Self::key(scope), plan.clone());
        Ok(plan)
    }

    pub fn update_step(
        &mut self,
        scope: &str,
        step_id: &str,
        status: Option<&str>,
        note: Option<&str>,
        title: Option<&str>,
    ) -> Result<SessionPlan> {
        let key = Self::key(scope);
        let plan = self
            .plans
            .get_mut(&key)
            .ok_or_else(|| anyhow::anyhow!("No plan exists yet for scope '{key}'. Call plan_manage with action='set' first."))?;
        let step = plan
            .steps
            .iter_mut()
            .find(|s| s.id == step_id)
            .ok_or_else(|| anyhow::anyhow!("Step '{step_id}' not found in plan"))?;
        if let Some(st) = status {
            step.status = normalize_step_status(st)?;
        }
        if let Some(n) = note {
            step.note = n.trim().to_string();
        }
        if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
            step.title = t.to_string();
        }
        plan.updated_at = Utc::now().to_rfc3339();
        Ok(plan.clone())
    }

    pub fn clear(&mut self, scope: &str) {
        self.plans.remove(&Self::key(scope));
    }

    pub fn format_plan(plan: &SessionPlan) -> String {
        let mut out = String::new();
        if !plan.goal.is_empty() {
            out.push_str(&format!("Goal: {}\n", plan.goal));
        }
        let done_count = plan.steps.iter().filter(|s| s.status == "done").count();
        out.push_str(&format!(
            "Progress: {}/{} done (updated {})\n",
            done_count,
            plan.steps.len(),
            plan.updated_at
        ));
        for s in &plan.steps {
            let mark = match s.status.as_str() {
                "done" => "[x]",
                "in_progress" => "[~]",
                "blocked" => "[!]",
                _ => "[ ]",
            };
            if s.note.is_empty() {
                out.push_str(&format!("{mark} {}: {}\n", s.id, s.title));
            } else {
                out.push_str(&format!("{mark} {}: {} — {}\n", s.id, s.title, s.note));
            }
        }
        out.trim_end().to_string()
    }
}

/// Typed parameter validation and shell-free argument interpolation for `run_task`.
pub fn resolve_task_args(
    task: &ProjectTask,
    raw_params: Option<&Map<String, Value>>,
    project_root: &Path,
    rules: &RulesConfig,
    skip_jail: bool,
    disable_shell: bool,
) -> Result<Vec<String>> {
    let empty_map = Map::new();
    let supplied = raw_params.unwrap_or(&empty_map);

    for k in supplied.keys() {
        if !task.params.contains_key(k) {
            bail!(
                "Unknown parameter '{k}' for task '{}' (allowed: {})",
                task.name,
                if task.params.is_empty() {
                    "none".to_string()
                } else {
                    let mut ks: Vec<&str> = task.params.keys().map(|s| s.as_str()).collect();
                    ks.sort();
                    ks.join(", ")
                }
            );
        }
    }

    let mut resolved_values: HashMap<String, String> = HashMap::new();
    for (pname, spec) in &task.params {
        let val_opt = supplied.get(pname).or(spec.default.as_ref());
        let Some(val) = val_opt else {
            if spec.required {
                bail!("Missing required parameter '{pname}' for task '{}'", task.name);
            }
            continue;
        };

        let ptype = spec.param_type.trim().to_ascii_lowercase();
        let str_val = match ptype.as_str() {
            "" | "string" => {
                let s = val
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("Parameter '{pname}' must be a string"))?;
                if s.contains('\0') || s.contains('\r') || s.contains('\n') {
                    bail!("Parameter '{pname}' must not contain control characters");
                }
                if !spec.pattern.trim().is_empty() {
                    let re = Regex::new(spec.pattern.trim())
                        .with_context(|| format!("Invalid regex pattern in task param '{pname}'"))?;
                    if !re.is_match(s) {
                        bail!("Parameter '{pname}' value '{s}' does not match allowed pattern");
                    }
                }
                s.to_string()
            }
            "enum" => {
                let s = val
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("Parameter '{pname}' must be a string"))?;
                if !spec.values.iter().any(|allowed| allowed == s) {
                    bail!(
                        "Parameter '{pname}' value '{s}' is not allowed (expected one of: {})",
                        spec.values.join(", ")
                    );
                }
                s.to_string()
            }
            "bool" => {
                let b = val
                    .as_bool()
                    .ok_or_else(|| anyhow::anyhow!("Parameter '{pname}' must be a boolean"))?;
                if b { "true".to_string() } else { "false".to_string() }
            }
            "number" => {
                let n = val
                    .as_f64()
                    .filter(|x| x.is_finite())
                    .ok_or_else(|| anyhow::anyhow!("Parameter '{pname}' must be a finite number"))?;
                if let Some(i) = val.as_i64() {
                    i.to_string()
                } else if let Some(u) = val.as_u64() {
                    u.to_string()
                } else {
                    n.to_string()
                }
            }
            "path" => {
                let raw_p = val
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| anyhow::anyhow!("Parameter '{pname}' must be a non-empty path string"))?;
                if raw_p.contains('\0') || raw_p.contains('\r') || raw_p.contains('\n') {
                    bail!("Parameter '{pname}' contains invalid path characters");
                }
                let abs = resolve_in_project(project_root, raw_p, skip_jail)?;
                assert_not_git_internal(project_root, &abs, disable_shell)?;
                let rel = crate::security::rel_of(project_root, &HashMap::new(), &abs);
                if !rules.allow_secret_files && is_secret_rel_path(&rel) {
                    bail!("Parameter '{pname}' points to a protected secret path");
                }
                if is_path_blocked_by_rules(rules, &rel, &abs) {
                    bail!("Parameter '{pname}' points to a path blocked by rules");
                }
                if rel.is_empty() { ".".to_string() } else { rel }
            }
            other => bail!("Unsupported parameter type '{other}' in task '{}'", task.name),
        };
        resolved_values.insert(pname.clone(), str_val);
    }

    let placeholder_re = Regex::new(r"\{\{([A-Za-z0-9_.-]+)\}\}").unwrap();
    let mut out_args = Vec::with_capacity(task.args.len());
    for raw_arg in &task.args {
        let mut missing: Option<String> = None;
        let replaced = placeholder_re.replace_all(raw_arg, |caps: &regex::Captures| {
            let key = &caps[1];
            match resolved_values.get(key) {
                Some(v) => v.clone(),
                None => {
                    missing = Some(key.to_string());
                    String::new()
                }
            }
        });
        if let Some(m) = missing {
            bail!(
                "Task '{}' argument '{}' references parameter '{}' which has no value or default",
                task.name,
                raw_arg,
                m
            );
        }
        out_args.push(replaced.into_owned());
    }
    Ok(out_args)
}

#[derive(Debug, Clone)]
pub struct DiffHunk {
    pub old_start: usize,
    pub lines: Vec<(char, String)>, // (' ', line) | ('-', line) | ('+', line)
}

#[derive(Debug, Clone)]
pub struct FilePatch {
    pub old_path: String, // "/dev/null" for creation
    pub new_path: String, // "/dev/null" for deletion
    pub hunks: Vec<DiffHunk>,
}

fn strip_diff_path(raw: &str) -> String {
    let trimmed = raw
        .split('\t')
        .next()
        .unwrap_or(raw)
        .trim()
        .trim_matches('"');
    if trimmed == "/dev/null" {
        return "/dev/null".to_string();
    }
    if let Some(rest) = trimmed.strip_prefix("a/").or_else(|| trimmed.strip_prefix("b/")) {
        return rest.to_string();
    }
    trimmed.to_string()
}

fn parse_hunk_range(part: &str, prefix: char, line: &str) -> Result<(usize, usize)> {
    let body = part
        .strip_prefix(prefix)
        .ok_or_else(|| anyhow::anyhow!("Invalid hunk header range: {line}"))?;
    let mut sp = body.split(',');
    let start_str = sp.next().unwrap_or("1");
    let start = start_str
        .parse::<usize>()
        .with_context(|| format!("Invalid hunk start line in '{line}'"))?;
    let count = match sp.next() {
        Some(c) => c
            .parse::<usize>()
            .with_context(|| format!("Invalid hunk line count in '{line}'"))?,
        None => usize::from(start > 0),
    };
    Ok((start, count))
}

fn parse_hunk_header(line: &str) -> Result<(usize, usize, usize)> {
    // @@ -old_start[,old_count] +new_start[,new_count] @@ ...
    let rest = line
        .strip_prefix("@@ ")
        .and_then(|s| s.split(" @@").next())
        .ok_or_else(|| anyhow::anyhow!("Invalid hunk header: {line}"))?;
    let mut parts = rest.split_whitespace();
    let old_part = parts
        .next()
        .ok_or_else(|| anyhow::anyhow!("Invalid hunk header range: {line}"))?;
    let (old_start, old_count) = parse_hunk_range(old_part, '-', line)?;
    let new_count = match parts.next() {
        Some(np) => parse_hunk_range(np, '+', line)?.1,
        None => old_count,
    };
    Ok((old_start, old_count, new_count))
}

pub fn parse_unified_diff(patch: &str) -> Result<Vec<FilePatch>> {
    let norm = patch.replace("\r\n", "\n");
    let lines: Vec<&str> = norm.lines().collect();
    let mut out = Vec::new();
    let mut i = 0;

    while i < lines.len() {
        let line = lines[i];
        if line.starts_with("--- ") {
            let old_path = strip_diff_path(&line[4..]);
            i += 1;
            if i >= lines.len() || !lines[i].starts_with("+++ ") {
                bail!("Expected '+++ ' header after '--- {old_path}'");
            }
            let new_path = strip_diff_path(&lines[i][4..]);
            i += 1;

            let mut hunks = Vec::new();
            while i < lines.len() {
                let l = lines[i];
                if l.starts_with("diff --git ") || l.starts_with("--- ") {
                    break;
                }
                if l.starts_with("@@ ") {
                    let (old_start, old_count, new_count) = parse_hunk_header(l)?;
                    i += 1;
                    let mut hlines = Vec::new();
                    let mut old_seen = 0usize;
                    let mut new_seen = 0usize;
                    while i < lines.len() {
                        let hl = lines[i];
                        let counts_done = old_seen >= old_count && new_seen >= new_count;
                        let is_file_header = hl.starts_with("--- ")
                            && (counts_done
                                || (i + 1 < lines.len() && lines[i + 1].starts_with("+++ ")));
                        if hl.starts_with("@@ ")
                            || hl.starts_with("diff --git ")
                            || is_file_header
                        {
                            break;
                        }
                        if hl.starts_with("\\ No newline at end of file") {
                            i += 1;
                            continue;
                        }
                        if let Some(rest) = hl.strip_prefix('+') {
                            hlines.push(('+', rest.to_string()));
                            new_seen += 1;
                        } else if let Some(rest) = hl.strip_prefix('-') {
                            hlines.push(('-', rest.to_string()));
                            old_seen += 1;
                        } else if let Some(rest) = hl.strip_prefix(' ') {
                            hlines.push((' ', rest.to_string()));
                            old_seen += 1;
                            new_seen += 1;
                        } else if hl.is_empty() {
                            // Some LLMs omit the leading space on blank context lines
                            hlines.push((' ', String::new()));
                            old_seen += 1;
                            new_seen += 1;
                        } else {
                            break;
                        }
                        i += 1;
                    }
                    hunks.push(DiffHunk {
                        old_start,
                        lines: hlines,
                    });
                } else {
                    i += 1;
                }
            }
            if hunks.is_empty() && old_path != "/dev/null" && new_path != "/dev/null" {
                bail!("Patch for '{new_path}' contains no hunks");
            }
            out.push(FilePatch {
                old_path,
                new_path,
                hunks,
            });
        } else {
            i += 1;
        }
    }

    if out.is_empty() {
        bail!("No unified diff headers ('--- ' / '+++ ') found in patch");
    }
    Ok(out)
}

fn match_old_at(file_lines: &[String], pos: usize, expected: &[&str]) -> bool {
    if pos + expected.len() > file_lines.len() {
        return false;
    }
    expected
        .iter()
        .enumerate()
        .all(|(k, exp)| file_lines[pos + k] == *exp)
}

pub fn apply_hunks_to_text(original: &str, hunks: &[DiffHunk], label: &str) -> Result<String> {
    let uses_crlf = original.contains("\r\n");
    let had_trailing_nl = original.ends_with('\n');
    let norm = original.replace("\r\n", "\n");
    let mut lines: Vec<String> = if norm.is_empty() {
        Vec::new()
    } else {
        norm.lines().map(|s| s.to_string()).collect()
    };

    let mut line_offset: isize = 0;

    for (h_idx, hunk) in hunks.iter().enumerate() {
        let expected_old: Vec<&str> = hunk
            .lines
            .iter()
            .filter(|(op, _)| *op == ' ' || *op == '-')
            .map(|(_, s)| s.as_str())
            .collect();
        let replacement: Vec<String> = hunk
            .lines
            .iter()
            .filter(|(op, _)| *op == ' ' || *op == '+')
            .map(|(_, s)| s.clone())
            .collect();

        if expected_old.is_empty() {
            let insert_at = if hunk.old_start == 0 {
                0
            } else {
                ((hunk.old_start as isize - 1 + line_offset).max(0) as usize).min(lines.len())
            };
            lines.splice(insert_at..insert_at, replacement.clone());
            line_offset += replacement.len() as isize;
            continue;
        }

        let target_guess = ((hunk.old_start.saturating_sub(1)) as isize + line_offset).max(0) as usize;
        let matched_pos = if match_old_at(&lines, target_guess, &expected_old) {
            Some(target_guess)
        } else {
            // Search within +/- 50 lines for a unique match
            let lo = target_guess.saturating_sub(50);
            let hi = (target_guess + 50).min(lines.len().saturating_sub(expected_old.len()));
            let mut candidates = Vec::new();
            for p in lo..=hi {
                if match_old_at(&lines, p, &expected_old) {
                    candidates.push(p);
                }
            }
            if candidates.len() == 1 {
                Some(candidates[0])
            } else if candidates.len() > 1 {
                candidates.sort_by_key(|&p| p.abs_diff(target_guess));
                Some(candidates[0])
            } else {
                None
            }
        };

        let Some(pos) = matched_pos else {
            bail!(
                "Hunk #{} failed to apply in {label} near line {} (expected context not found)",
                h_idx + 1,
                hunk.old_start
            );
        };

        let old_len = expected_old.len();
        let new_len = replacement.len();
        lines.splice(pos..pos + old_len, replacement);
        line_offset += new_len as isize - old_len as isize;
    }

    let sep = if uses_crlf { "\r\n" } else { "\n" };
    let mut joined = lines.join(sep);
    if !lines.is_empty() && (had_trailing_nl || original.is_empty()) {
        joined.push_str(sep);
    }
    Ok(joined)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::TaskParamSpec;
    use serde_json::json;

    #[test]
    fn idempotency_store_replays_and_rejects_mismatch() {
        let mut store = IdempotencyStore::default();
        let a1 = json!({ "path": "a.txt", "content": "hi", "idempotency_key": "k1" });
        let h1 = IdempotencyStore::compute_args_hash("write_file", &a1);
        assert!(store.lookup("k1", "write_file", &h1).unwrap().is_none());
        store.store("k1".into(), "write_file".into(), h1.clone(), "Wrote a.txt".into());

        // Same payload without key produces same hash and replays
        let a1_same = json!({ "content": "hi", "path": "a.txt" });
        let h1_same = IdempotencyStore::compute_args_hash("write_file", &a1_same);
        assert_eq!(store.lookup("k1", "write_file", &h1_same).unwrap().as_deref(), Some("Wrote a.txt"));

        // Different payload with same key fails
        let a2 = json!({ "path": "a.txt", "content": "other" });
        let h2 = IdempotencyStore::compute_args_hash("write_file", &a2);
        assert!(store.lookup("k1", "write_file", &h2).is_err());
    }

    #[test]
    fn plan_store_sets_updates_and_formats() {
        let mut ps = PlanStore::default();
        let plan = ps
            .set(
                "default",
                "Ship harness".into(),
                vec![
                    PlanStep { id: "1".into(), title: "Add idempotency".into(), status: "pending".into(), note: String::new() },
                    PlanStep { id: "2".into(), title: "Add hub".into(), status: "pending".into(), note: String::new() },
                ],
            )
            .unwrap();
        assert_eq!(plan.steps.len(), 2);
        let updated = ps
            .update_step("default", "1", Some("done"), Some("verified"), None)
            .unwrap();
        let txt = PlanStore::format_plan(&updated);
        assert!(txt.contains("Progress: 1/2 done"));
        assert!(txt.contains("[x] 1: Add idempotency"));
    }

    #[test]
    fn unified_diff_handles_edit_create_and_crlf() {
        let diff = "\
--- a/app.txt
+++ b/app.txt
@@ -1,3 +1,3 @@
 alpha
-beta
+BETA
 gamma
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+line1
+line2
";
        let patches = parse_unified_diff(diff).unwrap();
        assert_eq!(patches.len(), 2);
        let edited = apply_hunks_to_text("alpha\r\nbeta\r\ngamma\r\n", &patches[0].hunks, "app.txt").unwrap();
        assert_eq!(edited, "alpha\r\nBETA\r\ngamma\r\n");
        let created = apply_hunks_to_text("", &patches[1].hunks, "new.txt").unwrap();
        assert_eq!(created, "line1\nline2\n");
    }

    #[test]
    fn unified_diff_removes_lines_starting_with_double_dash() {
        let diff = "\
--- a/script.lua
+++ b/script.lua
@@ -1,3 +1,3 @@
 local a = 1
--- old lua comment
+-- new lua comment
 return a
";
        let patches = parse_unified_diff(diff).unwrap();
        assert_eq!(patches.len(), 1);
        let edited = apply_hunks_to_text("local a = 1\n-- old lua comment\nreturn a\n", &patches[0].hunks, "script.lua").unwrap();
        assert_eq!(edited, "local a = 1\n-- new lua comment\nreturn a\n");
    }

    #[test]
    fn task_params_validate_enum_and_block_injection() {
        let tmp = std::env::temp_dir().join(format!("rebound-harness-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp);
        std::fs::write(tmp.join("ok.txt"), "hi").unwrap();
        let mut params = HashMap::new();
        params.insert(
            "env".to_string(),
            TaskParamSpec {
                param_type: "enum".into(),
                required: true,
                values: vec!["dev".into(), "prod".into()],
                ..Default::default()
            },
        );
        params.insert(
            "file".to_string(),
            TaskParamSpec {
                param_type: "path".into(),
                required: false,
                default: Some(json!("ok.txt")),
                ..Default::default()
            },
        );
        let task = ProjectTask {
            name: "build".into(),
            program: "echo".into(),
            args: vec!["--env".into(), "{{env}}".into(), "{{file}}".into()],
            cwd: String::new(),
            policy: "auto".into(),
            description: String::new(),
            params,
            timeout_secs: None,
        };
        let rules = RulesConfig::default();
        let mut supplied = Map::new();
        supplied.insert("env".into(), json!("dev"));
        let resolved = resolve_task_args(&task, Some(&supplied), &tmp, &rules, false, true).unwrap();
        assert_eq!(resolved, vec!["--env", "dev", "ok.txt"]);

        // Disallowed enum value rejected
        let mut bad = Map::new();
        bad.insert("env".into(), json!("staging; rm -rf /"));
        assert!(resolve_task_args(&task, Some(&bad), &tmp, &rules, false, true).is_err());

        // Path escape rejected
        let mut esc = Map::new();
        esc.insert("env".into(), json!("dev"));
        esc.insert("file".into(), json!("../outside.txt"));
        assert!(resolve_task_args(&task, Some(&esc), &tmp, &rules, false, true).is_err());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
