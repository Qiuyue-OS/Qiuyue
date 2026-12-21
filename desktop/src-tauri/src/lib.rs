mod paths;
mod proxy;
mod runtime;

use paths::resolve_launch_layout;
use proxy::{mark_close_notice_dismissed, read_close_notice_dismissed};
use runtime::{fetch_daemon_overview, send_pause_toggle, DaemonOverviewSnapshot, WebUiSupervisor};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, Url, WebviewWindow, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as AutostartExt};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

struct AppState {
    supervisor: Mutex<WebUiSupervisor>,
    quitting: AtomicBool,
    last_snapshot: Mutex<Option<DaemonOverviewSnapshot>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BootState {
    login_url: Option<String>,
    error: Option<String>,
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[tauri::command]
fn get_boot_state(state: State<'_, Arc<AppState>>) -> BootState {
    let guard = state.supervisor.lock().unwrap();
    BootState {
        login_url: guard.info().map(|info| info.login_url.clone()),
        error: guard.last_error().map(|e| e.to_string()),
    }
}

#[tauri::command]
fn retry_boot(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    let mut guard = state.supervisor.lock().map_err(|_| "State lock poisoned.".to_string())?;
    guard.start().map(|_| ())
}

/// Provide the per-session WebUI token exclusively to our trusted loopback WebUI origin
/// so `login.js` can submit the standard same-origin `POST /login` form (ADR-0020).
#[tauri::command]
fn consume_session_token(window: WebviewWindow, state: State<'_, Arc<AppState>>) -> Result<String, String> {
    let current_url = window
        .url()
        .map_err(|e| format!("Could not inspect active URL: {e}"))?;
    let host = current_url.host_str().unwrap_or("");
    let guard = state
        .supervisor
        .lock()
        .map_err(|_| "State lock poisoned.".to_string())?;
    let info = guard
        .info()
        .ok_or_else(|| "Local WebUI is not ready yet.".to_string())?;

    let is_loopback = host == "127.0.0.1" || host == "localhost";
    let port_matches = current_url.port_or_known_default() == Some(info.port);
    if !is_loopback || !port_matches {
        return Err("Refusing to provide session token to an untrusted origin.".to_string());
    }
    Ok(info.token.clone())
}

#[tauri::command]
fn open_data_dir(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<(), String> {
    let data_dir = {
        let guard = state
            .supervisor
            .lock()
            .map_err(|_| "State lock poisoned.".to_string())?;
        guard.layout().data_dir.clone()
    };
    app.opener()
        .open_path(data_dir.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("Failed to open data directory: {e}"))
}

#[tauri::command]
fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("Only http:// and https:// URLs may be opened externally.".to_string());
    }
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| format!("Failed to open URL: {e}"))
}

#[tauri::command]
fn apply_proxy_settings(window: WebviewWindow, state: State<'_, Arc<AppState>>) -> Result<(), String> {
    let next_login_url = {
        let mut guard = state
            .supervisor
            .lock()
            .map_err(|_| "State lock poisoned.".to_string())?;
        let started = guard.start()?;
        started.login_url
    };
    let parsed = Url::parse(&next_login_url).map_err(|e| format!("Invalid WebUI URL: {e}"))?;
    window
        .navigate(parsed)
        .map_err(|e| format!("Failed to reload WebUI after proxy update: {e}"))
}

#[tauri::command]
fn get_autostart(app: AppHandle) -> Result<bool, String> {
    app.autolaunch()
        .is_enabled()
        .map_err(|e| format!("Failed to query autostart state: {e}"))
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let manager = app.autolaunch();
    if enabled {
        manager
            .enable()
            .map_err(|e| format!("Failed to enable autostart: {e}"))?;
    } else {
        manager
            .disable()
            .map_err(|e| format!("Failed to disable autostart: {e}"))?;
    }
    Ok(enabled)
}

fn perform_graceful_quit(app: &AppHandle, state: &Arc<AppState>) {
    if state.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    let app_handle = app.clone();
    let state_clone = Arc::clone(state);
    std::thread::spawn(move || {
        if let Ok(mut guard) = state_clone.supervisor.lock() {
            guard.stop_gracefully();
        }
        app_handle.exit(0);
    });
}

#[tauri::command]
fn quit_app(app: AppHandle, state: State<'_, Arc<AppState>>) {
    perform_graceful_quit(&app, &state);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![]),
        ))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let resource_dir = app.path().resource_dir().ok();
            let layout = resolve_launch_layout(resource_dir.as_deref())
                .map_err(|e| std::io::Error::other(e))?;

            let shared_state = Arc::new(AppState {
                supervisor: Mutex::new(WebUiSupervisor::new(layout)),
                quitting: AtomicBool::new(false),
                last_snapshot: Mutex::new(None),
            });
            app.manage(Arc::clone(&shared_state));

            // Build system tray icon & menu
            let status_item = MenuItem::with_id(app, "status", "秋月 OS · 启动中 / Starting…", false, None::<&str>)?;
            let open_item = MenuItem::with_id(app, "open", "打开秋月 OS / Open", true, None::<&str>)?;
            let pause_item = MenuItem::with_id(app, "toggle_pause", "暂停思考 / Pause", false, None::<&str>)?;
            let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);
            let autostart_item = CheckMenuItem::with_id(
                app,
                "autostart",
                "开机自动启动 / Launch at Login",
                true,
                autostart_enabled,
                None::<&str>,
            )?;
            let data_dir_item = MenuItem::with_id(app, "data_dir", "打开数据目录 / Open Data Folder", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出秋月 OS / Quit", true, None::<&str>)?;

            let sep1 = PredefinedMenuItem::separator(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let menu = Menu::with_items(
                app,
                &[
                    &status_item,
                    &open_item,
                    &pause_item,
                    &sep1,
                    &autostart_item,
                    &data_dir_item,
                    &sep2,
                    &quit_item,
                ],
            )?;

            let state_for_menu = Arc::clone(&shared_state);
            let autostart_for_menu = autostart_item.clone();
            let tray_icon = app
                .default_window_icon()
                .cloned()
                .ok_or_else(|| std::io::Error::other("Missing default application icon"))?;

            let tray = TrayIconBuilder::with_id("qiuyue-tray")
                .icon(tray_icon)
                .tooltip("秋月 OS (Qiuyue OS)")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                })
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "open" => show_main_window(app),
                    "toggle_pause" => {
                        let info_opt = state_for_menu
                            .supervisor
                            .lock()
                            .ok()
                            .and_then(|g| g.info().cloned());
                        let is_paused = state_for_menu
                            .last_snapshot
                            .lock()
                            .ok()
                            .and_then(|g| g.as_ref().map(|s| s.paused))
                            .unwrap_or(false);
                        if let Some(info) = info_opt {
                            std::thread::spawn(move || {
                                let _ = send_pause_toggle(&info, !is_paused);
                            });
                        }
                    }
                    "autostart" => {
                        let manager = app.autolaunch();
                        let next = !manager.is_enabled().unwrap_or(false);
                        let ok = if next {
                            manager.enable().is_ok()
                        } else {
                            manager.disable().is_ok()
                        };
                        if ok {
                            let _ = autostart_for_menu.set_checked(next);
                        }
                    }
                    "data_dir" => {
                        if let Ok(guard) = state_for_menu.supervisor.lock() {
                            let path = guard.layout().data_dir.to_string_lossy().to_string();
                            let _ = app.opener().open_path(path, None::<&str>);
                        }
                    }
                    "quit" => perform_graceful_quit(app, &state_for_menu),
                    _ => {}
                })
                .build(app)?;

            // Close-to-tray behavior with one-time beginner notice.
            if let Some(window) = app.get_webview_window("main") {
                let state_for_close = Arc::clone(&shared_state);
                let win_clone = window.clone();
                let app_for_close = app.handle().clone();
                window.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        if state_for_close.quitting.load(Ordering::SeqCst) {
                            return;
                        }
                        api.prevent_close();
                        let _ = win_clone.hide();

                        let data_dir = state_for_close
                            .supervisor
                            .lock()
                            .ok()
                            .map(|g| g.layout().data_dir.clone());
                        if let Some(dir) = data_dir {
                            if !read_close_notice_dismissed(&dir) {
                                mark_close_notice_dismissed(&dir);
                                app_for_close
                                    .dialog()
                                    .message("秋月 OS 已最小化到系统托盘，数字生命仍在后台安静运行。\n点击托盘图标可重新打开界面，右键托盘可随时退出。\n\nQiuyue OS is still running in the system tray. Right-click the tray icon to quit.")
                                    .title("秋月 OS · 后台运行中")
                                    .kind(MessageDialogKind::Info)
                                    .show(|_| {});
                            }
                        }
                    }
                });
            }

            // Spawn bundled Node 24 WebUI off the UI thread so the boot splash displays instantly.
            let state_for_boot = Arc::clone(&shared_state);
            let app_for_boot = app.handle().clone();
            std::thread::spawn(move || {
                let started = {
                    let mut guard = state_for_boot.supervisor.lock().unwrap();
                    guard.start()
                };
                if let Ok(running) = started {
                    if let Some(win) = app_for_boot.get_webview_window("main") {
                        if let Ok(url) = Url::parse(&running.login_url) {
                            let _ = win.navigate(url);
                        }
                    }
                }
            });

            // Background tray status poller (loopback only, every 5 seconds).
            let state_for_poll = Arc::clone(&shared_state);
            let status_item_poll = status_item.clone();
            let pause_item_poll = pause_item.clone();
            let autostart_item_poll = autostart_item.clone();
            let app_for_poll = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_secs(5));
                if state_for_poll.quitting.load(Ordering::SeqCst) {
                    break;
                }
                let info_opt = state_for_poll
                    .supervisor
                    .lock()
                    .ok()
                    .and_then(|g| g.info().cloned());
                let Some(info) = info_opt else { continue };
                if let Some(snap) = fetch_daemon_overview(&info) {
                    let name = snap.identity_name.as_deref().unwrap_or("秋月 OS");
                    let label = if !snap.running {
                        format!("{name} · 未启动 / Stopped")
                    } else if snap.paused {
                        format!("{name} · 已暂停 / Paused")
                    } else {
                        format!("{name} · 运行中 / Running")
                    };
                    let _ = status_item_poll.set_text(&label);
                    let _ = tray.set_tooltip(Some(&label));
                    let _ = pause_item_poll.set_enabled(snap.running);
                    let _ = pause_item_poll.set_text(if snap.paused {
                        "恢复思考 / Resume"
                    } else {
                        "暂停思考 / Pause"
                    });
                    if let Ok(mut guard) = state_for_poll.last_snapshot.lock() {
                        *guard = Some(snap);
                    }
                }
                if let Ok(enabled) = app_for_poll.autolaunch().is_enabled() {
                    let _ = autostart_item_poll.set_checked(enabled);
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_boot_state,
            retry_boot,
            consume_session_token,
            open_data_dir,
            open_external_url,
            apply_proxy_settings,
            get_autostart,
            set_autostart,
            quit_app,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Qiuyue OS desktop application");
}
