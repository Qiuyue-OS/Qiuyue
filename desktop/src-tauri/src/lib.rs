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

impl BootState {
    // A retry may be delivered twice, or after the original attempt succeeded.
    // Only an observed failure permits replacing the WebUI child.
    fn claim_retry(&mut self) -> bool {
        self.login_url.is_none() && self.error.take().is_some()
    }
}

fn panel_size(work_width: f64, work_height: f64) -> (f64, f64) {
    // Leave room for window decorations, including on scaled displays.
    ((work_width - 48.0).clamp(320.0, 1220.0), (work_height - 72.0).clamp(320.0, 820.0))
}

fn show_launch_error(app: &AppHandle, message: String) {
    let handle = app.clone();
    app.dialog()
        .message(message)
        .title(tr(detect_zh_locale(), "无法打开秋月 OS", "Could not open Qiuyue OS"))
        .kind(MessageDialogKind::Error)
        .show(move |_| handle.exit(1));
}

#[allow(dead_code)]
fn parse_macos_apple_languages(output: &str) -> Option<bool> {
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed == "(" || trimmed == ")" {
            continue;
        }
        let cleaned = trimmed
            .trim_end_matches(',')
            .trim()
            .trim_matches('"')
            .trim()
            .to_ascii_lowercase();
        if !cleaned.is_empty() {
            return Some(cleaned.starts_with("zh"));
        }
    }
    None
}

#[allow(dead_code)]
fn parse_macos_apple_locale(output: &str) -> Option<bool> {
    let cleaned = output.trim().trim_matches('"').trim().to_ascii_lowercase();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.starts_with("zh"))
    }
}

fn detect_zh_locale() -> bool {
    for key in ["LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim().to_ascii_lowercase();
            if !trimmed.is_empty() && trimmed != "c" && trimmed != "posix" {
                return trimmed.starts_with("zh");
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        use winreg::RegKey;
        if let Ok(key) = RegKey::predef(HKEY_CURRENT_USER).open_subkey("Control Panel\\International") {
            if let Ok(locale) = key.get_value::<String, _>("LocaleName") {
                return locale.to_ascii_lowercase().starts_with("zh");
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::process::Command;
        if let Ok(output) = Command::new("defaults")
            .args(["read", "-g", "AppleLanguages"])
            .output()
        {
            if output.status.success() {
                let text = String::from_utf8_lossy(&output.stdout);
                if let Some(is_zh) = parse_macos_apple_languages(&text) {
                    return is_zh;
                }
            }
        }
        if let Ok(output) = Command::new("defaults")
            .args(["read", "-g", "AppleLocale"])
            .output()
        {
            if output.status.success() {
                let text = String::from_utf8_lossy(&output.stdout);
                if let Some(is_zh) = parse_macos_apple_locale(&text) {
                    return is_zh;
                }
            }
        }
    }
    false
}

fn tr(zh: bool, zh_text: &'static str, en_text: &'static str) -> &'static str {
    if zh { zh_text } else { en_text }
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
    if state.quitting.load(Ordering::SeqCst)
        || !state.boot_state.lock().map_err(|_| "Boot state unavailable.")?.claim_retry()
    {
        return Ok(());
    }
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
            let layout = match resolve_launch_layout(resource_dir.as_deref()) {
                Ok(layout) => layout,
                Err(error) => {
                    let hint = tr(detect_zh_locale(),
                        "请检查应用文件是否完整，以及数据目录是否可写，然后重新打开。",
                        "Check the app files and data folder permissions, then reopen.");
                    show_launch_error(app.handle(), format!("{hint}\n\n{error}"));
                    return Ok(());
                }
            };
            let (name, args) = autostart_entry(
                &app.package_info().name, &layout.data_dir, layout.portable, isolated,
            ).map_err(std::io::Error::other)?;
            app.handle().plugin(
                tauri_plugin_autostart::Builder::new().app_name(name).args(args).build(),
            )?;

            // Acquire a per-data-dir advisory lock unconditionally so default launches and
            // explicit `--data-dir <default_dir>` launches can never double-manage the same profile.
            let lock_path = layout.data_dir.join(".qiuyue-desktop.lock");
            let lock_file = match OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .open(&lock_path)
            {
                Ok(file) => file,
                Err(error) => {
                    let hint = tr(detect_zh_locale(),
                        "无法写入数据目录。请检查权限后重新打开。",
                        "Cannot write to the data folder. Check its permissions and reopen.");
                    show_launch_error(app.handle(), format!("{hint}\n{}\n{error}", layout.data_dir.display()));
                    return Ok(());
                }
            };
            if let Err(error) = lock_file.try_lock() {
                let hint = tr(detect_zh_locale(),
                    "此数据目录无法锁定。如果已打开秋月 OS，请从系统托盘回到原窗口。",
                    "Cannot lock this profile. If Qiuyue OS is already running, reopen it from the tray.");
                show_launch_error(app.handle(), format!("{hint}\n{}\n{error}", layout.data_dir.display()));
                return Ok(());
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
            let (width, height) = app.primary_monitor().ok().flatten().map(|monitor| {
                let area = monitor.work_area().size.to_logical::<f64>(monitor.scale_factor());
                panel_size(area.width, area.height)
            }).unwrap_or((1220.0, 820.0));
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Qiuyue OS")
                .inner_size(width, height)
                .min_inner_size(width.min(560.0), height.min(440.0))
                .resizable(true)
                .center()
                .data_directory(webview_data_dir)
                .on_navigation(move |url| {
                    let port = state_for_nav.active_port.load(Ordering::SeqCst);
                    let active_port = (port != 0).then_some(port);
                    is_allowed_webview_url(url, active_port)
                })
                .build()?;

            let is_zh = detect_zh_locale();

            // Build system tray icon & menu
            let status_item = MenuItem::with_id(app, "status", tr(is_zh, "启动中…", "Starting…"), false, None::<&str>)?;
            let open_item = MenuItem::with_id(app, "open", tr(is_zh, "打开秋月 OS", "Open Qiuyue OS"), true, None::<&str>)?;
            let pause_item = MenuItem::with_id(app, "toggle_pause", tr(is_zh, "暂停思考", "Pause"), false, None::<&str>)?;
            let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);
            let autostart_item = CheckMenuItem::with_id(
                app,
                "autostart",
                tr(is_zh, "开机启动", "Launch at Login"),
                true,
                autostart_enabled,
                None::<&str>,
            )?;
            let data_dir_item = MenuItem::with_id(app, "data_dir", tr(is_zh, "打开数据文件夹", "Open Data Folder"), true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", tr(is_zh, "退出", "Quit"), true, None::<&str>)?;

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
                .tooltip(tr(is_zh, "秋月 OS", "Qiuyue OS"))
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
                                .message(tr(
                                    is_zh,
                                    "秋月 OS 仍在系统托盘后台运行。点击托盘图标可回到窗口，右键可退出。",
                                    "Qiuyue OS is still running in the tray. Click the icon to reopen, or right-click to quit.",
                                ))
                                .title(tr(is_zh, "秋月 OS", "Qiuyue OS"))
                                .kind(MessageDialogKind::Info)
                                .show(|_| {});
                        }
                    }
                }
            });

            // Publish readiness only after the port-specific grant. The splash owns navigation.
            let state_for_boot = Arc::clone(&shared_state);
            let app_for_boot = app.handle().clone();
            std::thread::spawn(move || {
                let _ = boot_and_grant(&app_for_boot, &state_for_boot);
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
                let Some(info) = info_opt else {
                    if state_for_poll.boot_state.lock().is_ok_and(|boot| boot.error.is_some()) {
                        let _ = status_item_poll.set_text(tr(is_zh, "启动失败", "Start failed"));
                        let _ = pause_item_poll.set_enabled(false);
                    }
                    continue;
                };
                if let Some(snap) = fetch_daemon_overview(&info) {
                    let default_name = tr(is_zh, "秋月 OS", "Qiuyue OS");
                    let name = snap.identity_name.as_deref().unwrap_or(default_name);
                    let status_text = if !snap.running {
                        tr(is_zh, "未启动", "Stopped")
                    } else if snap.paused {
                        tr(is_zh, "已暂停", "Paused")
                    } else {
                        tr(is_zh, "运行中", "Running")
                    };
                    let label = format!("{name} · {status_text}");
                    let _ = status_item_poll.set_text(&label);
                    let _ = tray.set_tooltip(Some(&label));
                    let _ = pause_item_poll.set_enabled(snap.running);
                    let _ = pause_item_poll.set_text(if snap.paused {
                        tr(is_zh, "恢复思考", "Resume")
                    } else {
                        tr(is_zh, "暂停思考", "Pause")
                    });
                    if let Ok(mut guard) = state_for_poll.last_snapshot.lock() {
                        *guard = Some(snap);
                    }
                } else {
                    let _ = status_item_poll.set_text(tr(is_zh, "暂时无法连接", "Disconnected"));
                    let _ = pause_item_poll.set_enabled(false);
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
    fn a_retry_claim_requires_a_new_failure() {
        let mut boot = BootState::default();
        assert!(!boot.claim_retry());
        boot.error = Some("start failed".to_string());
        assert!(boot.claim_retry());
        assert!(!boot.claim_retry());
        boot.login_url = Some("http://127.0.0.1:1234/login".to_string());
        assert!(!boot.claim_retry());
    }

    #[test]
    fn window_fits_small_logical_work_areas() {
        assert_eq!(panel_size(1920.0, 1080.0), (1220.0, 820.0));
        assert_eq!(panel_size(1024.0, 700.0), (976.0, 628.0));
        assert_eq!(panel_size(560.0, 470.0), (512.0, 398.0));
    }

    #[test]
    fn navigation_allowlist_restricts_loopback_to_active_port() {
        assert!(is_allowed_webview_url(&Url::parse("tauri://localhost/index.html").unwrap(), Some(12345)));
        assert!(is_allowed_webview_url(&Url::parse("http://127.0.0.1:12345/login").unwrap(), Some(12345)));
        assert!(!is_allowed_webview_url(&Url::parse("http://127.0.0.1:9999/evil").unwrap(), Some(12345)));
        assert!(!is_allowed_webview_url(&Url::parse("https://example.com/").unwrap(), Some(12345)));
    }

    #[test]
    fn parses_macos_apple_languages_and_locale_for_zh_detection() {
        let zh_cn = "(\n    \"zh-Hans-CN\",\n    \"en-CN\"\n)\n";
        assert_eq!(parse_macos_apple_languages(zh_cn), Some(true));

        let zh_tw = "(\n    \"zh-Hant-TW\",\n    \"en-US\"\n)\n";
        assert_eq!(parse_macos_apple_languages(zh_tw), Some(true));

        let zh_unquoted = "(\n    zh-Hans,\n    en\n)\n";
        assert_eq!(parse_macos_apple_languages(zh_unquoted), Some(true));

        let en_primary = "(\n    \"en-US\",\n    \"zh-Hans-CN\"\n)\n";
        assert_eq!(parse_macos_apple_languages(en_primary), Some(false));

        assert_eq!(parse_macos_apple_languages("(\n)\n"), None);
        assert_eq!(parse_macos_apple_languages(""), None);

        assert_eq!(parse_macos_apple_locale("zh_CN\n"), Some(true));
        assert_eq!(parse_macos_apple_locale("zh_Hant_TW"), Some(true));
        assert_eq!(parse_macos_apple_locale("en_US\n"), Some(false));
        assert_eq!(parse_macos_apple_locale("   "), None);
    }
}
