use crate::paths::LaunchLayout;
use crate::proxy::detect_system_proxy;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::Deserialize;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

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

#[derive(Debug, Clone)]
pub struct DaemonOverviewSnapshot {
    pub running: bool,
    pub paused: bool,
    pub identity_name: Option<String>,
}

pub struct WebUiSupervisor {
    layout: LaunchLayout,
    child: Option<Child>,
    info: Option<RunningWebUi>,
    stderr_tail: Arc<Mutex<Vec<u8>>>,
}

impl WebUiSupervisor {
    pub fn new(layout: LaunchLayout) -> Self {
        Self {
            layout,
            child: None,
            info: None,
            stderr_tail: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub fn start(&mut self) -> Result<RunningWebUi, String> {
        self.stop_gracefully();

        let token = generate_session_token();
        // The management process installs a reversible proxy dispatcher. Starting
        // with an environment proxy here would make switching back to direct impossible.
        let mut cmd = Command::new(&self.layout.node_bin);
        cmd.arg("--no-use-env-proxy")
            .arg(&self.layout.cli_entry)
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
        if let Some(bundled) = &self.layout.bundled_apps_dir {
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

        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "Failed to launch bundled Node.js runtime ({}): {e}",
                self.layout.node_bin.display()
            )
        })?;

        let stderr_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        self.stderr_tail = Arc::clone(&stderr_buf);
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

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Bundled runtime stdout pipe was unavailable.".to_string())?;

        let (tx, rx) = std::sync::mpsc::channel::<Result<ReadyPayload, String>>();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            let mut signaled = false;
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        if signaled {
                            continue;
                        }
                        let text = line.trim_end_matches(&['\r', '\n'][..]);
                        if let Some(json_str) = text.strip_prefix("QIUYUE_WEBUI_READY ") {
                            match serde_json::from_str::<ReadyPayload>(json_str) {
                                Ok(payload) => {
                                    signaled = true;
                                    let _ = tx.send(Ok(payload));
                                }
                                Err(err) => {
                                    let _ = tx.send(Err(format!("Invalid WebUI readiness JSON: {err}")));
                                    return;
                                }
                            }
                        }
                    }
                    Err(err) => {
                        if !signaled {
                            let _ = tx.send(Err(format!("Failed reading WebUI stdout: {err}")));
                        }
                        return;
                    }
                }
            }
            if !signaled {
                let _ = tx.send(Err("WebUI exited before signaling readiness.".to_string()));
            }
        });

        let ready = match rx.recv_timeout(Duration::from_secs(20)) {
            Ok(Ok(payload)) => payload,
            Ok(Err(err)) => {
                // Allow a naturally exiting process a short grace window so we report its
                // actual exit code and flush its stderr pipe before reading the tail.
                let status = wait_or_kill_child(&mut child, Duration::from_secs(2));
                let _ = stderr_done_rx.recv_timeout(Duration::from_millis(500));
                let base_err = format_exit_error(&err, status);
                let tail = read_bounded_utf8(&stderr_buf);
                let msg = if tail.is_empty() {
                    base_err
                } else {
                    format!("{base_err}\n{tail}")
                };
                return Err(msg);
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stderr_done_rx.recv_timeout(Duration::from_millis(500));
                let tail = read_bounded_utf8(&stderr_buf);
                let msg = if tail.is_empty() {
                    "Timed out waiting for local Qiuyue OS WebUI to start.".to_string()
                } else {
                    format!("Timed out waiting for local Qiuyue OS WebUI to start.\n{tail}")
                };
                return Err(msg);
            }
        };

        let base = format!("http://127.0.0.1:{}", ready.port);
        if ready.port == 0 || ready.url.trim_end_matches('/') != base {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Unexpected local WebUI address.".to_string());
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

fn format_exit_code_detail(code: i32) -> String {
    if code < 0 {
        format!("exit code {code} / 0x{:08x}", code as u32)
    } else {
        format!("exit code {code}")
    }
}

fn format_exit_error(err: &str, status: Option<ExitStatus>) -> String {
    let Some(status) = status else {
        return err.to_string();
    };
    let detail = match status.code() {
        Some(code) => format_exit_code_detail(code),
        None => status.to_string(),
    };
    if let Some(stem) = err.strip_suffix('.') {
        format!("{stem} ({detail}).")
    } else {
        format!("{err} ({detail})")
    }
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
pub fn loopback_json_request(
    port: u16,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&str>,
) -> Result<serde_json::Value, String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))
        .map_err(|e| format!("Failed connecting to local WebUI: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(20)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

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
    if status_code >= 400 {
        return Err(format!("Local WebUI HTTP {status_code}: {decoded_body}"));
    }

    if decoded_body.trim().is_empty() {
        return Ok(serde_json::Value::Null);
    }
    serde_json::from_str(&decoded_body).map_err(|e| format!("Invalid JSON response: {e}"))
}

pub fn fetch_daemon_overview(info: &RunningWebUi) -> Option<DaemonOverviewSnapshot> {
    let val = loopback_json_request(info.port, "GET", "/api/overview", &info.token, None).ok()?;
    let running = val.get("daemon")?.get("running")?.as_bool()?;
    let paused = running && val.get("status")?.get("paused")?.as_bool()?;
    let identity_name = val
        .get("identityName")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    Some(DaemonOverviewSnapshot {
        running,
        paused,
        identity_name,
    })
}

pub fn send_pause_toggle(info: &RunningWebUi, pause: bool) -> Result<(), String> {
    let arg = if pause { "pause" } else { "resume" };
    let body = format!("{{\"args\":[\"{arg}\"]}}");
    loopback_json_request(info.port, "POST", "/api/control", &info.token, Some(&body)).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn overview_response(body: &'static str) -> Option<DaemonOverviewSnapshot> {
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
            write!(socket, "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{body}").unwrap();
        });
        let result = fetch_daemon_overview(&RunningWebUi {
            login_url: String::new(), port, token: "test".to_owned(),
        });
        task.join().unwrap();
        result
    }

    #[test]
    fn incomplete_overview_is_not_evidence_of_running_or_stopped_state() {
        assert!(overview_response("{}").is_none());
        assert!(overview_response(r#"{"daemon":{"running":true},"status":null}"#).is_none());
        assert!(!overview_response(r#"{"daemon":{"running":false}}"#).unwrap().running);
        assert!(overview_response(r#"{"daemon":{"running":true},"status":{"paused":true}}"#).unwrap().paused);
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
    fn formats_exit_codes_including_negative_windows_ntstatus() {
        assert_eq!(format_exit_code_detail(0), "exit code 0");
        assert_eq!(format_exit_code_detail(1), "exit code 1");
        assert_eq!(
            format_exit_code_detail(-1073741515),
            "exit code -1073741515 / 0xc0000135"
        );
    }

    #[test]
    fn waits_for_exiting_child_and_formats_real_exit_status() {
        #[cfg(target_os = "windows")]
        let mut child = Command::new("cmd").args(["/C", "exit", "42"]).spawn().unwrap();
        #[cfg(not(target_os = "windows"))]
        let mut child = Command::new("sh").args(["-c", "exit 42"]).spawn().unwrap();

        let status = wait_or_kill_child(&mut child, Duration::from_secs(2));
        assert_eq!(status.and_then(|s| s.code()), Some(42));
        assert_eq!(
            format_exit_error("WebUI exited before signaling readiness.", status),
            "WebUI exited before signaling readiness (exit code 42)."
        );
    }
}
