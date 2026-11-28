use std::collections::HashMap;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use sysinfo::{Pid, ProcessesToUpdate, System};

struct SysCache {
    sys: System,
    mem_gb: f64,
    mem_at: Option<Instant>,
    pid_cache: HashMap<u32, (bool, Instant)>,
}

impl SysCache {
    fn new() -> Self {
        Self {
            sys: System::new(),
            mem_gb: 0.0,
            mem_at: None,
            pid_cache: HashMap::new(),
        }
    }
}

fn sys_cache() -> &'static Mutex<SysCache> {
    static CACHE: OnceLock<Mutex<SysCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(SysCache::new()))
}

/// Returns true if a process with `pid` is currently running (reuses a single `sysinfo::System`
/// with a 1-second TTL cache to avoid repeated kernel process-table allocations on polls).
pub fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let mut cache = sys_cache().lock().unwrap();
    let now = Instant::now();
    if let Some(&(alive, ts)) = cache.pid_cache.get(&pid) {
        if now.duration_since(ts) < Duration::from_secs(1) {
            return alive;
        }
    }
    let p = Pid::from_u32(pid);
    cache.sys.refresh_processes(ProcessesToUpdate::Some(&[p]), true);
    let alive = cache.sys.process(p).is_some();
    if cache.pid_cache.len() > 64 {
        cache.pid_cache.retain(|_, (_, ts)| now.duration_since(*ts) < Duration::from_secs(5));
    }
    cache.pid_cache.insert(pid, (alive, now));
    alive
}

/// Returns available physical RAM in GB rounded to 1 decimal place (cached for 3 seconds).
pub fn free_memory_gb() -> f64 {
    let mut cache = sys_cache().lock().unwrap();
    let now = Instant::now();
    if let Some(ts) = cache.mem_at {
        if now.duration_since(ts) < Duration::from_secs(3) {
            return cache.mem_gb;
        }
    }
    cache.sys.refresh_memory();
    let avail_bytes = cache.sys.available_memory() as f64;
    let gb = (avail_bytes / (1024.0 * 1024.0 * 1024.0) * 10.0).round() / 10.0;
    cache.mem_gb = gb;
    cache.mem_at = Some(now);
    gb
}

/// Opens a URL in the user's browser (preferring app-mode Edge/Chrome/Chromium when available).
pub fn open_app_window(url: &str, size: Option<(i32, i32)>, pos: Option<(i32, i32)>) {
    let (w, h) = size.unwrap_or((980, 1000));
    let mut app_args = vec![format!("--app={url}"), format!("--window-size={w},{h}")];
    if let Some((x, y)) = pos {
        app_args.push(format!("--window-position={x},{y}"));
    }

    #[cfg(target_os = "windows")]
    {
        let candidates = [
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        ];
        for bin in candidates {
            if Path::new(bin).is_file() {
                let _ = Command::new(bin).args(&app_args).spawn();
                return;
            }
        }
        let _ = Command::new("cmd").args(["/C", "start", "", url]).spawn();
    }

    #[cfg(target_os = "macos")]
    {
        let candidates = [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ];
        for bin in candidates {
            if Path::new(bin).is_file() {
                let _ = Command::new(bin).args(&app_args).spawn();
                return;
            }
        }
        let _ = Command::new("open").arg(url).spawn();
    }

    #[cfg(target_os = "linux")]
    {
        let candidates = ["chromium", "chromium-browser", "google-chrome", "microsoft-edge"];
        for bin in candidates {
            if command_exists(bin) {
                let _ = Command::new(bin).args(&app_args).spawn();
                return;
            }
        }
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

/// Opens a file (e.g., log file) in the default OS editor/viewer.
pub fn open_file_in_editor(path: &Path) {
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("notepad.exe").arg(path).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(path).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = Command::new("xdg-open").arg(path).spawn();
    }
}

/// Copies UTF-8 text to the OS clipboard without requiring a GUI crate.
pub fn copy_to_clipboard(text: &str) -> bool {
    #[cfg(target_os = "windows")]
    let attempts: &[(&str, &[&str])] = &[("clip", &[])];
    #[cfg(target_os = "macos")]
    let attempts: &[(&str, &[&str])] = &[("pbcopy", &[])];
    #[cfg(target_os = "linux")]
    let attempts: &[(&str, &[&str])] = &[
        ("wl-copy", &[]),
        ("xclip", &["-selection", "clipboard"]),
        ("xsel", &["--clipboard", "--input"]),
    ];

    for (cmd, args) in attempts {
        if let Ok(mut child) = Command::new(cmd)
            .args(*args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            if let Some(mut stdin) = child.stdin.take() {
                use std::io::Write;
                let _ = stdin.write_all(text.as_bytes());
            }
            if let Ok(status) = child.wait() {
                if status.success() {
                    return true;
                }
            }
        }
    }
    false
}

/// Returns true if an executable is available on PATH.
pub fn command_exists(name: &str) -> bool {
    #[cfg(target_os = "windows")]
    let probe = ("where", name);
    #[cfg(not(target_os = "windows"))]
    let probe = ("which", name);

    Command::new(probe.0)
        .arg(probe.1)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Opens a native OS folder or file picker dialog and returns the selected path (or empty string if cancelled).
pub fn pick_path_native(kind: &str, start_dir: &str, title: &str) -> String {
    let is_folder = kind == "dossier" || kind == "folder";

    #[cfg(target_os = "windows")]
    {
        let script = if is_folder {
            format!(
                "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms; \
                 [Console]::OutputEncoding=[Text.Encoding]::UTF8; \
                 $f=New-Object Windows.Forms.Form; $f.TopMost=$true; $f.Opacity=0; $f.Width=1; $f.Height=1; $f.StartPosition='CenterScreen'; $f.Show(); $f.Activate(); \
                 $d=New-Object Windows.Forms.FolderBrowserDialog; $d.Description='{}'; $d.UseDescriptionForTitle=$true; \
                 if ('{}' -and (Test-Path -LiteralPath '{}')) {{ $d.SelectedPath='{}' }}; \
                 if ($d.ShowDialog($f) -eq 'OK') {{ [Console]::Out.Write($d.SelectedPath) }}",
                title.replace('\'', "''"),
                start_dir.replace('\'', "''"),
                start_dir.replace('\'', "''"),
                start_dir.replace('\'', "''"),
            )
        } else {
            format!(
                "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms; \
                 [Console]::OutputEncoding=[Text.Encoding]::UTF8; \
                 $f=New-Object Windows.Forms.Form; $f.TopMost=$true; $f.Opacity=0; $f.Width=1; $f.Height=1; $f.StartPosition='CenterScreen'; $f.Show(); $f.Activate(); \
                 $d=New-Object Windows.Forms.OpenFileDialog; $d.Filter='JSON (*.json)|*.json|All files (*.*)|*.*'; \
                 if ('{}' -and (Test-Path -LiteralPath '{}')) {{ $d.InitialDirectory=(Split-Path '{}') }}; \
                 if ($d.ShowDialog($f) -eq 'OK') {{ [Console]::Out.Write($d.FileName) }}",
                start_dir.replace('\'', "''"),
                start_dir.replace('\'', "''"),
                start_dir.replace('\'', "''"),
            )
        };
        if let Ok(out) = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-STA", "-Command", &script])
            .output()
        {
            if out.status.success() {
                return String::from_utf8_lossy(&out.stdout).trim().to_string();
            }
        }
        return String::new();
    }

    #[cfg(target_os = "macos")]
    {
        let script = if is_folder {
            format!(
                "POSIX path of (choose folder with prompt \"{}\")",
                title.replace('"', "\\\"")
            )
        } else {
            format!(
                "POSIX path of (choose file with prompt \"{}\")",
                title.replace('"', "\\\"")
            )
        };
        if let Ok(out) = Command::new("osascript").args(["-e", &script]).output() {
            if out.status.success() {
                return String::from_utf8_lossy(&out.stdout).trim().to_string();
            }
        }
        return String::new();
    }

    #[cfg(target_os = "linux")]
    {
        let _ = start_dir;
        if command_exists("zenity") {
            let mut args = vec!["--file-selection", "--title", title];
            if is_folder {
                args.push("--directory");
            }
            if let Ok(out) = Command::new("zenity").args(&args).output() {
                if out.status.success() {
                    return String::from_utf8_lossy(&out.stdout).trim().to_string();
                }
            }
        } else if command_exists("kdialog") {
            let mode = if is_folder { "--getexistingdirectory" } else { "--getopenfilename" };
            if let Ok(out) = Command::new("kdialog").args([mode, ".", "--title", title]).output() {
                if out.status.success() {
                    return String::from_utf8_lossy(&out.stdout).trim().to_string();
                }
            }
        }
        String::new()
    }
}

/// Detects system UI language ("fr" or "en").
pub fn detect_system_language() -> &'static str {
    for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = std::env::var(var) {
            if val.to_ascii_lowercase().starts_with("fr") {
                return "fr";
            }
        }
    }
    "en"
}

#[cfg(target_os = "windows")]
mod win32 {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        pub fn GetConsoleWindow() -> isize;
        pub fn GetConsoleProcessList(list: *mut u32, count: u32) -> u32;
        pub fn GetStdHandle(which: u32) -> isize;
        pub fn SetHandleInformation(handle: isize, mask: u32, flags: u32) -> i32;
    }
    #[link(name = "user32")]
    unsafe extern "system" {
        pub fn ShowWindow(hwnd: isize, cmd: i32) -> i32;
        pub fn EnumWindows(cb: unsafe extern "system" fn(isize, isize) -> i32, param: isize) -> i32;
        pub fn IsWindowVisible(hwnd: isize) -> i32;
        pub fn GetWindowTextW(hwnd: isize, buf: *mut u16, len: i32) -> i32;
    }
}

/// Hides the console window when this process is its only user (launched from a shortcut or a
/// startup .cmd), never a terminal the user typed in. Children keep sharing the hidden console,
/// so console tools they start (docker, tailscale...) open no window either.
pub fn hide_own_console() {
    #[cfg(target_os = "windows")]
    unsafe {
        let mut pids = [0u32; 4];
        let hwnd = win32::GetConsoleWindow();
        if hwnd != 0 && win32::GetConsoleProcessList(pids.as_mut_ptr(), 4) == 1 {
            win32::ShowWindow(hwnd, 0); // SW_HIDE
        }
    }
}

/// Stops children from inheriting this process's stdout/stderr (a caller piping our output would
/// otherwise wait for the long-running server child to exit). Only for short CLI commands.
pub fn stop_std_handle_inheritance() {
    #[cfg(target_os = "windows")]
    unsafe {
        // STD_OUTPUT_HANDLE = -11, STD_ERROR_HANDLE = -12; HANDLE_FLAG_INHERIT = 1.
        for which in [-11i32 as u32, -12i32 as u32] {
            let h = win32::GetStdHandle(which);
            if h != 0 && h != -1 {
                win32::SetHandleInformation(h, 1, 0);
            }
        }
    }
}

/// True if a visible top-level window title starts with `prefix`. Non-Windows: always true
/// (shortcut: no window watchdog there; the UI stops with Ctrl+C or its terminal).
pub fn visible_window_starts_with(prefix: &str) -> bool {
    #[cfg(target_os = "windows")]
    {
        struct Search {
            prefix: Vec<u16>,
            found: bool,
        }
        unsafe extern "system" fn each(hwnd: isize, param: isize) -> i32 {
            let s = unsafe { &mut *(param as *mut Search) };
            if unsafe { win32::IsWindowVisible(hwnd) } != 0 {
                let mut buf = [0u16; 256];
                let n = unsafe { win32::GetWindowTextW(hwnd, buf.as_mut_ptr(), 256) }.max(0) as usize;
                if buf[..n].starts_with(&s.prefix) {
                    s.found = true;
                    return 0;
                }
            }
            1
        }
        let mut s = Search { prefix: prefix.encode_utf16().collect(), found: false };
        unsafe { win32::EnumWindows(each, &mut s as *mut Search as isize) };
        s.found
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = prefix;
        true
    }
}

/// Returns the PID of the process listening on TCP `port` (any local address), if any.
pub fn listening_pid(port: u16) -> Option<u32> {
    #[cfg(target_os = "windows")]
    {
        // Numeric columns are not localized: "TCP  127.0.0.1:9494  0.0.0.0:0  LISTENING  1234".
        let out = Command::new("netstat").args(["-ano", "-p", "TCP"]).output().ok()?;
        let suffix = format!(":{port}");
        String::from_utf8_lossy(&out.stdout).lines().find_map(|l| {
            let p: Vec<&str> = l.split_whitespace().collect();
            (p.len() >= 5 && p[0] == "TCP" && p[1].ends_with(&suffix) && (p[2] == "0.0.0.0:0" || p[2] == "[::]:0"))
                .then(|| p[p.len() - 1].parse().ok())
                .flatten()
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        let out = Command::new("lsof")
            .args(["-t", &format!("-iTCP:{port}"), "-sTCP:LISTEN"])
            .output()
            .ok()?;
        String::from_utf8_lossy(&out.stdout).lines().find_map(|l| l.trim().parse().ok())
    }
}

/// Kills a process tree cleanly across platforms.
pub fn kill_process_tree(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &format!("-{pid}")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let _ = Command::new("kill")
            .args(["-KILL", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}
