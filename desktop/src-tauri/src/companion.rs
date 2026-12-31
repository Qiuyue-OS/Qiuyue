use super::{show_main_window, tr, AppState};
use notify_rust::{Notification, NotificationResponse};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::webview::cookie::{time::OffsetDateTime, Cookie};
use tauri::{LogicalSize, Manager, PhysicalPosition, PhysicalSize, Url, WebviewWindow};

pub(super) struct Companion {
    // Tauri exposes set_min_size but no getter. Share the launch constraint.
    pub minimum: LogicalSize<f64>,
    saved: Mutex<Option<Bounds>>,
    document: AtomicUsize,
    listeners: AtomicUsize,
}

struct Bounds {
    size: PhysicalSize<u32>,
    position: PhysicalPosition<i32>,
    maximized: bool,
    pinned: bool,
}

impl Companion {
    pub fn new(width: f64, height: f64) -> Self {
        Self {
            minimum: LogicalSize::new(width.min(560.0), height.min(440.0)),
            saved: Mutex::new(None),
            document: AtomicUsize::new(0),
            listeners: AtomicUsize::new(0),
        }
    }

    fn change(&self, window: &WebviewWindow, compact: Option<bool>) -> Result<bool, String> {
        let mut saved = self.saved.lock().map_err(|_| "Window state unavailable")?;
        match (compact, saved.as_ref()) {
            (Some(true), None) => {
                if window.is_fullscreen().map_err(|e| e.to_string())? {
                    return Err("fullscreen".into());
                }
                let maximized = window.is_maximized().map_err(|e| e.to_string())?;
                let result = self.shrink(window, maximized, &mut saved);
                if let Err(err) = result {
                    if let Some(bounds) = saved.as_ref() {
                        if self.restore(window, bounds).is_ok() {
                            *saved = None;
                        }
                    } else if maximized {
                        let _ = window.maximize();
                    }
                    return Err(err);
                }
            }
            (Some(false), Some(bounds)) => {
                self.restore(window, bounds).map_err(|e| e.to_string())?;
                *saved = None;
            }
            _ => {}
        }
        Ok(saved.is_some())
    }

    fn shrink(
        &self,
        window: &WebviewWindow,
        maximized: bool,
        saved: &mut Option<Bounds>,
    ) -> Result<(), String> {
        // Capture the normal bounds, not the maximized work area. Some window
        // managers acknowledge unmaximize asynchronously.
        if maximized {
            window.unmaximize().map_err(|e| e.to_string())?;
            for _ in 0..50 {
                if !window.is_maximized().map_err(|e| e.to_string())? {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            if window.is_maximized().map_err(|e| e.to_string())? {
                return Err("Could not leave maximized mode".into());
            }
        }
        *saved = Some(Bounds {
            size: window.inner_size().map_err(|e| e.to_string())?,
            position: window.outer_position().map_err(|e| e.to_string())?,
            pinned: window.is_always_on_top().map_err(|e| e.to_string())?,
            maximized,
        });
        window
            .set_min_size(Some(LogicalSize::new(264.0, 300.0)))
            .map_err(|e| e.to_string())?;
        window
            .set_size(LogicalSize::new(312.0, 392.0))
            .map_err(|e| e.to_string())?;
        window.set_always_on_top(true).map_err(|e| e.to_string())
    }

    fn restore(&self, window: &WebviewWindow, bounds: &Bounds) -> tauri::Result<()> {
        // Try every cleanup step even after a partial resize or an OS error.
        let position = bounds.position;
        let visible =
            window.monitor_from_point(f64::from(position.x) + 32.0, f64::from(position.y) + 16.0);
        let mut result = window.set_always_on_top(bounds.pinned);
        if window.is_maximized().unwrap_or(false) {
            result = result.and(window.unmaximize());
        }
        result = result.and(window.set_min_size(Some(self.minimum)));
        // Moving between screens may change the scale factor. Apply the
        // saved physical size after returning to the original monitor.
        result = if matches!(visible, Ok(None)) {
            result
                .and(window.set_size(bounds.size))
                .and(window.center())
        } else {
            result
                .and(window.set_position(position))
                .and(window.set_size(bounds.size))
        };
        if bounds.maximized {
            result = result.and(window.maximize());
        }
        result
    }
}

// A reload, logout or trip to management must never leave a pinned small
// window without a way back. Do not take the resize lock on the UI thread.
pub(super) fn reset(window: WebviewWindow) {
    let state = window.state::<Companion>();
    state.document.fetch_add(1, Ordering::SeqCst);
    if !state.saved.try_lock().is_ok_and(|saved| saved.is_none()) {
        tauri::async_runtime::spawn_blocking(move || {
            let _ = window.state::<Companion>().change(&window, Some(false));
        });
    }
}

const WEBUI_HOST: &str = "127.0.0.1";

fn trusted_page(label: &str, url: &Url, port: u16) -> bool {
    label == "main"
        && port != 0
        && url.scheme() == "http"
        && url.host_str() == Some(WEBUI_HOST)
        && url.port_or_known_default() == Some(port)
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && matches!(url.path(), "/" | "/index.html")
}

fn operator_cookie(cookie: &Cookie<'_>, token: &str) -> bool {
    cookie.name() == "qiuyue_webui" && cookie.value() == token
}

// WKWebView's Wry filter compares Cookie::domain() with Url::domain(), which
// is None for an IP literal. Scope the WebView store to the cookie issued by
// POST /login on the already verified HTTP loopback origin.
fn wk_login_cookie(cookie: &Cookie<'_>, token: &str) -> bool {
    operator_cookie(cookie, token)
        && cookie.domain() == Some(WEBUI_HOST)
        && cookie.path() == Some("/")
        && cookie.http_only() == Some(true)
        && cookie.secure() == Some(false)
        && cookie
            .expires_datetime()
            .is_none_or(|expires| expires > OffsetDateTime::now_utc())
}

// Only called off the main thread (WebView2 cookie queries can block).
// A guest at the same origin does not have the desktop operator cookie.
fn authorize(window: &WebviewWindow) -> Result<(), String> {
    let state = window.state::<Arc<AppState>>();
    let session = state.running_webui().ok_or("Desktop unavailable")?;
    let url = window.url().map_err(|_| "Cannot inspect window")?;
    if !trusted_page(window.label(), &url, session.port) {
        return Err("Desktop operator required".into());
    }
    if !has_operator_cookie(window, url, &session.token)?
        || state.active_port.load(Ordering::SeqCst) != session.port
    {
        return Err("Desktop operator required".into());
    }
    Ok(())
}

pub(super) fn has_operator_cookie(
    window: &WebviewWindow,
    url: Url,
    token: &str,
) -> Result<bool, String> {
    if cfg!(target_os = "macos") {
        window
            .cookies()
            .map(|cookies| cookies.iter().any(|cookie| wk_login_cookie(cookie, token)))
    } else {
        window
            .cookies_for_url(url)
            .map(|cookies| cookies.iter().any(|cookie| operator_cookie(cookie, token)))
    }
    .map_err(|_| "Cannot verify session".into())
}

#[tauri::command]
pub(super) async fn life_companion(
    window: WebviewWindow,
    compact: Option<bool>,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = window.state::<Companion>();
        let document = state.document.load(Ordering::SeqCst);
        authorize(&window)?;
        let result = state.change(&window, compact)?;
        if result && document != state.document.load(Ordering::SeqCst) {
            return state.change(&window, Some(false));
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

// Never accept notification text, URLs, chat identifiers or scripts over IPC.
fn private_notice(zh: bool, _identifier: &str) -> Notification {
    let mut notice = Notification::new();
    notice
        .appname("Qiuyue OS")
        .summary("Qiuyue OS")
        .body(tr(zh, "收到一条私信", "New private message"))
        .action("default", tr(zh, "打开聊天", "Open chat"))
        .timeout(8000);
    #[cfg(windows)]
    notice.app_id(_identifier);
    notice
}

#[tauri::command]
pub(super) async fn notify_private_message(window: WebviewWindow, zh: bool) -> Result<(), String> {
    // A notification server can keep a banner indefinitely. Bound listeners
    // and never hold a Tauri runtime thread waiting for a click.
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("private-alert".into())
        .spawn(move || {
            let state = window.state::<Companion>();
            let document = state.document.load(Ordering::SeqCst);
            if authorize(&window).is_err() || state.document.load(Ordering::SeqCst) != document {
                return;
            }
            let identifier = &window.app_handle().config().identifier;
            // The macOS backend otherwise defaults to the Finder identity.
            #[cfg(target_os = "macos")]
            {
                static REGISTERED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
                if !*REGISTERED.get_or_init(|| notify_rust::set_application(identifier).is_ok()) {
                    return;
                }
            }
            let Ok(handle) = private_notice(zh, identifier).show() else {
                return;
            };
            let _ = tx.send(());
            if state.listeners.fetch_add(1, Ordering::SeqCst) < 4 {
                let _ = handle.wait_for_response(|response: &NotificationResponse| {
                    if matches!(
                        response,
                        NotificationResponse::Default | NotificationResponse::Action(_)
                    ) && document == state.document.load(Ordering::SeqCst)
                        && authorize(&window).is_ok()
                    {
                        show_main_window(window.app_handle());
                        let _ =
                            window.eval("window.dispatchEvent(new Event('qiuyue:private-alert'))");
                    }
                });
            }
            state.listeners.fetch_sub(1, Ordering::SeqCst);
        })
        .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(Duration::from_secs(6)))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "Notification unavailable".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_access_is_scoped_to_the_current_workbench_window() {
        let url = Url::parse("http://127.0.0.1:52777/#/conversations/local").unwrap();
        assert!(trusted_page("main", &url, 52777));
        assert!(!trusted_page("other", &url, 52777));
        assert!(!trusted_page("main", &url, 0));
        assert!(!trusted_page("main", &url, 52778));
        for other in [
            "http://127.0.0.1:52777/chat",
            "http://127.0.0.1:52777/life",
            "http://127.0.0.1:52777/login",
            "http://127.0.0.1:52777/?query",
            "https://127.0.0.1:52777/",
            "http://localhost:52777/",
            "tauri://localhost/",
        ] {
            assert!(!trusted_page("main", &Url::parse(other).unwrap(), 52777));
        }
    }

    #[test]
    fn wk_store_requires_the_current_loopback_operator_cookie() {
        let url = Url::parse("http://127.0.0.1:52777/").unwrap();
        assert_eq!(url.domain(), None);
        let login = Cookie::build(("qiuyue_webui", "current"))
            .domain(url.host_str().unwrap())
            .path("/")
            .http_only(true)
            .secure(false)
            .expires(OffsetDateTime::now_utc() + Duration::from_secs(3600))
            .build();
        assert!(wk_login_cookie(&login, "current"));
        assert!(!wk_login_cookie(&login, "previous"));

        let invalid: &[fn(&mut Cookie<'_>)] = &[
            |c| c.set_name("qiuyue_life"),
            |c| c.unset_domain(),
            |c| c.set_domain("localhost"),
            |c| c.set_domain("127.0.0.2"),
            |c| c.set_path("/other"),
            |c| c.set_http_only(false),
            |c| c.set_secure(true),
            |c| c.set_expires(OffsetDateTime::UNIX_EPOCH),
        ];
        for change in invalid {
            let mut cookie = login.clone();
            change(&mut cookie);
            assert!(!wk_login_cookie(&cookie, "current"));
        }
    }

    #[test]
    fn minimum_tracks_launch_area_and_notifications_use_only_fixed_copy() {
        assert_eq!(
            Companion::new(1000.0, 700.0).minimum,
            LogicalSize::new(560.0, 440.0)
        );
        assert_eq!(
            Companion::new(410.0, 360.0).minimum,
            LogicalSize::new(410.0, 360.0)
        );
        assert_eq!(private_notice(false, "test").body, "New private message");
        assert_eq!(private_notice(true, "test").body, "收到一条私信");
    }
}
