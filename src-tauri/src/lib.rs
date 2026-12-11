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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();

    // The notification plugin performs OS-level setup (app id / toast manager)
    // that some locked-down Windows sessions refuse. Keep it optional so a
    // denied notification subsystem cannot take the whole app down.
    if std::env::var("AGENTDESK_NO_NOTIFY").is_err() {
        builder = builder.plugin(tauri_plugin_notification::init());
    }

    builder
        .setup(|app| {
            start_engine();

            // The tray is a convenience, not a requirement: some locked-down
            // Windows sessions refuse tray registration outright. Never let that
            // take the whole app down.
            if let Err(e) = build_tray(app.handle()) {
                eprintln!("[shell] tray unavailable ({e}) — continuing without it");
            }

            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_focus();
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
