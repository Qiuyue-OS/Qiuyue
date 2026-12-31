use crate::{companion, show_main_window, tr, AppState};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::webview::NewWindowResponse;
use tauri::{
    AppHandle, Manager, PhysicalPosition, PhysicalSize, Url, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};

const LABEL: &str = "mini";

fn size(width: f64, height: f64) -> (f64, f64) {
    // Reserve space for the native frame and two 16-point margins.
    (
        (width - 48.0).clamp(1.0, 380.0),
        (height - 72.0).clamp(1.0, 560.0),
    )
}

fn corner(
    origin: PhysicalPosition<i32>,
    area: PhysicalSize<u32>,
    mut outer: PhysicalSize<u32>,
    scale: f64,
) -> PhysicalPosition<i32> {
    // GTK can report a zero-sized frame until the first show.
    let logical = area.to_logical::<f64>(scale);
    let (width, height) = size(logical.width, logical.height);
    outer.width = outer.width.max((width * scale).round() as u32);
    outer.height = outer.height.max((height * scale).round() as u32);
    let margin = (16.0 * scale).round() as u32;
    PhysicalPosition::new(
        origin.x + area.width.saturating_sub(outer.width + margin) as i32,
        origin.y + area.height.saturating_sub(outer.height + margin) as i32,
    )
}

fn local_page(url: &Url, port: u16) -> bool {
    port != 0
        && url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port_or_known_default() == Some(port)
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
}

// Run off the UI thread. Reuse main's authenticated WebView store without
// granting this window any IPC commands or passing a token to the page.
pub(super) fn toggle(app: &AppHandle, zh: bool) -> Result<(), Box<dyn std::error::Error>> {
    let existing = app.get_webview_window(LABEL);
    if let Some(window) = &existing {
        if window.is_visible()? && !window.is_minimized()? {
            window.hide()?;
            return Ok(());
        }
    }

    let state = app.state::<Arc<AppState>>();
    let session = state.running_webui().ok_or("Not ready")?;
    let url = Url::parse(&format!("http://127.0.0.1:{}/life/#/chat", session.port))?;
    let main = app
        .get_webview_window("main")
        .ok_or("Main window unavailable")?;
    if !companion::has_operator_cookie(&main, url.clone(), &session.token)? {
        show_main_window(app);
        return Ok(());
    }
    if state.quitting.load(Ordering::SeqCst) {
        return Ok(());
    }

    let window = if let Some(window) = existing {
        window.unminimize()?;
        window
    } else {
        let monitor = app.primary_monitor()?;
        let (width, height) = monitor
            .as_ref()
            .map(|m| {
                let area = m.work_area().size.to_logical::<f64>(m.scale_factor());
                size(area.width, area.height)
            })
            .unwrap_or((380.0, 560.0));

        let handle = app.clone();
        let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url));
        #[cfg(windows)]
        let builder = builder.disable_drag_drop_handler();
        let window = builder
            .title(tr(zh, "迷你聊天", "Mini Chat"))
            // Life defaults to English before setup. Keep the native title and page in sync.
            .initialization_script(tr(
                zh,
                "window.__QIUYUE_MINI_LANGUAGE__ = 'zh'",
                "window.__QIUYUE_MINI_LANGUAGE__ = 'en'",
            ))
            .data_directory(state.data_dir.join(".webview"))
            .inner_size(width, height)
            .min_inner_size(width.min(300.0), height.min(320.0))
            .always_on_top(true)
            .visible(false)
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_navigation(move |url| {
                let active = handle
                    .state::<Arc<AppState>>()
                    .active_port
                    .load(Ordering::SeqCst);
                if !local_page(url, active) {
                    return false;
                }
                // Life's management and setup shortcuts belong in the full window.
                if url.path() == "/" && matches!(url.fragment(), Some("/overview" | "/apps")) {
                    if let Some(main) = handle.get_webview_window("main") {
                        let _ = main.navigate(url.clone());
                        show_main_window(&handle);
                    }
                }
                matches!(url.path(), "/life" | "/life/")
            })
            .build()?;

        let hide = window.clone();
        window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = hide.hide();
            }
        });
        if let Some(monitor) = monitor {
            let area = monitor.work_area();
            window.set_position(corner(
                area.position,
                area.size,
                window.outer_size()?,
                monitor.scale_factor(),
            ))?;
        }
        window
    };

    window.show()?;
    window.set_focus()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mini_fits_small_and_scaled_work_areas_with_offset_and_decorations() {
        assert_eq!(size(1280.0, 720.0), (380.0, 560.0));
        assert_eq!(size(360.0, 540.0), (312.0, 468.0));
        assert_eq!(
            corner(
                PhysicalPosition::new(0, 0),
                PhysicalSize::new(1366, 768),
                PhysicalSize::new(0, 0),
                1.0
            ),
            PhysicalPosition::new(970, 192)
        );
        assert_eq!(
            corner(
                PhysicalPosition::new(-1920, 60),
                PhysicalSize::new(1920, 1020),
                PhysicalSize::new(600, 912),
                1.5
            ),
            PhysicalPosition::new(-624, 144)
        );
        assert_eq!(
            corner(
                PhysicalPosition::new(40, 20),
                PhysicalSize::new(300, 400),
                PhysicalSize::new(310, 400),
                1.0
            ),
            PhysicalPosition::new(40, 20)
        );
    }

    #[test]
    fn mini_only_accepts_the_active_loopback_origin_without_credentials() {
        let allowed = Url::parse("http://127.0.0.1:5151/life/#/chat").unwrap();
        assert!(local_page(&allowed, 5151));
        assert!(!local_page(&allowed, 0));
        assert!(!local_page(&allowed, 5252));
        for other in [
            "https://example.com:5151/life/",
            "http://localhost:5151/life/",
            "http://127.0.0.1:5151/life/?token=value",
            "http://user@127.0.0.1:5151/life/",
        ] {
            assert!(!local_page(&Url::parse(other).unwrap(), 5151));
        }
    }
}
