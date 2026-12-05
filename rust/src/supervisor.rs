use std::fs::{self, OpenOptions};
use std::io::Write;
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime};

use chrono::{DateTime, Duration, Local, NaiveDateTime, TimeZone};
use serde::{Deserialize, Serialize};

use crate::config::{
    activity_file, expand_env_vars, load_json_object, sandbox_config_file, sandbox_state_file,
    supervisor_log_file, supervisor_state_file,
};
use crate::platform::is_process_alive;

#[derive(Debug, Clone)]
pub struct SupervisorSettings {
    pub auto_off: bool,
    pub idle_minutes: f64,
    pub win_startup: bool,
    pub port: u16,
    pub work_dir: String,
}

impl Default for SupervisorSettings {
    fn default() -> Self {
        Self {
            auto_off: true,
            idle_minutes: 15.0,
            win_startup: true,
            port: 9494,
            work_dir: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BoxState {
    #[serde(rename = "easyMcpPid", default)]
    pub easy_mcp_pid: Option<u32>,
    #[serde(rename = "allumeLe", default)]
    pub started_at: String,
    #[serde(default)]
    pub dossier: String,
    #[serde(default)]
    pub synchro: bool,
    #[serde(default)]
    pub moteur: String,
    #[serde(rename = "wslDistro", default)]
    pub wsl_distro: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActivityState {
    pub pid: u32,
    #[serde(rename = "dernierAppel", default)]
    pub last_call: Option<String>,
    #[serde(rename = "tachesEnCours", default)]
    pub running_jobs: u64,
    #[serde(rename = "ecritLe", default)]
    pub written_at: String,
}

#[derive(Debug, Clone)]
pub struct SupervisorDecision {
    pub state: &'static str,  // eteint | allume | allumage | extinction | abandonne
    pub action: &'static str, // rien | avertir | eteindre | nettoyer
    pub remaining_minutes: Option<f64>,
}

struct SupSettingsCache {
    checked_at: Instant,
    mtime: Option<SystemTime>,
    settings: SupervisorSettings,
}

pub fn load_supervisor_settings() -> SupervisorSettings {
    static CACHE: OnceLock<Mutex<Option<SupSettingsCache>>> = OnceLock::new();
    let mut guard = CACHE.get_or_init(|| Mutex::new(None)).lock().unwrap();
    let now = Instant::now();
    let cfg_path = sandbox_config_file();

    if let Some(c) = guard.as_ref() {
        if now.duration_since(c.checked_at) < std::time::Duration::from_secs(2) {
            return c.settings.clone();
        }
        let cur_mtime = fs::metadata(&cfg_path).and_then(|m| m.modified()).ok();
        if cur_mtime == c.mtime {
            let s = c.settings.clone();
            if let Some(cm) = guard.as_mut() {
                cm.checked_at = now;
            }
            return s;
        }
    }

    let mtime = fs::metadata(&cfg_path).and_then(|m| m.modified()).ok();
    let obj = load_json_object(&cfg_path);
    let mut s = SupervisorSettings::default();
    if let Some(sup) = obj.get("superviseur").and_then(|v| v.as_object()) {
        if let Some(b) = sup.get("extinctionAuto").and_then(|v| v.as_bool()) {
            s.auto_off = b;
        }
        if let Some(n) = sup.get("delaiMinutes").and_then(|v| v.as_f64()) {
            s.idle_minutes = n;
        }
        if let Some(b) = sup.get("demarrageWindows").and_then(|v| v.as_bool()) {
            s.win_startup = b;
        }
    }
    if let Some(p) = obj.get("port").and_then(|v| v.as_u64()) {
        s.port = p as u16;
    }
    if let Some(d) = obj.get("dossierTravail").and_then(|v| v.as_str()) {
        s.work_dir = expand_env_vars(d);
    }
    *guard = Some(SupSettingsCache {
        checked_at: now,
        mtime,
        settings: s.clone(),
    });
    s
}

pub fn parse_local_datetime(raw: &str) -> Option<DateTime<Local>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.with_timezone(&Local));
    }
    if let Ok(naive) = NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%dT%H:%M:%S") {
        return Local.from_local_datetime(&naive).single();
    }
    None
}

pub fn decide_supervisor(
    now: DateTime<Local>,
    operation: &str,
    box_state: Option<&BoxState>,
    activity: Option<&ActivityState>,
    server_alive: bool,
    settings: &SupervisorSettings,
    keep_until: Option<DateTime<Local>>,
    warned_at: Option<DateTime<Local>>,
) -> SupervisorDecision {
    if !operation.is_empty() {
        let st = match operation {
            "allumage" => "allumage",
            "extinction" => "extinction",
            _ => "allumage",
        };
        return SupervisorDecision {
            state: st,
            action: "rien",
            remaining_minutes: None,
        };
    }
    let Some(bs) = box_state else {
        return SupervisorDecision {
            state: "eteint",
            action: "rien",
            remaining_minutes: None,
        };
    };
    let started = parse_local_datetime(&bs.started_at).unwrap_or(now);
    let activity_matches = activity
        .and_then(|a| parse_local_datetime(&a.written_at))
        .is_some_and(|w| w >= started - Duration::seconds(5));

    if !(server_alive && activity_matches) {
        if now - started < Duration::minutes(3) {
            return SupervisorDecision {
                state: "allumage",
                action: "rien",
                remaining_minutes: None,
            };
        }
        return SupervisorDecision {
            state: "abandonne",
            action: "nettoyer",
            remaining_minutes: None,
        };
    }

    let act = activity.unwrap();
    let mut last = started;
    if let Some(call_ts) = act.last_call.as_deref().and_then(parse_local_datetime) {
        if call_ts > last {
            last = call_ts;
        }
    }
    if act.running_jobs > 0 {
        if let Some(w) = parse_local_datetime(&act.written_at) {
            if now - w < Duration::minutes(3) {
                last = now;
            }
        }
    }

    let elapsed_min = (now - last).num_seconds() as f64 / 60.0;
    let remaining = settings.idle_minutes - elapsed_min;
    let mut decision = SupervisorDecision {
        state: "allume",
        action: "rien",
        remaining_minutes: Some(remaining),
    };

    if !settings.auto_off {
        return decision;
    }
    if keep_until.is_some_and(|k| k > now) {
        return decision;
    }
    let warned = warned_at.is_some_and(|w| w > last);
    if remaining <= 0.0 && warned && warned_at.is_some_and(|w| (now - w).num_seconds() >= 55) {
        decision.action = "eteindre";
    } else if remaining <= 1.0 && !warned {
        decision.action = "avertir";
    }
    decision
}

pub fn read_box_state() -> Option<BoxState> {
    fs::read_to_string(sandbox_state_file())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}

pub fn read_activity(port: u16) -> Option<ActivityState> {
    fs::read_to_string(activity_file(port))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}

pub fn read_keep_until() -> Option<DateTime<Local>> {
    let obj = load_json_object(&supervisor_state_file());
    obj.get("garderJusqua")
        .and_then(|v| v.as_str())
        .and_then(parse_local_datetime)
}

pub fn append_supervisor_log(msg: &str) {
    let path = supervisor_log_file();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{} {msg}", Local::now().format("%Y-%m-%d %H:%M:%S"));
    }
}

/// Runs the cross-platform headless supervisor loop (auto-shutdown on idle, dead sandbox cleanup).
pub async fn run_supervisor_loop() -> anyhow::Result<()> {
    append_supervisor_log("Rust supervisor started");
    let mut warned_at: Option<DateTime<Local>> = None;
    loop {
        let settings = load_supervisor_settings();
        let box_state = read_box_state();
        let activity = read_activity(settings.port);
        let alive = activity.as_ref().is_some_and(|a| is_process_alive(a.pid));
        let keep_until = read_keep_until();
        let now = Local::now();

        let decision = decide_supervisor(
            now,
            "",
            box_state.as_ref(),
            activity.as_ref(),
            alive,
            &settings,
            keep_until,
            warned_at,
        );

        match decision.action {
            "avertir" => {
                warned_at = Some(now);
                append_supervisor_log("Sandbox idle warning: auto-shutdown in 1 minute");
            }
            "eteindre" | "nettoyer" => {
                append_supervisor_log(&format!(
                    "Supervisor triggering sandbox stop (action={})",
                    decision.action
                ));
                let _ = crate::sandbox::stop_sandbox(false).await;
                warned_at = None;
            }
            _ => {}
        }
        tokio::time::sleep(std::time::Duration::from_secs(15)).await;
    }
}

pub fn ensure_startup_entry(enabled: bool) -> &'static str {
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            let startup_dir = std::path::PathBuf::from(appdata)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs")
                .join("Startup");
            let startup = startup_dir.join("rebound-mcp Supervisor.cmd");
            let legacy_startup = startup_dir.join("Easy MCP Supervisor.cmd");
            if !enabled {
                let mut removed = false;
                for p in [&startup, &legacy_startup] {
                    if p.exists() && fs::remove_file(p).is_ok() {
                        removed = true;
                    }
                }
                return if removed { "removed" } else { "absent" };
            }
            if legacy_startup.exists() {
                let _ = fs::remove_file(&legacy_startup);
            }
            if let Ok(exe) = std::env::current_exe() {
                let raw = exe.to_string_lossy();
                let clean = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
                let content = format!("@echo off\r\nstart \"\" /B \"{clean}\" supervisor\r\n");
                if fs::write(&startup, content).is_ok() {
                    return "added";
                }
            }
        }
        return "absent";
    }
    #[cfg(target_os = "macos")]
    {
        let home = crate::config::user_home();
        let agents_dir = home.join("Library").join("LaunchAgents");
        let plist = agents_dir.join("com.reboundmcp.supervisor.plist");
        let legacy = agents_dir.join("com.easymcp.supervisor.plist");
        if !enabled {
            let mut removed = false;
            for p in [&plist, &legacy] {
                if p.exists() && fs::remove_file(p).is_ok() {
                    removed = true;
                }
            }
            return if removed { "removed" } else { "absent" };
        }
        if legacy.exists() {
            let _ = fs::remove_file(&legacy);
        }
        if let Ok(exe) = std::env::current_exe() {
            let _ = fs::create_dir_all(&agents_dir);
            let exe_xml = exe
                .display()
                .to_string()
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('>', "&gt;");
            let content = format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n<key>Label</key><string>com.reboundmcp.supervisor</string>\n<key>ProgramArguments</key><array><string>{exe_xml}</string><string>supervisor</string></array>\n<key>RunAtLoad</key><true/>\n</dict></plist>\n"
            );
            if fs::write(&plist, content).is_ok() {
                return "added";
            }
        }
        return "absent";
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(cfg) = dirs::config_dir() {
            let auto_dir = cfg.join("autostart");
            let desktop = auto_dir.join("rebound-mcp-supervisor.desktop");
            let legacy = auto_dir.join("easy-mcp-supervisor.desktop");
            if !enabled {
                let mut removed = false;
                for p in [&desktop, &legacy] {
                    if p.exists() && fs::remove_file(p).is_ok() {
                        removed = true;
                    }
                }
                return if removed { "removed" } else { "absent" };
            }
            if legacy.exists() {
                let _ = fs::remove_file(&legacy);
            }
            if let Ok(exe) = std::env::current_exe() {
                let _ = fs::create_dir_all(&auto_dir);
                let exe_esc = exe.display().to_string().replace('"', "\\\"");
                let content = format!(
                    "[Desktop Entry]\nType=Application\nName=rebound-mcp Supervisor\nExec=\"{exe_esc}\" supervisor\nHidden=false\nX-GNOME-Autostart-enabled=true\n"
                );
                if fs::write(&desktop, content).is_ok() {
                    return "added";
                }
            }
        }
        return "absent";
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = enabled;
        "absent"
    }
}
