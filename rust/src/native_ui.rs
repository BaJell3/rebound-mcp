use std::fs;

use anyhow::Result;
use serde_json::{json, Map};
use tao::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::{Icon as WindowIcon, Window, WindowBuilder};
use tray_icon::menu::{Menu, MenuEvent, MenuItem};
use tray_icon::{Icon as TrayIconImg, MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use wry::{WebContext, WebView, WebViewBuilder};
#[cfg(target_os = "windows")]
use wry::{WebViewBuilderExtWindows, WebViewExtWindows};

use crate::config::{easy_mcp_home, load_config, load_json_object, local_state_dir, save_config_patch, ui_server_file};
use crate::platform::{confirm_yes_no, detect_system_language};
use crate::supervisor::read_box_state;
use crate::ui::{list_running_instances, shutdown_all_services, translate_ui_text};

#[derive(Debug)]
enum UserEvent {
    ShowWindow,
    OpenBrowser,
    QuitApp,
}

fn decode_app_icon_rgba() -> Option<(Vec<u8>, u32, u32)> {
    let bytes = include_bytes!("../../interface/icone.png");
    let img = image::load_from_memory(bytes).ok()?.into_rgba8();
    let (w, h) = img.dimensions();
    Some((img.into_raw(), w, h))
}

fn is_local_ui_url(url: &str, port: u16) -> bool {
    let local_ip = format!("http://127.0.0.1:{port}");
    let local_host = format!("http://localhost:{port}");
    url.starts_with(&local_ip) || url.starts_with(&local_host) || url.starts_with("about:") || url.starts_with("blob:")
}

fn save_window_geometry(width: u32, height: u32, x: i32, y: i32) {
    if width < 320 || height < 240 {
        return;
    }
    let mut cfg = load_config();
    let ui_obj = cfg.entry("ui").or_insert_with(|| json!({}));
    if let Some(m) = ui_obj.as_object_mut() {
        m.insert("width".into(), json!(width));
        m.insert("height".into(), json!(height));
        m.insert("x".into(), json!(x));
        m.insert("y".into(), json!(y));
    }
    let mut patch = Map::new();
    if let Some(u) = cfg.get("ui") {
        patch.insert("ui".into(), u.clone());
    }
    let _ = save_config_patch(patch);
}

fn create_webview<'a>(window: &'a Window, web_context: &'a mut WebContext, url: &str, port: u16) -> Result<WebView> {
    let builder = WebViewBuilder::new_with_web_context(web_context)
        .with_url(url)
        .with_clipboard(true)
        .with_devtools(cfg!(debug_assertions))
        .with_navigation_handler(move |nav_url| {
            if is_local_ui_url(&nav_url, port) {
                true
            } else {
                let _ = webbrowser::open(&nav_url);
                false
            }
        })
        .with_new_window_req_handler(move |new_url, _features| {
            if !new_url.is_empty() && !new_url.starts_with("about:") {
                let _ = webbrowser::open(&new_url);
            }
            wry::NewWindowResponse::Deny
        });

    #[cfg(target_os = "windows")]
    let builder = builder.with_additional_browser_args(
        "--in-process-gpu --renderer-process-limit=1 --disable-webgl --disable-gpu-shader-disk-cache --disk-cache-size=2097152 --media-cache-size=2097152 --disable-extensions --disable-sync --disable-background-networking --disable-component-update --disable-default-apps --disable-speech-api --disable-breakpad --disable-crash-reporter --disable-metrics --disable-metrics-reporting --no-pings --disable-domain-reliability --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,Translate,OptimizationHints,MediaRouter,BackForwardCache,SpareRendererForSitePerProcess --js-flags=--max-old-space-size=256",
    );

    // On Linux, `build_gtk` works on both Wayland and X11 (`build(window)` only supports X11).
    #[cfg(target_os = "linux")]
    let wv = {
        use tao::platform::unix::WindowExtUnix;
        use wry::WebViewBuilderExtUnix;
        if let Some(vbox) = window.default_vbox() {
            builder.build_gtk(vbox)
        } else {
            builder.build_gtk(window.gtk_window())
        }
        .map_err(|e| anyhow::anyhow!("WebKitGTK init error: {e}"))?
    };

    #[cfg(not(target_os = "linux"))]
    let wv = builder
        .build(window)
        .map_err(|e| anyhow::anyhow!("WebView init error: {e}"))?;

    #[cfg(target_os = "windows")]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows_core::Interface;
        if let Ok(wv19) = wv.webview().cast::<ICoreWebView2_19>() {
            unsafe {
                let _ = wv19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
            }
        }
    }

    Ok(wv)
}

#[cfg(target_os = "macos")]
fn init_macos_app_menu(is_fr: bool) -> Menu {
    use tray_icon::menu::{PredefinedMenuItem, Submenu};
    let app_menu = Menu::new();
    let app_sub = Submenu::with_items(
        "rebound-mcp",
        true,
        &[
            &PredefinedMenuItem::hide(Some(if is_fr { "Masquer rebound-mcp" } else { "Hide rebound-mcp" })),
            &PredefinedMenuItem::hide_others(None),
            &PredefinedMenuItem::separator(),
            &PredefinedMenuItem::close_window(Some(if is_fr { "Fermer la fenetre" } else { "Close Window" })),
            &PredefinedMenuItem::quit(Some(if is_fr { "Quitter rebound-mcp" } else { "Quit rebound-mcp" })),
        ],
    );
    let edit_sub = Submenu::with_items(
        if is_fr { "Edition" } else { "Edit" },
        true,
        &[
            &PredefinedMenuItem::undo(None),
            &PredefinedMenuItem::redo(None),
            &PredefinedMenuItem::separator(),
            &PredefinedMenuItem::cut(None),
            &PredefinedMenuItem::copy(None),
            &PredefinedMenuItem::paste(None),
            &PredefinedMenuItem::select_all(None),
        ],
    );
    if let Ok(sub) = app_sub {
        let _ = app_menu.append(&sub);
    }
    if let Ok(sub) = edit_sub {
        let _ = app_menu.append(&sub);
    }
    app_menu.init_for_nsapp();
    app_menu
}

fn detect_ui_lang() -> String {
    let prefs = load_json_object(&easy_mcp_home().join("interface.json"));
    if let Some(l) = prefs.get("langue").and_then(|v| v.as_str()) {
        if l == "fr" || l == "en" {
            return l.to_string();
        }
    }
    detect_system_language().to_string()
}

fn is_tray_enabled() -> bool {
    load_config()
        .get("ui")
        .and_then(|u| u.get("trayIcon"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

pub fn run_native_window(rt: tokio::runtime::Handle, port: u16, token: String) -> Result<()> {
    let url = format!("http://127.0.0.1:{port}/?t={token}&native=1");
    let browser_url = format!("http://127.0.0.1:{port}/?t={token}");
    let cfg = load_config();
    let ui = cfg.get("ui").and_then(|v| v.as_object());
    let saved_size = ui.and_then(|m| {
        let w = m.get("width").and_then(|v| v.as_u64())?;
        let h = m.get("height").and_then(|v| v.as_u64())?;
        if (360..=7680).contains(&w) && (320..=4320).contains(&h) {
            Some(PhysicalSize::new(w as u32, h as u32))
        } else {
            None
        }
    });
    let init_pos = ui.and_then(|m| {
        let x = m.get("x").and_then(|v| v.as_i64())?;
        let y = m.get("y").and_then(|v| v.as_i64())?;
        if (-3840..=7680).contains(&x) && (-2160..=4320).contains(&y) {
            Some(PhysicalPosition::new(x as i32, y as i32))
        } else {
            None
        }
    });

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let icon_rgba = decode_app_icon_rgba();
    let win_icon = icon_rgba
        .as_ref()
        .and_then(|(rgba, w, h)| WindowIcon::from_rgba(rgba.clone(), *w, *h).ok());

    let mut wb = WindowBuilder::new()
        .with_title("rebound-mcp")
        .with_min_inner_size(LogicalSize::new(360.0, 320.0));
    wb = match saved_size {
        Some(phys) => wb.with_inner_size(phys),
        None => wb.with_inner_size(LogicalSize::new(1320.0, 840.0)),
    };
    if let Some(ic) = win_icon {
        wb = wb.with_window_icon(Some(ic));
    }
    if let Some(pos) = init_pos {
        wb = wb.with_position(pos);
    }
    let window = wb
        .build(&event_loop)
        .map_err(|e| anyhow::anyhow!("Native window error: {e}"))?;

    // Keep WebView user data under local_state_dir() ("webview2" on Windows for existing state, "webview" elsewhere)
    let wv_dir = local_state_dir().join(if cfg!(target_os = "windows") { "webview2" } else { "webview" });
    let _ = fs::create_dir_all(&wv_dir);
    let mut web_context = WebContext::new(Some(wv_dir));

    let mut webview: Option<WebView> = Some(create_webview(&window, &mut web_context, &url, port)?);

    // System Tray (close hides to tray and unloads WebView -> 0 MB browser RAM in background)
    let is_fr = detect_ui_lang() == "fr";
    #[cfg(target_os = "macos")]
    let _macos_menu = init_macos_app_menu(is_fr);

    let menu = Menu::new();
    let item_show = MenuItem::new(if is_fr { "Ouvrir rebound-mcp" } else { "Open rebound-mcp" }, true, None);
    let item_browser = MenuItem::new(if is_fr { "Ouvrir dans le navigateur" } else { "Open in browser" }, true, None);
    let item_quit = MenuItem::new(if is_fr { "Quitter" } else { "Quit" }, true, None);
    let show_id = item_show.id().clone();
    let browser_id = item_browser.id().clone();
    let quit_id = item_quit.id().clone();
    let _ = menu.append(&item_show);
    let _ = menu.append(&item_browser);
    let _ = menu.append(&item_quit);

    let mut tray_icon = if is_tray_enabled() {
        icon_rgba
            .and_then(|(rgba, w, h)| TrayIconImg::from_rgba(rgba, w, h).ok())
            .and_then(|ic| {
                TrayIconBuilder::new()
                    .with_tooltip("rebound-mcp")
                    .with_icon(ic)
                    .with_menu(Box::new(menu))
                    .build()
                    .ok()
            })
    } else {
        None
    };

    let proxy_tray = proxy.clone();
    TrayIconEvent::set_event_handler(Some(move |ev| {
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } = ev
        {
            let _ = proxy_tray.send_event(UserEvent::ShowWindow);
        }
    }));

    let proxy_menu = proxy.clone();
    MenuEvent::set_event_handler(Some(move |ev: MenuEvent| {
        if ev.id == show_id {
            let _ = proxy_menu.send_event(UserEvent::ShowWindow);
        } else if ev.id == browser_id {
            let _ = proxy_menu.send_event(UserEvent::OpenBrowser);
        } else if ev.id == quit_id {
            let _ = proxy_menu.send_event(UserEvent::QuitApp);
        }
    }));

    let native_url = url.clone();
    let mut last_size = window.inner_size();
    let mut last_pos = window.outer_position().unwrap_or(PhysicalPosition::new(80, 60));

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::Reopen {
                has_visible_windows: false,
                ..
            } => {
                if webview.is_none() {
                    if let Ok(wv) = create_webview(&window, &mut web_context, &native_url, port) {
                        webview = Some(wv);
                    }
                }
                window.set_visible(true);
                window.set_minimized(false);
                window.set_focus();
            }
            Event::UserEvent(UserEvent::ShowWindow) => {
                if webview.is_none() {
                    if let Ok(wv) = create_webview(&window, &mut web_context, &native_url, port) {
                        webview = Some(wv);
                    }
                }
                window.set_visible(true);
                window.set_minimized(false);
                window.set_focus();
            }
            Event::UserEvent(UserEvent::OpenBrowser) => {
                let _ = webbrowser::open(&browser_url);
            }
            Event::UserEvent(UserEvent::QuitApp) => {
                save_window_geometry(last_size.width, last_size.height, last_pos.x, last_pos.y);
                let _ = fs::remove_file(ui_server_file());
                webview = None;
                *control_flow = ControlFlow::Exit;
            }
            Event::WindowEvent { event, .. } => match event {
                WindowEvent::Resized(sz) => {
                    if sz.width >= 320 && sz.height >= 240 {
                        last_size = sz;
                    }
                }
                WindowEvent::Moved(pos) => {
                    last_pos = pos;
                }
                WindowEvent::CloseRequested => {
                    save_window_geometry(last_size.width, last_size.height, last_pos.x, last_pos.y);
                    if is_tray_enabled() && tray_icon.is_some() {
                        // Drop WebView2 processes completely while minimized to tray (0 MB browser RAM)
                        webview = None;
                        window.set_visible(false);
                    } else {
                        let lang = detect_ui_lang();
                        let instances = list_running_instances();
                        let has_sandbox = read_box_state().is_some() || instances.iter().any(|i| i.sandbox);
                        let title = translate_ui_text(&lang, "nat.rs.close_all_title", &[]);
                        let msg = if has_sandbox {
                            translate_ui_text(
                                &lang,
                                "nat.rs.close_all_msg",
                                &[("instances", instances.len().to_string())],
                            )
                        } else if !instances.is_empty() {
                            translate_ui_text(
                                &lang,
                                "nat.rs.close_all_msg_nosandbox",
                                &[("instances", instances.len().to_string())],
                            )
                        } else {
                            translate_ui_text(&lang, "nat.rs.close_all_msg_idle", &[])
                        };
                        if !confirm_yes_no(&title, &msg) {
                            return;
                        }
                        tray_icon = None;
                        webview = None;
                        window.set_visible(false);
                        rt.block_on(shutdown_all_services());
                        let _ = fs::remove_file(ui_server_file());
                        *control_flow = ControlFlow::Exit;
                    }
                }
                _ => {}
            },
            _ => {}
        }
    });
}
