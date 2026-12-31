use crate::boot::{Failure, Reason, Stage};
use crate::paths::{runtime_files, LaunchLayout};
use crate::proxy::detect_system_proxy;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::Deserialize;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const STDERR_TAIL_MAX_BYTES: usize = 4096;

#[derive(Debug, Clone)]
pub struct RunningWebUi {
    pub login_url: String,
    pub port: u16,
    pub token: String,
}

#[derive(Debug, Deserialize)]
struct ReadyPayload {
    url: String,
    port: u16,
}

fn follow_webui(reader: impl BufRead, ready: mpsc::Sender<Option<ReadyPayload>>, refresh: mpsc::SyncSender<()>) {
    let mut signaled = false;
    for line in reader.lines().map_while(Result::ok) {
        if !signaled {
            if let Some(json) = line.strip_prefix("QIUYUE_WEBUI_READY ") {
                signaled = true;
                let _ = ready.send(serde_json::from_str(json).ok());
            }
        } else if line == "QIUYUE_TRAY_REFRESH" {
            // A wake-up only. The authenticated overview remains the sole
            // authority for tray state.
            let _ = refresh.try_send(());
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Presence {
    VaultLocked,
    Starting,
    Stopping,
    Stopped,
    Paused,
    Thinking,
    ModelUnavailable,
    BudgetExhausted,
    Retrying,
    Reviewing,
    Resting,
    Autonomous,
    Ready,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DaemonOverviewSnapshot {
    pub presence: Presence,
    pub identity_name: Option<String>,
}

pub struct WebUiSupervisor {
    layout: LaunchLayout,
    child: Option<Child>,
    info: Option<RunningWebUi>,
}

impl WebUiSupervisor {
    pub fn new(layout: LaunchLayout) -> Self {
        Self {
            layout,
            child: None,
            info: None,
        }
    }

    pub fn start(
        &mut self,
        waiting: impl FnOnce(),
        tray_refresh: mpsc::SyncSender<()>,
    ) -> Result<RunningWebUi, Failure> {
        self.stop_gracefully();
        let runtime = runtime_files(&self.layout)
            .ok_or_else(|| Failure::new(Stage::Starting, Reason::RuntimeMissing))?;

        let token = generate_session_token();
        // The management process installs a reversible proxy dispatcher. Starting
        // with an environment proxy here would make switching back to direct impossible.
        let mut cmd = Command::new(&runtime.node_bin);
        cmd.arg("--no-use-env-proxy")
            .arg(&runtime.cli_entry)
            .arg("webui")
            .arg("--desktop")
            .arg("--managed")
            .arg("--host")
            .arg("127.0.0.1")
            .arg("--port")
            .arg("0")
            .arg("--config")
            .arg(&self.layout.config_path);

        if self.layout.portable {
            cmd.arg("--portable");
        }
        if let Some(bundled) = &runtime.bundled_apps_dir {
            cmd.arg("--bundled-apps").arg(bundled);
        }

        // Use a dedicated desktop session token env var so custom `webui.tokenEnv` configs cannot desync
        // and so WebUI can delete it from process.env immediately after reading (ADR-0020).
        cmd.current_dir(&self.layout.data_dir)
            .env("QIUYUE_DESKTOP_SESSION_TOKEN", &token)
            .env("QIUYUE_WEBUI_READY_JSON", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(sys) = detect_system_proxy() {
            cmd.env("QIUYUE_SYSTEM_PROXY", sys);
        } else {
            cmd.env_remove("QIUYUE_SYSTEM_PROXY");
        }

        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|err| {
            let kind = if err.kind() == std::io::ErrorKind::NotFound {
                Reason::RuntimeMissing
            } else {
                Reason::Launch
            };
            Failure::new(Stage::Starting, kind)
        })?;
        waiting();

        let stderr_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let (stderr_done_tx, stderr_done_rx) = std::sync::mpsc::channel::<()>();
        if let Some(mut stderr) = child.stderr.take() {
            let sink = Arc::clone(&stderr_buf);
            std::thread::spawn(move || {
                let mut chunk = [0u8; 1024];
                loop {
                    match stderr.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if let Ok(mut guard) = sink.lock() {
                                append_bounded_bytes(&mut guard, &chunk[..n], STDERR_TAIL_MAX_BYTES);
                            }
                        }
                    }
                }
                let _ = stderr_done_tx.send(());
            });
        } else {
            let _ = stderr_done_tx.send(());
        }

        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(Failure::new(Stage::Waiting, Reason::Interface));
        };

        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || follow_webui(BufReader::new(stdout), tx, tray_refresh));

        let ready = match rx.recv_timeout(Duration::from_secs(20)) {
            Ok(Some(payload)) => payload,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                let status = wait_or_kill_child(&mut child, Duration::from_secs(2));
                let _ = stderr_done_rx.recv_timeout(Duration::from_millis(500));
                return Err(Failure::exited(&read_bounded_utf8(&stderr_buf), status.and_then(|s| s.code())));
            }
            other => {
                let _ = child.kill();
                let _ = child.wait();
                let kind = if other.is_err() { Reason::Timeout } else { Reason::Interface };
                return Err(Failure::new(Stage::Waiting, kind));
            }
        };

        let base = format!("http://127.0.0.1:{}", ready.port);
        if ready.port == 0 || ready.url.trim_end_matches('/') != base {
            let _ = child.kill();
            let _ = child.wait();
            return Err(Failure::new(Stage::Waiting, Reason::Interface));
        }
        let running = RunningWebUi {
            login_url: format!("{base}/login"),
            port: ready.port,
            token,
        };
        self.child = Some(child);
        self.info = Some(running.clone());
        Ok(running)
    }

    pub fn stop_gracefully(&mut self) {
        if let Some(info) = self.info.take() {
            let _ = loopback_json_request(
                info.port,
                "POST",
                "/api/desktop/shutdown",
                &info.token,
                Some("{}"),
            );
        }
        if let Some(mut child) = self.child.take() {
            let deadline = Instant::now() + Duration::from_secs(18);
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => return,
                    Ok(None) if Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(120));
                    }
                    _ => break,
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for WebUiSupervisor {
    fn drop(&mut self) {
        self.stop_gracefully();
    }
}

fn wait_or_kill_child(child: &mut Child, grace: Duration) -> Option<ExitStatus> {
    let deadline = Instant::now() + grace;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(25));
            }
            _ => break,
        }
    }
    let _ = child.kill();
    child.wait().ok()
}

fn append_bounded_bytes(buf: &mut Vec<u8>, data: &[u8], limit: usize) {
    buf.extend_from_slice(data);
    if buf.len() > limit {
        let drain = buf.len() - limit;
        buf.drain(..drain);
    }
}

fn read_bounded_utf8(buf: &Arc<Mutex<Vec<u8>>>) -> String {
    buf.lock()
        .map(|g| String::from_utf8_lossy(&g).trim().to_string())
        .unwrap_or_default()
}

fn generate_session_token() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(64);
    for b in bytes {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn decode_chunked_bytes(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut rest = input;
    while let Some(pos) = find_bytes(rest, b"\r\n") {
        let size_line = String::from_utf8_lossy(&rest[..pos]);
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(size_hex, 16) else {
            break;
        };
        let after = &rest[pos + 2..];
        if size == 0 || after.len() < size {
            break;
        }
        out.extend_from_slice(&after[..size]);
        rest = &after[size..];
        if rest.starts_with(b"\r\n") {
            rest = &rest[2..];
        }
    }
    out
}

/// Minimal loopback-only HTTP/1.1 JSON client to talk to the local WebUI (never routed through system proxies).
/// Parses headers and chunked bodies strictly at the byte level before decoding UTF-8.
fn loopback_request(
    port: u16,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&str>,
) -> Result<(u16, String), String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))
        .map_err(|e| format!("Failed connecting to local WebUI: {e}"))?;
    let timeout = if method == "GET" { 3 } else { 20 };
    stream.set_read_timeout(Some(Duration::from_secs(timeout))).map_err(|e| e.to_string())?;
    stream.set_write_timeout(Some(Duration::from_secs(timeout.min(5)))).map_err(|e| e.to_string())?;

    let payload = body.unwrap_or("");
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n"
    );
    if method != "GET" {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Origin: http://127.0.0.1:{port}\r\n"));
        req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    }
    req.push_str("\r\n");
    if method != "GET" {
        req.push_str(payload);
    }

    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("Write failed: {e}"))?;

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("Read failed: {e}"))?;

    let sep = find_bytes(&raw, b"\r\n\r\n")
        .ok_or_else(|| "Malformed HTTP response from local WebUI.".to_string())?;
    let head = String::from_utf8_lossy(&raw[..sep]);
    let body_raw = &raw[sep + 4..];

    let body_bytes = if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        decode_chunked_bytes(body_raw)
    } else {
        body_raw.to_vec()
    };
    let decoded_body = String::from_utf8_lossy(&body_bytes).into_owned();

    let status_line = head.lines().next().unwrap_or("");
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(500);
    Ok((status_code, decoded_body))
}

pub fn loopback_json_request(
    port: u16,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&str>,
) -> Result<serde_json::Value, String> {
    let (status_code, decoded_body) = loopback_request(port, method, path, token, body)?;
    if status_code >= 400 {
        return Err(format!("Local WebUI HTTP {status_code}: {decoded_body}"));
    }

    if decoded_body.trim().is_empty() {
        return Ok(serde_json::Value::Null);
    }
    serde_json::from_str(&decoded_body).map_err(|e| format!("Invalid JSON response: {e}"))
}

pub fn fetch_daemon_overview(info: &RunningWebUi) -> Option<DaemonOverviewSnapshot> {
    let (status, body) = loopback_request(info.port, "GET", "/api/overview", &info.token, None).ok()?;
    let val: serde_json::Value = serde_json::from_str(&body).ok()?;
    if status == 423 && val["desktopVault"].is_object() {
        return Some(DaemonOverviewSnapshot { presence: Presence::VaultLocked, identity_name: None });
    }
    if status != 200 {
        return None;
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_millis() as u64;
    overview_snapshot(&val, now)
}

// Reuse the tray's authenticated read. Only project coarse presence, never
// wake titles, activity text, model output or private conversation history.
fn overview_snapshot(val: &serde_json::Value, now: u64) -> Option<DaemonOverviewSnapshot> {
    let running = val["daemon"]["running"].as_bool()?;
    let status = &val["status"];
    let service = val["service"]["ActiveState"].as_str();
    let busy = |reason: &str| val["busy"].as_array().is_some_and(|list| list.iter().any(|v| v == reason));
    let warning = match status["health"]["state"].as_str() {
        Some("model_unavailable") => Some(Presence::ModelUnavailable),
        Some("budget_exhausted") => Some(Presence::BudgetExhausted),
        Some("retrying") => Some(Presence::Retrying),
        _ => None,
    };
    let presence = if service == Some("deactivating") {
        Presence::Stopping
    } else if service == Some("activating") || (running && status["ready"] == false) {
        Presence::Starting
    } else if !running {
        Presence::Stopped
    } else if status["paused"].as_bool()? {
        Presence::Paused
    } else if busy("thinking") {
        Presence::Thinking
    } else if let Some(warning) = warning {
        // Only "thinking" confirms a live thought. "calling" can be a recent trace.
        warning
    } else if busy("reviewing") {
        Presence::Reviewing
    } else if busy("calling") {
        Presence::Thinking
    } else if status["lifeEnabled"] == true {
        let resting = status["wakes"].as_array().is_some_and(|wakes| wakes.iter().any(|wake| {
            wake["rest"] == true && wake["status"] == "pending" && wake["dueAt"].as_u64().is_some_and(|due| due > now)
        }));
        if resting { Presence::Resting } else { Presence::Autonomous }
    } else {
        Presence::Ready
    };
    let identity_name = val["identityName"].as_str().map(str::trim).filter(|s| !s.is_empty())
        .map(|name| name.chars().filter(|c| !c.is_control()).take(40).collect());
    Some(DaemonOverviewSnapshot { presence, identity_name })
}

pub fn send_pause_toggle(info: &RunningWebUi, pause: bool) -> Result<(), String> {
    let arg = if pause { "pause" } else { "resume" };
    let body = format!("{{\"args\":[\"{arg}\"]}}");
    loopback_json_request(info.port, "POST", "/api/control", &info.token, Some(&body)).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_post_ready_refresh_signals_wake_the_tray_and_bursts_coalesce() {
        let ready = "QIUYUE_WEBUI_READY {\"url\":\"http://127.0.0.1:7000/\",\"port\":7000}\r\n";
        for (messages, expected) in [
            ("QIUYUE_TRAY_REFRESH extra\n", 0),
            ("QIUYUE_TRAY_REFRESH\r\nQIUYUE_TRAY_REFRESH\n", 1),
        ] {
            let (tx, rx) = mpsc::channel();
            let (refresh, wake) = mpsc::sync_channel(1);
            let output = format!("QIUYUE_TRAY_REFRESH\n{ready}{messages}{ready}");
            follow_webui(output.as_bytes(), tx, refresh);
            assert_eq!(rx.try_recv().unwrap().unwrap().port, 7000);
            assert!(rx.try_recv().is_err());
            assert_eq!(wake.try_iter().count(), expected);
        }
    }

    fn overview_response(body: &'static str) -> Option<DaemonOverviewSnapshot> {
        overview_with_status("200 OK", body)
    }

    fn overview_with_status(status: &'static str, body: &'static str) -> Option<DaemonOverviewSnapshot> {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = server.local_addr().unwrap().port();
        let task = std::thread::spawn(move || {
            let (mut socket, _) = server.accept().unwrap();
            let mut reader = BufReader::new(&socket);
            let mut header = String::new();
            while !header.ends_with("\r\n\r\n") {
                assert!(reader.read_line(&mut header).unwrap() > 0);
            }
            assert!(header.starts_with("GET /api/overview "));
            assert!(header.contains("Authorization: Bearer test\r\n"));
            write!(socket, "HTTP/1.1 {status}\r\nConnection: close\r\n\r\n{body}").unwrap();
        });
        let result = fetch_daemon_overview(&RunningWebUi {
            login_url: String::new(), port, token: "test".to_owned(),
        });
        task.join().unwrap();
        result
    }

    #[test]
    fn tray_recognizes_a_locked_vault_only_from_the_authenticated_challenge() {
        let challenge = r#"{"desktopVault":{"provider":"password"}}"#;
        let locked = overview_with_status("423 Locked", challenge).unwrap();
        assert_eq!(locked.presence, Presence::VaultLocked);
        assert!(locked.identity_name.is_none());
        assert!(overview_with_status("423 Locked", "{}").is_none());
        assert!(overview_with_status("401 Unauthorized", challenge).is_none());
    }

    #[test]
    fn incomplete_overview_is_not_evidence_of_running_or_stopped_state() {
        assert!(overview_response("{}").is_none());
        assert!(overview_response(r#"{"daemon":{"running":true},"status":null}"#).is_none());
        assert_eq!(overview_response(r#"{"daemon":{"running":false}}"#).unwrap().presence, Presence::Stopped);
        assert_eq!(overview_response(r#"{"daemon":{"running":true},"status":{"paused":true}}"#).unwrap().presence, Presence::Paused);
    }

    #[test]
    fn overview_reports_attention_health_before_background_activity() {
        use serde_json::json;
        let mut data = json!({
            "daemon": {"running": true},
            "status": {"paused": false, "lifeEnabled": false},
        });
        let phase = |data: &serde_json::Value| overview_snapshot(data, 100).unwrap().presence;
        assert_eq!(phase(&data), Presence::Ready); // Older daemon.
        for state in ["ok", "future_state"] {
            data["status"]["health"] = json!({"state": state, "quarantined": 2});
            assert_eq!(phase(&data), Presence::Ready);
        }
        for (state, expected) in [
            ("model_unavailable", Presence::ModelUnavailable),
            ("budget_exhausted", Presence::BudgetExhausted),
            ("retrying", Presence::Retrying),
        ] {
            data["status"]["health"] = json!({"state": state});
            assert_eq!(phase(&data), expected);
            data["busy"] = json!(["reviewing", "calling"]);
            assert_eq!(phase(&data), expected);
            data["busy"] = json!([]);
        }
        data["status"]["lifeEnabled"] = json!(true);
        data["status"]["wakes"] = json!([{"rest": true, "status": "pending", "dueAt": 200}]);
        assert_eq!(phase(&data), Presence::Retrying);
        data["busy"] = json!(["thinking", "reviewing"]);
        assert_eq!(phase(&data), Presence::Thinking);
        data["status"]["paused"] = json!(true);
        assert_eq!(phase(&data), Presence::Paused);
        data["daemon"]["running"] = json!(false);
        assert_eq!(phase(&data), Presence::Stopped);
        data["service"] = json!({"ActiveState": "activating"});
        assert_eq!(phase(&data), Presence::Starting);
        data["service"] = json!({"ActiveState": "deactivating"});
        assert_eq!(phase(&data), Presence::Stopping);
    }

    #[test]
    fn overview_distinguishes_activity_rest_pause_and_autonomy() {
        use serde_json::json;
        let mut data = json!({
            "identityName": "  小月  ", "daemon": {"running":true},
            "status": {"paused":false, "lifeEnabled":true, "wakes":[
                {"rest": true, "status":"pending", "dueAt":200, "title":"private"}
            ]},
        });
        let phase = |data: &serde_json::Value| overview_snapshot(data, 100).unwrap().presence;
        assert_eq!(phase(&data), Presence::Resting);
        let after = overview_snapshot(&data, 200).unwrap();
        assert_eq!(after.presence, Presence::Autonomous);
        assert_eq!(after.identity_name.as_deref(), Some("小月"));
        data["status"]["lifeEnabled"] = json!(false);
        assert_eq!(phase(&data), Presence::Ready);
        data["busy"] = json!(["reviewing", "calling"]);
        assert_eq!(phase(&data), Presence::Reviewing);
        data["busy"] = json!(["thinking"]);
        assert_eq!(phase(&data), Presence::Thinking);
        data["status"]["paused"] = json!(true);
        assert_eq!(phase(&data), Presence::Paused);
        data["status"]["ready"] = json!(false);
        assert_eq!(phase(&data), Presence::Starting);
        data["service"] = json!({"ActiveState": "deactivating"});
        assert_eq!(phase(&data), Presence::Stopping);
    }

    #[test]
    fn generates_unique_high_entropy_hex_tokens() {
        let a = generate_session_token();
        let b = generate_session_token();
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn decodes_chunked_body_with_split_multibyte_utf8() {
        // Split a 3-byte Chinese character ("秋" = E7 A7 8B) across two HTTP chunks.
        let mut raw = Vec::new();
        raw.extend_from_slice(b"2\r\n");
        raw.extend_from_slice(&[0xE7, 0xA7]);
        raw.extend_from_slice(b"\r\n4\r\n");
        raw.extend_from_slice(&[0x8B, 0xE6, 0x9C, 0x88]);
        raw.extend_from_slice(b"\r\n0\r\n\r\n");

        let decoded = decode_chunked_bytes(&raw);
        assert_eq!(String::from_utf8(decoded).unwrap(), "秋月");
    }

    #[test]
    fn bounded_stderr_never_panics_on_multibyte_utf8() {
        let mut buf = Vec::new();
        let chinese = "秋月数字生命错误日志".repeat(300);
        append_bounded_bytes(&mut buf, chinese.as_bytes(), 128);
        assert_eq!(buf.len(), 128);
        let text = String::from_utf8_lossy(&buf);
        assert!(!text.is_empty());
    }

    #[test]
    fn waits_for_exiting_child_and_reports_real_exit_status() {
        #[cfg(target_os = "windows")]
        let mut child = Command::new("cmd").args(["/C", "exit", "42"]).spawn().unwrap();
        #[cfg(not(target_os = "windows"))]
        let mut child = Command::new("sh").args(["-c", "exit 42"]).spawn().unwrap();

        let status = wait_or_kill_child(&mut child, Duration::from_secs(2));
        assert_eq!(status.and_then(|s| s.code()), Some(42));
        assert!(Failure::exited("", status.and_then(|s| s.code())).diagnostics.ends_with("exit code 42"));
    }
}
