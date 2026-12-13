//! Tauri shell.
//!
//! The shell owns exactly four things: the window, the tray icon, system
//! notifications, and starting the engine. Everything else — chat intake, rules,
//! the never-ask policy engine, SQLite, the ACP client — lives in
//! `engine/`, which is also runnable headless for browser development.
//!
//! Closing the window hides it to the tray instead of exiting, because the whole
//! point of a desktop client here is to keep watching chat while you are not
//! looking at it.

pub mod engine;
pub mod watchdog;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, WindowEvent};

fn start_engine() {
    std::thread::spawn(|| {
        let rt = match tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
        {
            Ok(rt) => rt,
            Err(e) => {
                eprintln!("[engine] runtime init failed: {e}");
                return;
            }
        };
        rt.block_on(async {
            engine::http::serve().await;
        });
    });
}

fn build_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let demo = MenuItem::with_id(app, "demo", "模拟一条诊断消息", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 AgentDesk", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &demo, &quit])?;

    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("AgentDesk · 聊天诊断台")
        .menu(&menu)
        .show_menu_on_left_click(false);

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
            }
            "demo" => {
                std::thread::spawn(|| {
                    let rt = match tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                    {
                        Ok(rt) => rt,
                        Err(_) => return,
                    };
                    rt.block_on(async {
                        if let Ok(resp) = post_demo().await {
                            println!("[tray] demo triggered: {resp}");
                        }
                    });
                });
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
            }
        })
        .build(app)?;
    Ok(())
}

/// Decide what the window should load.
///
/// 1. `AGENTDESK_UI_URL` — explicit override
/// 2. a live Vite server on 5183 — dev
/// 3. embedded `index.html` — packaged build
///
/// Without step 3 the NSIS installer produces an app that white-screens, because
/// a packaged install has no dev server to point at.
fn ui_target() -> tauri::WebviewUrl {
    use tauri::WebviewUrl;

    if let Ok(raw) = std::env::var("AGENTDESK_UI_URL") {
        if let Ok(url) = raw.parse() {
            return WebviewUrl::External(url);
        }
    }
    if port_open("127.0.0.1:5183") {
        if let Ok(url) = "http://127.0.0.1:5183".parse() {
            return WebviewUrl::External(url);
        }
    }
    WebviewUrl::App("index.html".into())
}

fn port_open(addr: &str) -> bool {
    use std::net::ToSocketAddrs;
    let Ok(mut addrs) = addr.to_socket_addrs() else {
        return false;
    };
    let Some(sa) = addrs.next() else {
        return false;
    };
    std::net::TcpStream::connect_timeout(&sa, std::time::Duration::from_millis(120)).is_ok()
}

/// Create the main window, logging the precise failure reason.
///
/// WebView2 needs a writable data directory; its default lives under
/// %LOCALAPPDATA%. We point it at an explicit workspace path so the failure mode
/// is "our path is not writable" rather than an opaque access-denied from the
/// runtime's own bookkeeping.
fn create_main_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    use tauri::WebviewWindowBuilder;

    let target = ui_target();
    let data_dir = data_dir().join("webview2");
    let _ = std::fs::create_dir_all(&data_dir);

    let mut builder = WebviewWindowBuilder::new(app, "main", target)
        .title("AgentDesk")
        .inner_size(1280.0, 820.0)
        .min_inner_size(1024.0, 680.0)
        .decorations(false)
        .resizable(true)
        .center();

    builder = builder.data_directory(data_dir.clone());

    match builder.build() {
        Ok(w) => {
            eprintln!("[shell] window created (data dir: {})", data_dir.display());
            Some(w)
        }
        Err(e) => {
            eprintln!("[shell] window create failed: {e}");
            eprintln!("[shell] data dir: {}", data_dir.display());
            None
        }
    }
}

/// Where WebView2 keeps its profile.
///
/// This MUST be a writable directory that we control. Leaving it to the runtime
/// default produced an opaque `拒绝访问 (os error 5)` during window creation on
/// this machine; pointing it at %LOCALAPPDATA% (or a workspace path) fixes it.
fn data_dir() -> std::path::PathBuf {
    if let Ok(p) = std::env::var("AGENTDESK_DATA_DIR") {
        return std::path::PathBuf::from(p);
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let p = std::path::PathBuf::from(local).join("AgentDesk");
        if std::fs::create_dir_all(&p).is_ok() {
            return p;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            let p = d.join("agentdesk-data");
            if std::fs::create_dir_all(&p).is_ok() {
                return p;
            }
        }
    }
    std::path::PathBuf::from("agentdesk-data")
}

/// 启动时预创建通知窗口（隐藏）：运行时窗口创建会卡在主线程，必须在 setup 里建。
fn create_notify_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    use tauri::{Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder};

    let target = match ui_target() {
        WebviewUrl::External(url) => {
            let base = url.as_str().trim_end_matches('/').to_string();
            WebviewUrl::External(format!("{base}#/notify").parse().ok()?)
        }
        other => other,
    };
    // 与主窗口共用 WebView2 数据目录：独立目录会起第二个浏览器进程，
    // CDP 调试端口与渲染环境都不共享（实测页面不渲染）。
    let dir = data_dir().join("webview2");
    let _ = std::fs::create_dir_all(&dir);

    match WebviewWindowBuilder::new(app, "notify", target)
        .title("AgentDesk 通知")
        .inner_size(380.0, 170.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .resizable(false)
        .focused(false)
        .focusable(false)
        // 窗口 + webview 两层背景都透明，否则卡片周围会露出一块白底
        .background_color(tauri::window::Color(0, 0, 0, 0))
        // macOS 风格通知：Windows 上用 Acrylic（模糊 + 灰色底），
        // 卡片本身再叠一层半透明灰，形成"灰玻璃"效果。
        .effects(
            tauri::window::EffectsBuilder::new()
                .effect(tauri::window::Effect::Acrylic)
                .radius(14.0)
                .build(),
        )
        .data_directory(dir.clone())
        .build()
    {
        Ok(w) => {
            if let Some(mon) = app.primary_monitor().ok().flatten() {
                let scale = mon.scale_factor();
                let size = w
                    .outer_size()
                    .unwrap_or(tauri::PhysicalSize::new(380, 170));
                let margin = (24.0 * scale).round() as i32;
                let taskbar = (48.0 * scale).round() as i32;
                let x = mon.position().x + margin;
                let y = mon.position().y + mon.size().height as i32
                    - size.height as i32
                    - margin
                    - taskbar;
                let _ = w.set_position(PhysicalPosition::new(x, y));
            }
            Some(w)
        }
        Err(e) => {
            eprintln!("[shell] notify window create failed: {e}");
            None
        }
    }
}

/// 显示预创建的通知窗口（位置已在 setup 里算好）。
#[tauri::command]
fn show_notify_window(app: tauri::AppHandle) -> Result<(), String> {
    let w = app
        .get_webview_window("notify")
        .ok_or_else(|| "notify window missing".to_string())?;
    w.show().map_err(|e| e.to_string())?;
    let _ = w.set_always_on_top(true);
    Ok(())
}

/// 报告通知窗口的真实屏幕几何（测试与排障用）。
#[tauri::command]
fn notify_geometry(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let w = app
        .get_webview_window("notify")
        .ok_or_else(|| "notify window missing".to_string())?;
    let pos = w.outer_position().map_err(|e| e.to_string())?;
    let size = w.outer_size().map_err(|e| e.to_string())?;
    Ok(serde_json::json!({
        "x": pos.x,
        "y": pos.y,
        "width": size.width,
        "height": size.height,
        "visible": w.is_visible().unwrap_or(false),
        "focused": w.is_focused().unwrap_or(false),
    }))
}

/// Declare per-monitor-v2 DPI awareness before any window is created.
///
/// A plain `cargo build` binary carries no application manifest, so Windows
/// treats it as DPI-unaware and bitmap-scales the whole window: everything looks
/// ~2× too large and the layout is clipped on the right. `tauri build` embeds a
/// manifest with this setting; for `cargo run`/`cargo build` we set it by hand.
#[cfg(windows)]
fn enforce_dpi_awareness() {
    #[link(name = "user32")]
    extern "system" {
        fn SetProcessDpiAwarenessContext(ctx: isize) -> i32;
    }
    const PER_MONITOR_AWARE_V2: isize = -4;
    unsafe {
        let _ = SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2);
    }
}

#[cfg(not(windows))]
fn enforce_dpi_awareness() {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    enforce_dpi_awareness();

    let mut builder = tauri::Builder::default();

    // The notification plugin performs OS-level setup (app id / toast manager)
    // that some locked-down Windows sessions refuse. Keep it optional so a
    // denied notification subsystem cannot take the whole app down.
    if std::env::var("AGENTDESK_NO_NOTIFY").is_err() {
        builder = builder.plugin(tauri_plugin_notification::init());
    }

    builder
        .invoke_handler(tauri::generate_handler![show_notify_window, notify_geometry])
        .setup(|app| {
            // Point the engine at bundled resources before it starts, so a
            // packaged install uses the shipped bridge script and skills instead
            // of looking next to a dev checkout.
            if let Ok(dir) = app.path().resource_dir() {
                let bridge = dir.join("scripts").join("acp-bridge.mjs");
                if bridge.is_file() && std::env::var("AGENTDESK_BRIDGE").is_err() {
                    std::env::set_var("AGENTDESK_BRIDGE", &bridge);
                    eprintln!("[shell] bridge: {}", bridge.display());
                }
                let skills = dir.join("skills");
                if skills.is_dir() && std::env::var("AGENTDESK_SKILLS_DIR").is_err() {
                    std::env::set_var("AGENTDESK_SKILLS_DIR", &skills);
                    eprintln!("[shell] skills: {}", skills.display());
                }
            }

            start_engine();

            // Window is created manually (config declares none) so a failure
            // surfaces the real Win32 error instead of Tauri's generic
            // "Failed to setup app".
            if let Some(w) = create_main_window(app.handle()) {
                let _ = w.set_focus();
            }
            let _ = create_notify_window(app.handle());

            if let Err(e) = build_tray(app.handle()) {
                eprintln!("[shell] tray unavailable ({e}) — continuing without it");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // keep the engine alive in the tray
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running AgentDesk");
}

/// Minimal blocking HTTP POST without pulling in an HTTP crate.
async fn post_demo() -> Result<String, String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let addr = "127.0.0.1:8021";
    let mut stream = tokio::net::TcpStream::connect(addr)
        .await
        .map_err(|e| e.to_string())?;
    let req = format!(
        "POST /api/chat/demo HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
    );
    stream.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
    let mut buf = String::new();
    stream.read_to_string(&mut buf).await.map_err(|e| e.to_string())?;
    Ok(buf.lines().next().unwrap_or("").to_string())
}
