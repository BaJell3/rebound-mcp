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

/// Opens a folder in the OS file manager (Explorer / Finder / xdg-open).
pub fn open_folder_in_explorer(dir: &Path) {
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("explorer.exe").arg(dir).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(dir).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = Command::new("xdg-open").arg(dir).spawn();
    }
}

/// Copies UTF-8 text to the OS clipboard natively (Win32 Unicode clipboard on Windows, no subprocess).
pub fn copy_to_clipboard(text: &str) -> bool {
    #[cfg(target_os = "windows")]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::Foundation::{GlobalFree, HANDLE};
        use windows::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData};
        use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
        use windows::Win32::System::Ole::CF_UNICODETEXT;

        let wide: Vec<u16> = OsStr::new(text).encode_wide().chain(std::iter::once(0)).collect();
        let byte_len = wide.len() * std::mem::size_of::<u16>();
        unsafe {
            let mut opened = false;
            for _ in 0..5 {
                if OpenClipboard(None).is_ok() {
                    opened = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            if !opened {
                return false;
            }
            let _ = EmptyClipboard();
            let Ok(hmem) = GlobalAlloc(GMEM_MOVEABLE, byte_len) else {
                let _ = CloseClipboard();
                return false;
            };
            let ptr = GlobalLock(hmem) as *mut u16;
            if ptr.is_null() {
                let _ = GlobalFree(Some(hmem));
                let _ = CloseClipboard();
                return false;
            }
            std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
            let _ = GlobalUnlock(hmem);
            let ok = SetClipboardData(CF_UNICODETEXT.0 as u32, Some(HANDLE(hmem.0))).is_ok();
            if !ok {
                let _ = GlobalFree(Some(hmem));
            }
            let _ = CloseClipboard();
            return ok;
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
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
}

/// Returns true if an executable is available on PATH (pure Rust PATH lookup, no subprocess).
pub fn command_exists(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return false;
    }
    let p = Path::new(trimmed);
    if p.components().count() > 1 {
        return p.is_file();
    }
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    #[cfg(target_os = "windows")]
    let exts: Vec<String> = {
        let has_ext = p.extension().is_some();
        if has_ext {
            vec![String::new()]
        } else {
            std::env::var("PATHEXT")
                .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string())
                .split(';')
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .collect()
        }
    };
    for dir in std::env::split_paths(&path_var) {
        #[cfg(target_os = "windows")]
        {
            for ext in &exts {
                let candidate = if ext.is_empty() {
                    dir.join(trimmed)
                } else {
                    dir.join(format!("{trimmed}{ext}"))
                };
                if candidate.is_file() {
                    return true;
                }
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            if dir.join(trimmed).is_file() {
                return true;
            }
        }
    }
    false
}

/// Opens a native OS folder or file picker dialog (Win32 COM IFileOpenDialog on Windows, zero PowerShell).
pub fn pick_path_native(kind: &str, start_dir: &str, title: &str) -> String {
    let is_folder = kind == "dossier" || kind == "folder";

    #[cfg(target_os = "windows")]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows::core::{PCWSTR, PWSTR};
        use windows::Win32::System::Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
        };
        use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
        use windows::Win32::UI::Shell::{
            FileOpenDialog, IFileOpenDialog, IShellItem, SHCreateItemFromParsingName,
            FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_PATHMUSTEXIST,
            FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
        };
        use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

        fn to_wide(s: &str) -> Vec<u16> {
            OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
        }

        unsafe {
            let co_hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
            let should_uninit = co_hr.is_ok();
            let result = (|| -> windows::core::Result<String> {
                let dialog: IFileOpenDialog =
                    CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
                let mut opts = dialog.GetOptions()?;
                opts |= FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR;
                if is_folder {
                    opts |= FOS_PICKFOLDERS;
                } else {
                    opts |= FOS_FILEMUSTEXIST;
                }
                dialog.SetOptions(opts)?;

                if !title.is_empty() {
                    let title_w = to_wide(title);
                    let _ = dialog.SetTitle(PCWSTR(title_w.as_ptr()));
                }

                if !is_folder {
                    let n1 = to_wide("JSON (*.json)");
                    let s1 = to_wide("*.json");
                    let n2 = to_wide("All files (*.*)");
                    let s2 = to_wide("*.*");
                    let filters = [
                        COMDLG_FILTERSPEC {
                            pszName: PCWSTR(n1.as_ptr()),
                            pszSpec: PCWSTR(s1.as_ptr()),
                        },
                        COMDLG_FILTERSPEC {
                            pszName: PCWSTR(n2.as_ptr()),
                            pszSpec: PCWSTR(s2.as_ptr()),
                        },
                    ];
                    let _ = dialog.SetFileTypes(&filters);
                }

                if !start_dir.trim().is_empty() {
                    let p = Path::new(start_dir.trim());
                    let init_path = if p.is_dir() {
                        Some(p)
                    } else {
                        p.parent().filter(|par| par.is_dir())
                    };
                    if let Some(dir) = init_path {
                        let dir_w = to_wide(&dir.to_string_lossy());
                        if let Ok(item) =
                            SHCreateItemFromParsingName::<_, _, IShellItem>(PCWSTR(dir_w.as_ptr()), None)
                        {
                            let _ = dialog.SetFolder(&item);
                        }
                    }
                }

                let owner = GetForegroundWindow();
                if dialog.Show(Some(owner)).is_err() {
                    return Ok(String::new());
                }
                let item = dialog.GetResult()?;
                let raw: PWSTR = item.GetDisplayName(SIGDN_FILESYSPATH)?;
                let path = raw.to_string().unwrap_or_default();
                CoTaskMemFree(Some(raw.0 as *const _));
                Ok(path)
            })();
            if should_uninit {
                CoUninitialize();
            }
            return result.unwrap_or_default();
        }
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
            let low = val.to_ascii_lowercase();
            if low.starts_with("fr") {
                return "fr";
            }
            if low.starts_with("en") {
                return "en";
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        let lang_id = unsafe { win32::GetUserDefaultUILanguage() };
        if (lang_id & 0x03ff) == 0x0c {
            return "fr";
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
        pub fn GetUserDefaultUILanguage() -> u16;
    }
    #[link(name = "user32")]
    unsafe extern "system" {
        pub fn ShowWindow(hwnd: isize, cmd: i32) -> i32;
        pub fn EnumWindows(cb: unsafe extern "system" fn(isize, isize) -> i32, param: isize) -> i32;
        pub fn IsWindowVisible(hwnd: isize) -> i32;
        pub fn GetWindowTextW(hwnd: isize, buf: *mut u16, len: i32) -> i32;
        pub fn MessageBoxW(hwnd: isize, text: *const u16, caption: *const u16, flags: u32) -> i32;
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

/// Returns the PID of the process listening on TCP `port` (native Win32 GetExtendedTcpTable on Windows).
pub fn listening_pid(port: u16) -> Option<u32> {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Foundation::NO_ERROR;
        use windows::Win32::NetworkManagement::IpHelper::{
            GetExtendedTcpTable, MIB_TCP6TABLE_OWNER_PID, MIB_TCPTABLE_OWNER_PID,
            TCP_TABLE_OWNER_PID_LISTENER,
        };
        use windows::Win32::Networking::WinSock::{AF_INET, AF_INET6};

        unsafe {
            // IPv4 listeners
            let mut size = 0u32;
            let _ = GetExtendedTcpTable(
                None,
                &mut size,
                false,
                AF_INET.0 as u32,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            );
            if size > 0 {
                let mut buf = vec![0u8; size as usize];
                if GetExtendedTcpTable(
                    Some(buf.as_mut_ptr() as *mut _),
                    &mut size,
                    false,
                    AF_INET.0 as u32,
                    TCP_TABLE_OWNER_PID_LISTENER,
                    0,
                ) == NO_ERROR.0
                {
                    let tbl = &*(buf.as_ptr() as *const MIB_TCPTABLE_OWNER_PID);
                    let rows = std::slice::from_raw_parts(
                        tbl.table.as_ptr(),
                        tbl.dwNumEntries as usize,
                    );
                    for row in rows {
                        let p = u16::from_be((row.dwLocalPort & 0xFFFF) as u16);
                        if p == port {
                            return Some(row.dwOwningPid);
                        }
                    }
                }
            }
            // IPv6 listeners
            let mut size6 = 0u32;
            let _ = GetExtendedTcpTable(
                None,
                &mut size6,
                false,
                AF_INET6.0 as u32,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            );
            if size6 > 0 {
                let mut buf = vec![0u8; size6 as usize];
                if GetExtendedTcpTable(
                    Some(buf.as_mut_ptr() as *mut _),
                    &mut size6,
                    false,
                    AF_INET6.0 as u32,
                    TCP_TABLE_OWNER_PID_LISTENER,
                    0,
                ) == NO_ERROR.0
                {
                    let tbl = &*(buf.as_ptr() as *const MIB_TCP6TABLE_OWNER_PID);
                    let rows = std::slice::from_raw_parts(
                        tbl.table.as_ptr(),
                        tbl.dwNumEntries as usize,
                    );
                    for row in rows {
                        let p = u16::from_be((row.dwLocalPort & 0xFFFF) as u16);
                        if p == port {
                            return Some(row.dwOwningPid);
                        }
                    }
                }
            }
        }
        None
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

/// Shows a native Yes/No confirmation dialog (No is the default button).
/// Returns true if the user clicked Yes.
pub fn confirm_yes_no(title: &str, message: &str) -> bool {
    #[cfg(target_os = "windows")]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        let title_w: Vec<u16> = OsStr::new(title).encode_wide().chain(std::iter::once(0)).collect();
        let msg_w: Vec<u16> = OsStr::new(message).encode_wide().chain(std::iter::once(0)).collect();
        // MB_YESNO (0x4) | MB_ICONWARNING (0x30) | MB_DEFBUTTON2 (0x100) | MB_SETFOREGROUND (0x10000) | MB_TOPMOST (0x40000)
        const FLAGS: u32 = 0x0000_0004 | 0x0000_0030 | 0x0000_0100 | 0x0001_0000 | 0x0004_0000;
        const IDYES: i32 = 6;
        let res = unsafe { win32::MessageBoxW(0, msg_w.as_ptr(), title_w.as_ptr(), FLAGS) };
        res == IDYES
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (title, message);
        true
    }
}

/// Kills a process tree cleanly across platforms.
pub fn kill_process_tree(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(0x0800_0000)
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
