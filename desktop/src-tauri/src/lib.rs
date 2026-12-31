mod boot;
mod companion;
mod mini;
mod paths;
mod proxy;
mod runtime;
mod tray;
#[cfg(any(windows, test))]
mod uninstall;

use boot::{BootState, Failure, Reason, Stage};
use paths::{autostart_entry, is_isolated_launch, resolve_launch_layout};
use proxy::{mark_close_notice_dismissed, read_close_notice_dismissed};
use runtime::{RunningWebUi, WebUiSupervisor};
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::sync::{Arc, Mutex};
use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

struct AppState {
    supervisor: Mutex<WebUiSupervisor>,
    boot_state: Mutex<PublishedBoot>,
    tray_refresh: SyncSender<()>,
    active_port: AtomicU16,
    quitting: AtomicBool,
    data_dir: PathBuf,
    _profile_lock: Option<File>,
}

// Keep the session separate from the serializable splash response. Both are
// published together, after the port-specific grant and before navigation.
#[derive(Default)]
struct PublishedBoot {
    splash: BootState,
    session: Option<RunningWebUi>,
}

impl AppState {
    fn new(layout: paths::LaunchLayout, profile_lock: Option<File>, tray_refresh: SyncSender<()>) -> Self {
        Self {
            data_dir: layout.data_dir.clone(),
            supervisor: Mutex::new(WebUiSupervisor::new(layout)),
            boot_state: Mutex::new(PublishedBoot::default()),
            tray_refresh,
            active_port: AtomicU16::new(0),
            quitting: AtomicBool::new(false),
            _profile_lock: profile_lock,
        }
    }

    fn running_webui(&self) -> Option<RunningWebUi> {
        self.boot_state.lock().ok()?.session.clone()
    }

    fn publish(&self, session: Option<RunningWebUi>, error: Option<Failure>) {
        if let Some(failure) = &error {
            let _ = failure.record(&self.data_dir);
        }
        if let Ok(mut boot) = self.boot_state.lock() {
            if self.quitting.load(Ordering::SeqCst) && (session.is_some() || error.is_some()) {
                return;
            }
            self.active_port.store(session.as_ref().map_or(0, |info| info.port), Ordering::SeqCst);
            if session.is_some() {
                boot.splash.stage = Stage::Opening;
            }
            boot.splash.login_url = session.as_ref().map(|info| info.login_url.clone());
            boot.splash.error = error;
            boot.session = session;
            let _ = self.tray_refresh.try_send(());
        }
    }

    fn claim_quit(&self) -> bool {
        if self.quitting.swap(true, Ordering::SeqCst) {
            return false;
        }
        self.publish(None, None);
        true
    }

    fn stop_child(&self) {
        // The supervisor takes ownership of the child and its endpoint exactly once.
        self.supervisor.lock().unwrap_or_else(|err| err.into_inner()).stop_gracefully();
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

fn desktop_uses_zh(config_path: &Path, system: impl FnOnce() -> bool) -> bool {
    // Ignore all other fields. The management page can repair a broken profile.
    #[derive(serde::Deserialize)]
    struct Language {
        #[serde(rename = "uiLanguage")]
        ui_language: String,
    }
    if !config_path.is_file() {
        return system();
    }
    let language = std::fs::read_to_string(config_path).ok()
        .filter(|json| json.trim_start().starts_with('{'))
        .and_then(|json| serde_json::from_str::<Language>(&json).ok());
    match language.as_ref().map(|cfg| cfg.ui_language.as_str()) {
        Some("zh") => true,
        Some("en") => false,
        _ => system(),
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
    if app.try_state::<Arc<AppState>>().is_some_and(|s| s.quitting.load(Ordering::SeqCst)) {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Grant narrow desktop commands strictly to the exact runtime loopback WebUI origin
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
        .permission("allow-life-companion")
        .permission("allow-notify-private-message")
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

/// Start the bundled WebUI and grant its exact-port Tauri capability before publishing
/// `login_url` or `active_port`, so the splash poller can never navigate ahead of ACL setup.
fn boot_and_grant(app: &AppHandle, state: &AppState) {
    let mut guard = state.supervisor.lock().unwrap_or_else(|err| err.into_inner());
    if state.quitting.load(Ordering::SeqCst) {
        return;
    }
    let running = match guard.start(
        || state.boot_state.lock().unwrap().splash.stage = Stage::Waiting,
        state.tray_refresh.clone(),
    ) {
        Ok(running) => running,
        Err(err) => return state.publish(None, Some(err)),
    };
    if state.quitting.load(Ordering::SeqCst) {
        return;
    }
    if grant_webui_capability(app, running.port).is_err() {
        guard.stop_gracefully();
        return state.publish(None, Some(Failure::new(Stage::Waiting, Reason::Interface)));
    }
    state.publish(Some(running), None);
}

#[tauri::command]
fn get_boot_state(state: State<'_, Arc<AppState>>) -> BootState {
    state
        .boot_state
        .lock()
        .map(|guard| guard.splash.clone())
        .unwrap_or_default()
}

#[tauri::command]
fn retry_boot(app: AppHandle, state: State<'_, Arc<AppState>>) {
    if !state.quitting.load(Ordering::SeqCst)
        && state.boot_state.lock().is_ok_and(|mut boot| boot.splash.claim_retry())
    {
        // Return immediately so the splash can follow the new attempt.
        let state = Arc::clone(&state);
        std::thread::spawn(move || boot_and_grant(&app, &state));
    }
}

#[tauri::command]
fn open_logs_folder(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<(), ()> {
    open_folder(&app, &state.data_dir.join("data")).map_err(|_| ())
}

/// Provide the per-session WebUI token exclusively to our trusted loopback WebUI origin
/// so `login.js` can submit the standard same-origin `POST /login` form (ADR-0020).
#[tauri::command]
fn consume_session_token(window: WebviewWindow, state: State<'_, Arc<AppState>>) -> Result<String, String> {
    let current_url = window
        .url()
        .map_err(|e| format!("Could not inspect active URL: {e}"))?;
    let host = current_url.host_str().unwrap_or("");
    let info = state.running_webui()
        .ok_or_else(|| "Local WebUI is not ready yet.".to_string())?;

    let is_loopback = host == "127.0.0.1" || host == "localhost";
    let port_matches = current_url.port_or_known_default() == Some(info.port);
    if !is_loopback || !port_matches {
        return Err("Refusing to provide session token to an untrusted origin.".to_string());
    }
    Ok(info.token)
}

fn open_folder(app: &AppHandle, data_dir: &Path) -> Result<(), String> {
    if !data_dir.is_dir() {
        return Err("Data directory unavailable.".into());
    }
    app.opener()
        .open_path(data_dir.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("Failed to open data directory: {e}"))
}

#[tauri::command]
fn open_data_dir(app: AppHandle, state: State<'_, Arc<AppState>>) -> Result<(), String> {
    open_folder(&app, &state.data_dir)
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
    if !state.claim_quit() {
        return;
    }
    tray::show_quitting(app);
    let app_handle = app.clone();
    let state_clone = Arc::clone(state);
    std::thread::spawn(move || {
        state_clone.stop_child();
        app_handle.exit(0);
    });
}

#[tauri::command]
fn quit_app(app: AppHandle, state: State<'_, Arc<AppState>>) {
    perform_graceful_quit(&app, &state);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    uninstall::handle_request();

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
            let lock_path = layout.data_dir.join(paths::PROFILE_LOCK);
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
            let webview_data_dir = layout.data_dir.join(".webview");
            let is_zh = desktop_uses_zh(&layout.config_path, detect_zh_locale);
            // One pending wake is enough even when boot and daemon readiness coincide.
            let (refresh, wake) = sync_channel(1);
            let shared_state = Arc::new(AppState::new(layout, Some(lock_file), refresh));
            app.manage(Arc::clone(&shared_state));

            // Create the main window programmatically so we enforce per-profile WebView storage
            // isolation and a strict navigation allowlist to only Tauri local origin + active WebUI port.
            let state_for_nav = Arc::clone(&shared_state);
            let (width, height) = app.primary_monitor().ok().flatten().map(|monitor| {
                let area = monitor.work_area().size.to_logical::<f64>(monitor.scale_factor());
                panel_size(area.width, area.height)
            }).unwrap_or((1220.0, 820.0));
            let companion = companion::Companion::new(width, height);
            let min = companion.minimum;
            app.manage(companion);
            // A fixed fragment localizes the first paint without another IPC command.
            let splash = tr(is_zh, "index.html#zh", "index.html#en");
            let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App(splash.into()));
            // WebView2 needs its own drop handler to deliver files to the HTML chat composer.
            #[cfg(windows)]
            let builder = builder.disable_drag_drop_handler();
            let window = builder
                .title(tr(is_zh, "秋月 OS", "Qiuyue OS"))
                .inner_size(width, height)
                .min_inner_size(min.width, min.height)
                .resizable(true)
                .center()
                .data_directory(webview_data_dir)
                .on_page_load(|window, payload| {
                    if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                        companion::reset(window);
                    }
                })
                .on_navigation(move |url| {
                    let port = state_for_nav.active_port.load(Ordering::SeqCst);
                    let active_port = (port != 0).then_some(port);
                    is_allowed_webview_url(url, active_port)
                })
                .build()?;

            tray::install(app, Arc::clone(&shared_state), is_zh, wake)?;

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

                    let dir = &state_for_close.data_dir;
                    if !read_close_notice_dismissed(dir) {
                        mark_close_notice_dismissed(dir);
                        app_for_close
                            .dialog()
                            .message(tr(
                                is_zh,
                                "秋月 OS 仍在后台运行。可从系统托盘菜单打开窗口或退出。",
                                "Qiuyue OS is running in the background. Use the tray menu to reopen or quit.",
                            ))
                            .title(tr(is_zh, "秋月 OS", "Qiuyue OS"))
                            .kind(MessageDialogKind::Info)
                            .show(|_| {});
                    }
                }
            });

            // Publish readiness only after the port-specific grant. The splash owns navigation.
            let state_for_boot = Arc::clone(&shared_state);
            let app_for_boot = app.handle().clone();
            std::thread::spawn(move || {
                boot_and_grant(&app_for_boot, &state_for_boot);
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_boot_state,
            retry_boot,
            open_logs_folder,
            consume_session_token,
            open_data_dir,
            open_external_url,
            get_autostart,
            set_autostart,
            companion::life_companion,
            companion::notify_private_message,
            quit_app,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Qiuyue OS desktop application")
        .run(|app, event| {
            match event {
                // Hold repeated native exit requests until our own app.exit(0).
                tauri::RunEvent::ExitRequested { code: None, api, .. } => {
                    if let Some(state) = app.try_state::<Arc<AppState>>() {
                        api.prevent_exit();
                        perform_graceful_quit(app, &state);
                    }
                }
                // Some system termination paths (e.g. AppKit terminate:) go
                // directly to Exit. The event loop cannot accept more work then.
                tauri::RunEvent::Exit => {
                    if let Some(state) = app.try_state::<Arc<AppState>>() {
                        state.claim_quit();
                        state.stop_child();
                    }
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_and_published_state_are_independent_of_lifecycle_lock() {
        let (refresh, wake) = sync_channel(1);
        let state = AppState::new(paths::LaunchLayout {
            portable: true, data_dir: PathBuf::from("example/userdata"),
            config_path: PathBuf::new(), exe_dir: PathBuf::new(), resource_dir: None,
        }, None, refresh);
        let _startup = state.supervisor.lock().unwrap();
        assert_eq!(state.data_dir, PathBuf::from("example/userdata"));
        assert!(state.running_webui().is_none());
        let info = RunningWebUi {
            login_url: "http://127.0.0.1:52400/login".into(), port: 52400, token: "private".into(),
        };
        state.publish(Some(info.clone()), None);
        assert!(wake.try_recv().is_ok());
        assert_eq!(state.running_webui().unwrap().port, 52400);
        assert_eq!(serde_json::to_value(&state.boot_state.lock().unwrap().splash).unwrap(),
            serde_json::json!({"stage": "opening", "loginUrl": info.login_url, "error": null}));
        assert!(state.claim_quit());
        assert!(!state.claim_quit());
        state.publish(Some(info), None);
        assert!(state.running_webui().is_none());
        assert!(state.boot_state.lock().unwrap().splash.login_url.is_none());
        assert_eq!(state.active_port.load(Ordering::SeqCst), 0);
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
    fn desktop_language_prefers_the_profile_and_falls_back_to_the_system() {
        let path = std::env::temp_dir().join(format!("qiuyue-language-{}.json", std::process::id()));
        let zh = |system| desktop_uses_zh(&path, || system);
        assert!(!zh(false));
        assert!(zh(true));
        std::fs::write(&path, r#"{"nested":{"uiLanguage":"en"},"uiLanguage":"zh"}"#).unwrap();
        assert!(zh(false));
        std::fs::write(&path, r#"{"uiLanguage":"en","other":[1,2]}"#).unwrap();
        assert!(!zh(true));
        for broken in [r#"{"uiLanguage":"zh","#, r#"{"uiLanguage":"fr"}"#, r#"{"nested":{"uiLanguage":"en"}}"#] {
            std::fs::write(&path, broken).unwrap();
            assert!(!zh(false));
            assert!(zh(true));
        }
        std::fs::remove_file(path).unwrap();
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
