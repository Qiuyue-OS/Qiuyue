use super::{perform_graceful_quit, show_main_window, tr, AppState};
use crate::runtime::{fetch_daemon_overview, send_pause_toggle, DaemonOverviewSnapshot, Presence};
use std::sync::{atomic::Ordering, mpsc::Receiver, Arc, Mutex};
use std::time::Duration;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{App, AppHandle, Manager, Wry};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

#[derive(Clone, Default, PartialEq)]
enum Status {
    #[default]
    Starting,
    Failed,
    Disconnected,
    Connected(DaemonOverviewSnapshot),
    Quitting,
}

impl Status {
    fn label(&self, zh: bool) -> String {
        match self {
            Self::Starting => tr(zh, "启动中…", "Starting…"),
            Self::Failed => tr(zh, "启动失败", "Start failed"),
            Self::Disconnected => tr(zh, "暂时无法连接", "Disconnected"),
            Self::Quitting => tr(zh, "正在退出…", "Quitting…"),
            Self::Connected(snap) => {
                let name = snap.identity_name.as_deref().unwrap_or(tr(zh, "秋月 OS", "Qiuyue OS"));
                let state = match snap.presence {
                    Presence::VaultLocked => tr(zh, "请打开窗口解锁凭据库", "Open window to unlock vault"),
                    Presence::Starting => tr(zh, "启动中…", "Starting…"),
                    Presence::Stopping => tr(zh, "正在停止…", "Stopping…"),
                    Presence::Stopped => tr(zh, "未启动", "Stopped"),
                    Presence::Paused => tr(zh, "已暂停", "Paused"),
                    Presence::Thinking => tr(zh, "正在思考", "Thinking"),
                    Presence::ModelUnavailable => tr(zh, "模型不可用", "Model unavailable"),
                    Presence::BudgetExhausted => tr(zh, "今日额度已用完", "Daily budget exhausted"),
                    Presence::Retrying => tr(zh, "模型暂时不可用", "Model temporarily unavailable"),
                    Presence::Reviewing => tr(zh, "正在整理回忆", "Revisiting memories"),
                    Presence::Resting => tr(zh, "正在休息", "Resting"),
                    Presence::Autonomous => tr(zh, "自主生活中", "Autonomous life"),
                    Presence::Ready => tr(zh, "就绪", "Ready"),
                };
                return format!("{name} · {state}");
            }
        }
        .to_owned()
    }

    fn paused(&self) -> Option<bool> {
        match self {
            Self::Connected(snap) => match snap.presence {
                Presence::VaultLocked | Presence::Starting | Presence::Stopping | Presence::Stopped => None,
                presence => Some(presence == Presence::Paused),
            },
            _ => None,
        }
    }
}

#[derive(Default)]
struct PollSchedule {
    retry_secs: u64,
}

impl PollSchedule {
    fn after(&mut self, status: &Status, visible: bool) -> Duration {
        let seconds = match status {
            Status::Starting | Status::Failed => 2, // Local boot state, no HTTP.
            Status::Disconnected | Status::Connected(DaemonOverviewSnapshot {
                presence: Presence::Starting | Presence::Stopping, ..
            }) => {
                let delay = self.retry_secs.max(1);
                self.retry_secs = (delay * 2).min(15);
                return Duration::from_secs(delay);
            }
            Status::Connected(snap) if matches!(snap.presence, Presence::Paused | Presence::Stopped) => 15,
            _ if !visible => 12,
            _ => 5,
        };
        self.retry_secs = 0;
        Duration::from_secs(seconds)
    }
}

#[derive(Debug, PartialEq)]
enum Action {
    Mini,
    Pause(bool),
    Login(bool),
    Folder,
}

enum Completion {
    Mini(bool),
    Pause { target: bool, acknowledged: bool, observed: Status },
    Login { target: bool, acknowledged: bool, observed: Option<bool> },
    Folder(bool),
}

#[derive(Default, Clone, PartialEq)]
struct Model {
    status: Status,
    login: Option<bool>,
    changing_pause: bool,
    toggling_mini: bool,
    changing_login: bool,
    opening_folder: bool,
    revision: u64,
}

impl Model {
    fn quitting(&self) -> bool {
        matches!(self.status, Status::Quitting)
    }

    fn can_toggle_mini(&self) -> bool {
        // The Life page can still be available while a daemon probe times out.
        !self.toggling_mini && match &self.status {
            Status::Connected(snap) => snap.presence != Presence::VaultLocked,
            Status::Disconnected => true,
            _ => false,
        }
    }

    fn begin(&mut self, id: &str) -> Option<Action> {
        if self.quitting() {
            return None;
        }
        let action = match id {
            "mini" if self.can_toggle_mini() => {
                self.toggling_mini = true;
                Action::Mini
            }
            "toggle_pause" if !self.changing_pause => {
                let target = !self.status.paused()?;
                self.changing_pause = true;
                Action::Pause(target)
            }
            "autostart" if !self.changing_login => {
                let target = !self.login?;
                self.changing_login = true;
                Action::Login(target)
            }
            "data_dir" if !self.opening_folder => {
                self.opening_folder = true;
                Action::Folder
            }
            _ => return None,
        };
        if matches!(action, Action::Pause(_) | Action::Login(_)) {
            self.revision += 1;
        }
        Some(action)
    }

    // An overview that began before a command cannot replace its read-back.
    fn observe(&mut self, revision: u64, status: Status, login: Option<bool>) {
        if self.quitting() || self.revision != revision {
            return;
        }
        if !self.changing_pause {
            self.status = status;
        }
        if !self.changing_login {
            self.login = login;
        }
    }

    fn finish(&mut self, result: Completion, zh: bool) -> Option<&'static str> {
        if self.quitting() {
            return None;
        }
        match result {
            Completion::Mini(ok) => {
                self.toggling_mini = false;
                (!ok).then(|| tr(zh, "无法切换迷你聊天窗。", "Could not toggle Mini Chat."))
            }
            Completion::Pause { target, acknowledged, observed } => {
                self.revision += 1;
                self.changing_pause = false;
                self.status = observed;
                if self.status.paused() == Some(target) {
                    return None;
                }
                if !acknowledged && self.status.paused().is_some() {
                    return Some(if target {
                        tr(
                            zh,
                            "当前未暂停。请在控制面板查看运行状态。",
                            "Not paused. Check the status in the control panel.",
                        )
                    } else {
                        tr(
                            zh,
                            "仍处于暂停状态。请在控制面板检查。",
                            "Still paused. Check the status in the control panel.",
                        )
                    });
                }
                Some(if target {
                    tr(
                        zh,
                        "未确认暂停。请在控制面板查看运行状态。",
                        "Pause unconfirmed. Check the status in the control panel.",
                    )
                } else {
                    tr(
                        zh,
                        "未确认恢复。请在控制面板查看运行状态。",
                        "Resume unconfirmed. Check the status in the control panel.",
                    )
                })
            }
            Completion::Login { target, acknowledged, observed } => {
                self.revision += 1;
                self.changing_login = false;
                self.login = observed;
                if !acknowledged && observed == Some(!target) {
                    return Some(tr(
                        zh,
                        "未能更改登录时启动设置。请检查系统登录项权限。",
                        "Could not change launch at login. Check login item permissions.",
                    ));
                }
                (observed != Some(target)).then(|| {
                    tr(
                        zh,
                        "未确认登录时启动设置。请检查系统登录项。",
                        "Could not confirm launch at login. Check your system login items.",
                    )
                })
            }
            Completion::Folder(opened) => {
                self.opening_folder = false;
                (!opened).then(|| {
                    tr(
                        zh,
                        "无法打开数据文件夹。请检查目录和访问权限。",
                        "Could not open the data folder. Check the path and permissions.",
                    )
                })
            }
        }
    }
}

struct Tray {
    model: Mutex<Model>,
    zh: bool,
    icon: TrayIcon<Wry>,
    status: MenuItem<Wry>,
    open: MenuItem<Wry>,
    mini: MenuItem<Wry>,
    pause: MenuItem<Wry>,
    login: CheckMenuItem<Wry>,
    folder: MenuItem<Wry>,
    quit: MenuItem<Wry>,
}

impl Tray {
    // Only the main thread publishes menu changes. Release the model lock before
    // calling the native menu APIs, which can themselves dispatch events.
    fn update<T>(&self, edit: impl FnOnce(&mut Model) -> T) -> T {
        let (result, model) = {
            let mut model = self.model.lock().unwrap();
            let before = model.clone();
            let result = edit(&mut model);
            if *model == before {
                return result;
            }
            (result, model.clone())
        };
        let label = model.status.label(self.zh);
        let _ = self.status.set_text(label.replace('&', "&&"));
        let _ = self.icon.set_tooltip(Some(&label));
        let active = !model.quitting();
        let _ = self.open.set_enabled(active);
        let _ = self.mini.set_enabled(model.can_toggle_mini());
        let _ = self.quit.set_enabled(active);
        let _ = self.folder.set_enabled(active && !model.opening_folder);
        let _ = self.pause.set_enabled(active && !model.changing_pause && model.status.paused().is_some());
        let _ = self.pause.set_text(if model.status.paused() == Some(true) {
            tr(self.zh, "恢复思考", "Resume")
        } else {
            tr(self.zh, "暂停思考", "Pause")
        });
        let _ = self.login.set_enabled(active && !model.changing_login && model.login.is_some());
        let _ = self.login.set_text(if model.login.is_some() {
            tr(self.zh, "登录时启动", "Launch at Login")
        } else {
            tr(self.zh, "登录时启动状态未知", "Login setting unavailable")
        });
        let _ = self.login.set_checked(model.login.unwrap_or(false));
        result
    }
}

pub(super) fn show_quitting(app: &AppHandle) {
    app.state::<Tray>().update(|model| model.status = Status::Quitting);
}

fn run_action(app: &AppHandle, state: &AppState, action: Action) -> Completion {
    match action {
        Action::Mini => Completion::Mini(crate::mini::toggle(app, app.state::<Tray>().zh).is_ok()),
        Action::Pause(target) => {
            // A lost reply may follow a successful change. Never resend: read
            // the actual state once, even after an HTTP error.
            let info = state.running_webui();
            let acknowledged = info.as_ref().is_some_and(|webui| send_pause_toggle(webui, target).is_ok());
            let observed = info.as_ref().and_then(fetch_daemon_overview);
            Completion::Pause {
                target,
                acknowledged,
                observed: observed.map(Status::Connected).unwrap_or(Status::Disconnected),
            }
        }
        Action::Login(target) => {
            let manager = app.autolaunch();
            let result = if target { manager.enable() } else { manager.disable() };
            Completion::Login { target, acknowledged: result.is_ok(), observed: manager.is_enabled().ok() }
        }
        Action::Folder => Completion::Folder(super::open_folder(app, &state.data_dir).is_ok()),
    }
}

fn menu_event(app: &AppHandle, id: &str) {
    let state = app.state::<Arc<AppState>>();
    if state.quitting.load(Ordering::SeqCst) {
        return;
    }
    match id {
        "open" => return show_main_window(app),
        "quit" => return perform_graceful_quit(app, &state),
        "mini" | "toggle_pause" | "autostart" | "data_dir" => {}
        _ => return,
    }
    let Some(action) = app.state::<Tray>().update(|model| model.begin(id)) else {
        return;
    };
    let app = app.clone();
    let state = Arc::clone(&state);
    std::thread::spawn(move || {
        if state.quitting.load(Ordering::SeqCst) {
            return;
        }
        let result = run_action(&app, &state, action);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if state.quitting.load(Ordering::SeqCst) {
                return;
            }
            let tray = handle.state::<Tray>();
            if let Some(message) = tray.update(|model| model.finish(result, tray.zh)) {
                handle
                    .dialog()
                    .message(message)
                    .title(tr(tray.zh, "秋月 OS", "Qiuyue OS"))
                    .kind(MessageDialogKind::Warning)
                    .show(|_| {});
            }
        });
    });
}

fn poll(app: AppHandle, state: Arc<AppState>, wake: Receiver<()>) {
    let mut schedule = PollSchedule::default();
    let mut delay = Duration::from_secs(1);
    loop {
        let _ = wake.recv_timeout(delay);
        if state.quitting.load(Ordering::SeqCst) {
            break;
        }
        let revision = app.state::<Tray>().model.lock().unwrap().revision;
        let status = if let Some(info) = state.running_webui() {
            fetch_daemon_overview(&info).map(Status::Connected).unwrap_or(Status::Disconnected)
        } else if state.boot_state.lock().is_ok_and(|boot| boot.splash.error.is_some()) {
            Status::Failed
        } else {
            Status::Starting
        };
        let visible = ["main", "mini"].iter().any(|label| {
            app.get_webview_window(label).is_some_and(|window| {
                window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false)
            })
        });
        delay = schedule.after(&status, visible);
        let login = app.autolaunch().is_enabled().ok();
        let handle = app.clone();
        let state = Arc::clone(&state);
        let _ = app.run_on_main_thread(move || {
            if !state.quitting.load(Ordering::SeqCst) {
                handle.state::<Tray>().update(|model| model.observe(revision, status, login));
            }
        });
    }
}

pub(super) fn install(app: &App, state: Arc<AppState>, zh: bool, wake: Receiver<()>) -> tauri::Result<()> {
    let enabled = app.autolaunch().is_enabled().ok();
    let status = MenuItem::with_id(app, "status", Status::Starting.label(zh), false, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", tr(zh, "打开秋月 OS", "Open Qiuyue OS"), true, None::<&str>)?;
    let mini = MenuItem::with_id(app, "mini", tr(zh, "切换迷你聊天窗", "Toggle Mini Chat"), false, None::<&str>)?;
    let pause = MenuItem::with_id(app, "toggle_pause", tr(zh, "暂停思考", "Pause"), false, None::<&str>)?;
    let login = CheckMenuItem::with_id(
        app,
        "autostart",
        tr(zh, "登录时启动", "Launch at Login"),
        enabled.is_some(),
        enabled.unwrap_or(false),
        None::<&str>,
    )?;
    let folder = MenuItem::with_id(app, "data_dir", tr(zh, "打开数据文件夹", "Open Data Folder"), true, None::<&str>)?;
    let mac = cfg!(target_os = "macos");
    let quit = MenuItem::with_id(
        app,
        "quit",
        if mac { tr(zh, "退出秋月 OS", "Quit Qiuyue OS") } else { tr(zh, "退出", "Quit") },
        true,
        mac.then_some("CmdOrCtrl+Q"),
    )?;
    // Tauri's default macOS application submenu ends in AppKit terminate:,
    // which can bypass ExitRequested. Share the tray action and accelerator
    // instead, preserving all the standard About, Hide and Services items.
    if mac {
        if let Some(menu) = app.menu() {
            if let Some(application) = menu.items()?.first().and_then(|item| item.as_submenu()) {
                if let Some(last) = application.items()?.last().and_then(|item| item.as_predefined_menuitem()) {
                    application.remove(last)?;
                    application.append(&quit)?;
                }
            }
        }
    }
    let menu = Menu::with_items(
        app,
        &[
            &status,
            &open,
            &mini,
            &pause,
            &PredefinedMenuItem::separator(app)?,
            &login,
            &folder,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    let tray_icon =
        app.default_window_icon().cloned().ok_or_else(|| std::io::Error::other("Missing default application icon"))?;
    let icon = TrayIconBuilder::with_id("qiuyue-tray")
        .icon(tray_icon)
        .tooltip(Status::Starting.label(zh))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main_window(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| menu_event(app, event.id().as_ref()))
        .build(app)?;
    app.manage(Tray {
        model: Mutex::new(Model { login: enabled, ..Model::default() }),
        zh,
        icon,
        status,
        open,
        mini,
        pause,
        login,
        folder,
        quit,
    });
    let handle = app.handle().clone();
    std::thread::spawn(move || poll(handle, state, wake));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn live(paused: bool) -> Status {
        Status::Connected(DaemonOverviewSnapshot {
            presence: if paused { Presence::Paused } else { Presence::Ready },
            identity_name: Some("Test".into()),
        })
    }

    #[test]
    fn bilingual_presence_and_polling_use_only_the_resident_and_current_phase() {
        for (presence, zh, en) in [
            (Presence::Thinking, "正在思考", "Thinking"),
            (Presence::ModelUnavailable, "模型不可用", "Model unavailable"),
            (Presence::BudgetExhausted, "今日额度已用完", "Daily budget exhausted"),
            (Presence::Retrying, "模型暂时不可用", "Model temporarily unavailable"),
            (Presence::Resting, "正在休息", "Resting"),
            (Presence::Autonomous, "自主生活中", "Autonomous life"),
            (Presence::Paused, "已暂停", "Paused"),
            (Presence::Ready, "就绪", "Ready"),
        ] {
            let status = Status::Connected(DaemonOverviewSnapshot { presence, identity_name: Some("Aki".into()) });
            assert_eq!(status.label(true), format!("Aki · {zh}"));
            assert_eq!(status.label(false), format!("Aki · {en}"));
        }
        let stopped = Status::Connected(DaemonOverviewSnapshot { presence: Presence::Stopped, identity_name: None });
        assert_eq!(stopped.label(true), "秋月 OS · 未启动");
        assert_eq!(stopped.paused(), None);
        let mut schedule = PollSchedule::default();
        let normal = schedule.after(&live(false), true);
        for delay in [schedule.after(&live(false), false), schedule.after(&live(true), true), schedule.after(&stopped, true)] {
            assert!(delay > normal && delay <= Duration::from_secs(15));
        }
    }

    #[test]
    fn short_reconnect_probes_back_off_and_reset_after_recovery() {
        let mut schedule = PollSchedule::default();
        let starting = Status::Connected(DaemonOverviewSnapshot { presence: Presence::Starting, identity_name: None });
        for status in [Status::Disconnected, starting] {
            for seconds in [1, 2, 4, 8, 15, 15] {
                assert_eq!(schedule.after(&status, false), Duration::from_secs(seconds));
            }
            assert_eq!(schedule.after(&live(false), true), Duration::from_secs(5));
            assert_eq!(schedule.after(&live(false), false), Duration::from_secs(12));
        }
    }

    #[test]
    fn locked_vault_names_the_required_action_and_disables_life_controls() {
        let mut model = Model::default();
        let status = Status::Connected(DaemonOverviewSnapshot { presence: Presence::VaultLocked, identity_name: None });
        model.observe(0, status, Some(false));
        assert!(model.status.label(true).contains("解锁凭据库"));
        assert!(model.status.label(false).contains("unlock vault"));
        assert_eq!(model.begin("toggle_pause"), None);
        assert_eq!(model.begin("mini"), None);
        assert_eq!(model.begin("autostart"), Some(Action::Login(true)));
    }

    #[test]
    fn mini_is_available_after_startup_and_serializes_toggles() {
        let mut model = Model::default();
        assert_eq!(model.begin("mini"), None);
        model.observe(0, live(true), None);
        assert_eq!(model.begin("mini"), Some(Action::Mini));
        assert_eq!(model.begin("mini"), None);
        assert_eq!(model.finish(Completion::Mini(true), false), None);
        assert_eq!(model.begin("mini"), Some(Action::Mini));
    }

    #[test]
    fn pause_uses_readback_after_lost_reply_and_rejects_duplicate_clicks_and_old_polls() {
        let mut model = Model::default();
        assert_eq!(model.begin("toggle_pause"), None);
        model.observe(0, live(false), Some(false));
        assert_eq!(model.begin("toggle_pause"), Some(Action::Pause(true)));
        let during = model.revision;
        assert_eq!(model.begin("toggle_pause"), None);
        assert_eq!(
            model.finish(Completion::Pause { target: true, acknowledged: false, observed: live(true) }, false),
            None
        );
        model.observe(during, live(false), None);
        assert_eq!(model.status.label(false), "Test · Paused");
        assert_eq!(model.begin("toggle_pause"), Some(Action::Pause(false)));
        let message =
            model.finish(Completion::Pause { target: false, acknowledged: false, observed: live(true) }, true);
        assert!(message.unwrap().contains("暂停"));
        assert_eq!(model.status.paused(), Some(true));
    }

    #[test]
    fn disconnected_status_replaces_last_label_until_recovery() {
        let mut model = Model::default();
        model.observe(0, live(false), Some(false));
        model.begin("toggle_pause");
        assert!(model
            .finish(Completion::Pause { target: true, acknowledged: true, observed: Status::Disconnected }, false)
            .unwrap()
            .contains("unconfirmed"));
        assert_eq!(model.status.label(false), "Disconnected");
        assert_eq!(model.begin("toggle_pause"), None);
        model.observe(model.revision, live(true), Some(false));
        assert_eq!(model.begin("toggle_pause"), Some(Action::Pause(false)));
    }

    #[test]
    fn login_and_folder_failures_restore_controls_without_inventing_a_login_setting() {
        let mut model = Model::default();
        assert_eq!(model.begin("data_dir"), Some(Action::Folder));
        assert_eq!(model.begin("data_dir"), None);
        assert!(model.finish(Completion::Folder(false), false).unwrap().contains("folder"));
        assert_eq!(model.begin("data_dir"), Some(Action::Folder));
        assert_eq!(model.finish(Completion::Folder(true), true), None);
        model.observe(model.revision, Status::Failed, Some(true));
        assert_eq!(model.begin("autostart"), Some(Action::Login(false)));
        assert_eq!(model.begin("autostart"), None);
        assert!(model
            .finish(Completion::Login { target: false, acknowledged: false, observed: Some(true) }, false)
            .is_some());
        assert_eq!(model.login, Some(true));
        assert_eq!(model.begin("autostart"), Some(Action::Login(false)));
        assert!(model.finish(Completion::Login { target: false, acknowledged: false, observed: None }, true).is_some());
        assert_eq!(model.begin("autostart"), None);
        model.observe(model.revision, Status::Disconnected, Some(false));
        assert_eq!(model.begin("autostart"), Some(Action::Login(true)));
    }

    #[test]
    fn quitting_cannot_be_overwritten_by_a_poll_or_completion() {
        let mut model = Model::default();
        model.observe(0, live(true), Some(false));
        model.begin("toggle_pause");
        model.status = Status::Quitting;
        model.observe(model.revision, live(false), Some(true));
        assert_eq!(
            model.finish(
                Completion::Pause { target: false, acknowledged: false, observed: Status::Disconnected },
                false
            ),
            None
        );
        assert_eq!(model.status.label(false), "Quitting…");
        assert_eq!(model.status.label(true), "正在退出…");
        for id in ["toggle_pause", "data_dir", "autostart"] {
            assert_eq!(model.begin(id), None);
        }
    }
}
