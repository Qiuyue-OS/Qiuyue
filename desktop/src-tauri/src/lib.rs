mod paths;
mod proxy;
mod runtime;

use paths::{autostart_entry, is_isolated_launch, resolve_launch_layout};
use proxy::{mark_close_notice_dismissed, read_close_notice_dismissed};
use runtime::{fetch_daemon_overview, send_pause_toggle, DaemonOverviewSnapshot, RunningWebUi, WebUiSupervisor};
use serde::Serialize;
use std::fs::{File, OpenOptions};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::CapabilityBuilder;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

struct AppState {
    supervisor: Mutex<WebUiSupervisor>,
    boot_state: Mutex<BootState>,
    active_port: AtomicU16,
    quitting: AtomicBool,
    last_snapshot: Mutex<Option<DaemonOverviewSnapshot>>,
    _profile_lock: Option<File>,
}

#[derive(Clone, Default, Serialize)]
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

/// Grant our 6 narrow desktop commands strictly to the exact runtime loopback WebUI origin
/// (`http://127.0.0.1:<port>/*`) on the `main` window, with zero raw plugin permissions exposed.
fn grant_webui_capability(app: &AppHandle, port: u16) -> Result<(), String> {
    let cap = CapabilityBuilder::new(format!("desktop-webui-origin-{port}"))
        .local(false)
        .window("main")
        .remote(format!("http://127.0.0.1:{port}/*"))
        .permission("allow-consume-session-token")
        .permission("allow-open-data-dir")
        .permission("allow-open-external-url")
        .permission("allow-get-autostart")
        .permission("allow-set-autostart")
        .permission("allow-quit-app");
    app.add_capability(cap)
        .map_err(|e| format!("Failed to grant dynamic WebUI capability for port {port}: {e}"))
}

fn is_allowed_webview_url(url: &Url, active_port: Option<u16>) -> bool {
    match url.scheme() {
        "tauri" | "about" => true,
        "http" | "https" => {
            let host = url.host_str().unwrap_or("");
            if host == "tauri.localhost" {
                return true;
            }
            if url.scheme() == "http" && (host == "127.0.0.1" || host == "localhost") {
                if let Some(port) = active_port {
                    return url.port_or_known_default() == Some(port);
                }
            }
            false
        }
        _ => false,
    }
}

fn set_boot_state(state: &Arc<AppState>, login_url: Option<String>, error: Option<String>, port: u16) {
    state.active_port.store(port, Ordering::SeqCst);
    if let Ok(mut guard) = state.boot_state.lock() {
        guard.login_url = login_url;
        guard.error = error;
    }
}

/// Start the bundled WebUI and grant its exact-port Tauri capability before publishing
/// `login_url` or `active_port`, so the splash poller can never navigate ahead of ACL setup.
fn boot_and_grant(app: &AppHandle, state: &Arc<AppState>) -> Result<RunningWebUi, String> {
    set_boot_state(state, None, None, 0);
    let mut guard = state
        .supervisor
        .lock()
        .map_err(|_| "State lock poisoned.".to_string())?;
    let running = match guard.start() {
        Ok(running) => running,
        Err(err) => {
            set_boot_state(state, None, Some(err.clone()), 0);
            return Err(err);
        }
    };
    if let Err(err) = grant_webui_capability(app, running.port) {
        guard.stop_gracefully();
        set_boot_state(state, None, Some(err.clone()), 0);
        return Err(err);
    }
    set_boot_state(state, Some(running.login_url.clone()), None, running.port);
    Ok(running)
}

#[tauri::command]
fn get_boot_state(state: State<'_, Arc<AppState>>) -> BootState {
    state
        .boot_state
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default()
}

#[tauri::command]
async fn retry_boot(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<(), String> {
    let state_clone = Arc::clone(&state);
    tauri::async_runtime::spawn_blocking(move || boot_and_grant(&app, &state_clone).map(|_| ()))
        .await
        .map_err(|e| format!("Failed joining boot task: {e}"))?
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
    set_boot_state(state, None, None, 0);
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
    let isolated = is_isolated_launch();
    let mut builder = tauri::Builder::default();

    // Standard single-life installs use global single-instance focusing; custom `--data-dir` and
    // portable launches use a per-data-dir advisory lock so multiple digital lives can run side by side.
    if !isolated {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }));
    }

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let resource_dir = app.path().resource_dir().ok();
            let layout = resolve_launch_layout(resource_dir.as_deref())
                .map_err(|e| std::io::Error::other(e))?;
            let (name, args) = autostart_entry(
                &app.package_info().name, &layout.data_dir, layout.portable, isolated,
            ).map_err(std::io::Error::other)?;
            app.handle().plugin(
                tauri_plugin_autostart::Builder::new().app_name(name).args(args).build(),
            )?;

            // Acquire a per-data-dir advisory lock unconditionally so default launches and
            // explicit `--data-dir <default_dir>` launches can never double-manage the same profile.
            let lock_path = layout.data_dir.join(".qiuyue-desktop.lock");
            let lock_file = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .open(&lock_path)?;
            if lock_file.try_lock().is_err() {
                return Err(std::io::Error::other(format!(
                    "Another Qiuyue OS desktop instance is already running for data directory {}",
                    layout.data_dir.display()
                ))
                .into());
            }
            let profile_lock = Some(lock_file);

            let webview_data_dir = layout.data_dir.join(".webview");
            let shared_state = Arc::new(AppState {
                supervisor: Mutex::new(WebUiSupervisor::new(layout)),
                boot_state: Mutex::new(BootState::default()),
                active_port: AtomicU16::new(0),
                quitting: AtomicBool::new(false),
                last_snapshot: Mutex::new(None),
                _profile_lock: profile_lock,
            });
            app.manage(Arc::clone(&shared_state));

            // Create the main window programmatically so we enforce per-profile WebView storage
            // isolation and a strict navigation allowlist to only Tauri local origin + active WebUI port.
            let state_for_nav = Arc::clone(&shared_state);
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Qiuyue OS")
                .inner_size(1220.0, 820.0)
                .min_inner_size(880.0, 620.0)
                .resizable(true)
                .center()
                .data_directory(webview_data_dir)
                .on_navigation(move |url| {
                    let port = state_for_nav.active_port.load(Ordering::SeqCst);
                    let active_port = (port != 0).then_some(port);
                    is_allowed_webview_url(url, active_port)
                })
                .build()?;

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

            // Spawn bundled Node 24 WebUI off the UI thread, grant dynamic exact-port ACL, then navigate.
            let state_for_boot = Arc::clone(&shared_state);
            let app_for_boot = app.handle().clone();
            std::thread::spawn(move || {
                if let Ok(running) = boot_and_grant(&app_for_boot, &state_for_boot) {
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
            get_autostart,
            set_autostart,
            quit_app,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Qiuyue OS desktop application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_allowlist_restricts_loopback_to_active_port() {
        assert!(is_allowed_webview_url(&Url::parse("tauri://localhost/index.html").unwrap(), Some(12345)));
        assert!(is_allowed_webview_url(&Url::parse("http://127.0.0.1:12345/login").unwrap(), Some(12345)));
        assert!(!is_allowed_webview_url(&Url::parse("http://127.0.0.1:9999/evil").unwrap(), Some(12345)));
        assert!(!is_allowed_webview_url(&Url::parse("https://example.com/").unwrap(), Some(12345)));
    }
}
