use serde::Deserialize;
use std::env;
use std::fs;
use std::path::Path;

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct DesktopSettingsFile {
    close_to_tray_notice_dismissed: Option<bool>,
}

pub fn read_close_notice_dismissed(data_dir: &Path) -> bool {
    let path = data_dir.join("desktop-settings.json");
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<DesktopSettingsFile>(&text).ok())
        .and_then(|cfg| cfg.close_to_tray_notice_dismissed)
        .unwrap_or(false)
}

pub fn mark_close_notice_dismissed(data_dir: &Path) {
    let path = data_dir.join("desktop-settings.json");
    let mut obj = fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    obj.insert(
        "closeToTrayNoticeDismissed".to_string(),
        serde_json::Value::Bool(true),
    );
    if let Ok(serialized) = serde_json::to_string_pretty(&serde_json::Value::Object(obj)) {
        let _ = fs::write(&path, format!("{serialized}\n"));
    }
}

/// Accept strictly the protocols supported by Node 24 `--use-env-proxy` (`http://`, `https://`, `socks5://`).
/// Rejects `socks4://`, `socks4a://`, `socks5h://`, and query/fragment strings that crash Node pre-execution.
pub fn normalize_proxy_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    if trimmed.contains("://") {
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("http://")
            || lower.starts_with("https://")
            || lower.starts_with("socks5://")
        {
            return Some(trimmed.trim_end_matches('/').to_string());
        }
        return None;
    }
    // Windows ProxyServer values are frequently bare `host:port` (e.g. `127.0.0.1:7890`).
    if trimmed.contains(':') {
        return Some(format!("http://{}", trimmed.trim_end_matches('/')));
    }
    None
}

/// Parse Windows `ProxyServer` strings like `127.0.0.1:7890` or `http=127.0.0.1:7890;https=127.0.0.1:7890`.
#[allow(dead_code)]
pub fn parse_windows_proxy_server(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if !trimmed.contains('=') {
        return normalize_proxy_url(trimmed);
    }
    let mut https_candidate = None;
    let mut http_candidate = None;
    let mut socks_candidate = None;
    for part in trimmed.split(';') {
        if let Some((proto, addr)) = part.split_once('=') {
            let p = proto.trim().to_ascii_lowercase();
            let a = addr.trim();
            if p == "https" {
                https_candidate = normalize_proxy_url(a);
            } else if p == "http" {
                http_candidate = normalize_proxy_url(a);
            } else if p == "socks" {
                let candidate = if a.contains("://") {
                    a.to_string()
                } else {
                    format!("socks5://{a}")
                };
                socks_candidate = normalize_proxy_url(&candidate);
            }
        }
    }
    https_candidate.or(http_candidate).or(socks_candidate)
}

#[cfg(target_os = "windows")]
pub fn detect_system_proxy() -> Option<String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    if let Ok(hkcu) = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
    {
        let enabled: u32 = hkcu.get_value("ProxyEnable").unwrap_or(0);
        if enabled != 0 {
            if let Ok(server) = hkcu.get_value::<String, _>("ProxyServer") {
                if let Some(parsed) = parse_windows_proxy_server(&server) {
                    return Some(parsed);
                }
            }
        }
    }
    detect_env_proxy()
}

#[cfg(target_os = "macos")]
pub fn detect_system_proxy() -> Option<String> {
    use std::process::Command;

    if let Ok(output) = Command::new("scutil").arg("--proxy").output() {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout);
            if let Some(parsed) = parse_macos_scutil_proxy(&text) {
                return Some(parsed);
            }
        }
    }
    detect_env_proxy()
}

#[cfg(target_os = "linux")]
pub fn detect_system_proxy() -> Option<String> {
    detect_env_proxy()
}

fn detect_env_proxy() -> Option<String> {
    for key in ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"] {
        if let Ok(val) = env::var(key) {
            if let Some(normalized) = normalize_proxy_url(&val) {
                return Some(normalized);
            }
        }
    }
    None
}

fn format_proxy_host_port(scheme: &str, host: &str, port: &str) -> String {
    let trimmed_host = host.trim();
    let trimmed_port = port.trim();
    if trimmed_host.contains(':') && !trimmed_host.starts_with('[') && !trimmed_host.ends_with(']') {
        format!("{scheme}://[{trimmed_host}]:{trimmed_port}")
    } else {
        format!("{scheme}://{trimmed_host}:{trimmed_port}")
    }
}

#[allow(dead_code)]
pub fn parse_macos_scutil_proxy(output: &str) -> Option<String> {
    let mut https_enable = false;
    let mut https_host = String::new();
    let mut https_port = String::new();
    let mut http_enable = false;
    let mut http_host = String::new();
    let mut http_port = String::new();
    let mut socks_enable = false;
    let mut socks_host = String::new();
    let mut socks_port = String::new();

    for line in output.lines() {
        let trimmed = line.trim();
        let Some((key, val)) = trimmed.split_once(':') else { continue };
        let k = key.trim();
        let v = val.trim();
        match k {
            "HTTPSEnable" => https_enable = v == "1",
            "HTTPSProxy" => https_host = v.to_string(),
            "HTTPSPort" => https_port = v.to_string(),
            "HTTPEnable" => http_enable = v == "1",
            "HTTPProxy" => http_host = v.to_string(),
            "HTTPPort" => http_port = v.to_string(),
            "SOCKSEnable" => socks_enable = v == "1",
            "SOCKSProxy" => socks_host = v.to_string(),
            "SOCKSPort" => socks_port = v.to_string(),
            _ => {}
        }
    }
    if https_enable && !https_host.is_empty() && !https_port.is_empty() {
        return normalize_proxy_url(&format_proxy_host_port("http", &https_host, &https_port));
    }
    if http_enable && !http_host.is_empty() && !http_port.is_empty() {
        return normalize_proxy_url(&format_proxy_host_port("http", &http_host, &http_port));
    }
    if socks_enable && !socks_host.is_empty() && !socks_port.is_empty() {
        return normalize_proxy_url(&format_proxy_host_port("socks5", &socks_host, &socks_port));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_windows_proxy_formats_and_rejects_unsupported_protocols() {
        assert_eq!(
            parse_windows_proxy_server("127.0.0.1:7890"),
            Some("http://127.0.0.1:7890".to_string())
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7891"),
            Some("http://127.0.0.1:7891".to_string())
        );
        assert_eq!(
            parse_windows_proxy_server("socks=127.0.0.1:1080"),
            Some("socks5://127.0.0.1:1080".to_string())
        );
        assert_eq!(normalize_proxy_url("socks4://127.0.0.1:1080"), None);
        assert_eq!(normalize_proxy_url("socks4a://127.0.0.1:1080"), None);
        assert_eq!(normalize_proxy_url("socks5h://127.0.0.1:1080"), None);
        assert_eq!(normalize_proxy_url("http://127.0.0.1:7890?token=secret"), None);
    }

    #[test]
    fn parses_macos_scutil_output() {
        let sample = "<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7890\n  HTTPProxy : 127.0.0.1\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n}\n";
        assert_eq!(
            parse_macos_scutil_proxy(sample),
            Some("http://127.0.0.1:7890".to_string())
        );
    }

    #[test]
    fn parses_macos_scutil_socks_proxy_and_respects_precedence() {
        let socks_only = "<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n  SOCKSEnable : 1\n  SOCKSProxy : 127.0.0.1\n  SOCKSPort : 1080\n}\n";
        assert_eq!(
            parse_macos_scutil_proxy(socks_only),
            Some("socks5://127.0.0.1:1080".to_string())
        );

        let socks_ipv6 = "<dictionary> {\n  SOCKSEnable : 1\n  SOCKSProxy : ::1\n  SOCKSPort : 10808\n}\n";
        assert_eq!(
            parse_macos_scutil_proxy(socks_ipv6),
            Some("socks5://[::1]:10808".to_string())
        );

        let http_and_socks = "<dictionary> {\n  HTTPEnable : 1\n  HTTPProxy : 127.0.0.1\n  HTTPPort : 7890\n  SOCKSEnable : 1\n  SOCKSProxy : 127.0.0.1\n  SOCKSPort : 1080\n}\n";
        assert_eq!(
            parse_macos_scutil_proxy(http_and_socks),
            Some("http://127.0.0.1:7890".to_string())
        );

        let socks_disabled = "<dictionary> {\n  SOCKSEnable : 0\n  SOCKSProxy : 127.0.0.1\n  SOCKSPort : 1080\n}\n";
        assert_eq!(parse_macos_scutil_proxy(socks_disabled), None);

        let socks_missing_port = "<dictionary> {\n  SOCKSEnable : 1\n  SOCKSProxy : 127.0.0.1\n}\n";
        assert_eq!(parse_macos_scutil_proxy(socks_missing_port), None);
    }
}
