use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use chrono::Utc;
use ignore::WalkBuilder;
use serde_json::{json, Value};

use crate::history::hist_dir;
use crate::security::{is_secret_rel_path, rel_of};

pub const SCENE_MAX: usize = 120;
pub const SCENE_TEXT_MAX: u64 = 200 * 1024;
pub const TREE_MAX: usize = 3000;

#[derive(Debug, Default)]
pub struct SceneLog {
    pub seq: u64,
    pub events: VecDeque<Value>,
    pub persist_path: Option<PathBuf>,
}

impl SceneLog {
    pub fn load_for_project(project_root: &Path) -> Self {
        let path = hist_dir(project_root).join("scene.json");
        let mut log = Self {
            seq: 0,
            events: VecDeque::new(),
            persist_path: Some(path.clone()),
        };
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                let mut max_ev_seq = 0u64;
                if let Some(arr) = val.get("events").and_then(|v| v.as_array()) {
                    let start = arr.len().saturating_sub(SCENE_MAX);
                    for ev in &arr[start..] {
                        if ev.is_object() {
                            if let Some(s) = ev.get("seq").and_then(|v| v.as_u64()) {
                                max_ev_seq = max_ev_seq.max(s);
                            }
                            log.events.push_back(ev.clone());
                        }
                    }
                }
                let saved_seq = val.get("seq").and_then(|v| v.as_u64()).unwrap_or(0);
                log.seq = saved_seq.max(max_ev_seq);
            }
        }
        log
    }

    pub fn switch_project(&mut self, project_root: &Path) {
        *self = Self::load_for_project(project_root);
    }

    pub fn save(&self) {
        let Some(path) = &self.persist_path else { return };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let payload = json!({
            "seq": self.seq,
            "events": self.events,
        });
        if let Ok(bytes) = serde_json::to_vec(&payload) {
            let tmp = path.with_extension("json.tmp");
            if fs::write(&tmp, bytes).is_ok() {
                let _ = fs::rename(&tmp, path);
            }
        }
    }

    pub fn push(&mut self, mut ev: serde_json::Map<String, Value>) {
        self.seq += 1;
        ev.insert("seq".into(), json!(self.seq));
        ev.insert("ts".into(), json!(Utc::now().to_rfc3339()));
        self.events.push_back(Value::Object(ev));
        while self.events.len() > SCENE_MAX {
            self.events.pop_front();
        }
        self.save();
    }

    pub fn since(&self, since_seq: u64, session_filter: &str) -> Vec<Value> {
        self.events
            .iter()
            .filter(|e| {
                let seq = e.get("seq").and_then(|v| v.as_u64()).unwrap_or(0);
                if seq <= since_seq {
                    return false;
                }
                if session_filter.is_empty() {
                    return true;
                }
                e.get("sessionId").and_then(|v| v.as_str()).unwrap_or("") == session_filter
            })
            .cloned()
            .collect()
    }
}

pub fn read_scene_text(
    project_root: &Path,
    read_only_folders: &HashMap<String, PathBuf>,
    abs: &Path,
) -> (Option<String>, String) {
    let rel = rel_of(project_root, read_only_folders, abs);
    if is_secret_rel_path(&rel) {
        return (None, String::new());
    }
    let meta = match fs::metadata(abs) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return (None, String::new()),
        Err(e) => return (None, e.to_string()),
    };
    if !meta.is_file() || meta.len() > SCENE_TEXT_MAX {
        return (None, String::new());
    }
    match fs::read(abs) {
        Ok(buf) => {
            if buf.contains(&0) {
                (None, String::new())
            } else {
                (Some(String::from_utf8_lossy(&buf).into_owned()), String::new())
            }
        }
        Err(e) => (None, e.to_string()),
    }
}

/// Lists project files honoring `.gitignore`, skipping `.git` and `node_modules`, with a time budget.
pub fn list_project_files(root: &Path, budget: Duration) -> (Vec<PathBuf>, bool) {
    let deadline = Instant::now() + budget;
    let mut files = Vec::new();
    let mut cut = false;
    let walker = WalkBuilder::new(root)
        .hidden(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !matches!(
                name.as_ref(),
                ".git" | "node_modules" | ".venv" | "venv" | "__pycache__" | "target"
            )
        })
        .build();

    for entry in walker {
        if Instant::now() > deadline || files.len() >= TREE_MAX + 1 {
            cut = true;
            break;
        }
        if let Ok(ent) = entry {
            if ent.file_type().is_some_and(|ft| ft.is_file()) {
                files.push(ent.into_path());
            }
        }
    }
    (files, cut)
}
