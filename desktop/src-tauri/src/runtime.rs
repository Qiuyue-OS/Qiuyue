use crate::paths::LaunchLayout;
use crate::proxy::{merged_no_proxy, resolve_proxy_for_data_dir};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::Deserialize;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::process::{Child, Command, Stdio};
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
    last_error: Option<String>,
    stderr_tail: Arc<Mutex<Vec<u8>>>,
}

impl WebUiSupervisor {
    pub fn new(layout: LaunchLayout) -> Self {
        Self {
            layout,
            child: None,
            info: None,
            last_error: None,
            stderr_tail: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub fn layout(&self) -> &LaunchLayout {
        &self.layout
    }

    pub fn info(&self) -> Option<&RunningWebUi> {
        self.info.as_ref()
    }

    pub fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
    }

    pub fn start(&mut self) -> Result<RunningWebUi, String> {
        match self.start_with_proxy(true) {
            Ok(running) => Ok(running),
            Err(first_err) => {
                let proxy = resolve_proxy_for_data_dir(&self.layout.data_dir);
                if proxy.effective_proxy.is_some() {
                    // If an invalid/unreachable proxy prevented Node boot, retry once directly
                    // so the user can still reach the settings page to fix proxy configuration.
                    if let Ok(running) = self.start_with_proxy(false) {
                        return Ok(running);
                    }
                }
                self.last_error = Some(first_err.clone());
                Err(first_err)
            }
        }
    }

    fn start_with_proxy(&mut self, enable_proxy: bool) -> Result<RunningWebUi, String> {
        self.stop_gracefully();
        self.last_error = None;

        let token = generate_session_token();
        let proxy = resolve_proxy_for_data_dir(&self.layout.data_dir);
        let effective_proxy = if enable_proxy {
            proxy.effective_proxy.clone()
        } else {
            None
        };
        let no_proxy = merged_no_proxy();

        let mut cmd = Command::new(&self.layout.node_bin);
        if effective_proxy.is_some() {
            cmd.arg("--use-env-proxy");
        }
        cmd.arg(&self.layout.cli_entry)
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
            .env("NO_PROXY", &no_proxy)
            .env("no_proxy", &no_proxy)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(sys) = &proxy.system_proxy {
            cmd.env("QIUYUE_SYSTEM_PROXY", sys);
        } else {
            cmd.env_remove("QIUYUE_SYSTEM_PROXY");
        }

        if let Some(eff) = &effective_proxy {
            cmd.env("HTTP_PROXY", eff)
                .env("HTTPS_PROXY", eff)
                .env("http_proxy", eff)
                .env("https_proxy", eff);
        } else {
            cmd.env_remove("HTTP_PROXY")
                .env_remove("HTTPS_PROXY")
                .env_remove("ALL_PROXY")
                .env_remove("http_proxy")
                .env_remove("https_proxy")
                .env_remove("all_proxy");
        }

        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|e| {
            let msg = format!(
                "Failed to launch bundled Node.js runtime ({}): {e}",
                self.layout.node_bin.display()
            );
            self.last_error = Some(msg.clone());
            msg
        })?;

        let stderr_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        self.stderr_tail = Arc::clone(&stderr_buf);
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
            });
        }

        let stdout = child.stdout.take().ok_or_else(|| {
            let msg = "Bundled runtime stdout pipe was unavailable.".to_string();
            self.last_error = Some(msg.clone());
            msg
        })?;

        let (tx, rx) = std::sync::mpsc::channel::<Result<ReadyPayload, String>>();
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                match line {
                    Ok(text) => {
                        if let Some(json_str) = text.strip_prefix("QIUYUE_WEBUI_READY ") {
                            match serde_json::from_str::<ReadyPayload>(json_str) {
                                Ok(payload) => {
                                    let _ = tx.send(Ok(payload));
                                    return;
                                }
                                Err(err) => {
                                    let _ = tx.send(Err(format!("Invalid WebUI readiness JSON: {err}")));
                                    return;
                                }
                            }
                        }
                    }
                    Err(err) => {
                        let _ = tx.send(Err(format!("Failed reading WebUI stdout: {err}")));
                        return;
                    }
                }
            }
            let _ = tx.send(Err("WebUI exited before signaling readiness.".to_string()));
        });

        let ready = match rx.recv_timeout(Duration::from_secs(20)) {
            Ok(Ok(payload)) => payload,
            Ok(Err(err)) => {
                let _ = child.kill();
                let _ = child.wait();
                let tail = read_bounded_utf8(&stderr_buf);
                let msg = if tail.is_empty() {
                    err
                } else {
                    format!("{err}\n{tail}")
                };
                self.last_error = Some(msg.clone());
                return Err(msg);
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                let tail = read_bounded_utf8(&stderr_buf);
                let msg = if tail.is_empty() {
                    "Timed out waiting for local Qiuyue OS WebUI to start.".to_string()
                } else {
                    format!("Timed out waiting for local Qiuyue OS WebUI to start.\n{tail}")
                };
                self.last_error = Some(msg.clone());
                return Err(msg);
            }
        };

        let base = ready.url.trim_end_matches('/').to_string();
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
    let running = val
        .get("daemon")
        .and_then(|d| d.get("running"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let paused = val
        .get("status")
        .and_then(|s| s.get("paused"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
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
}
