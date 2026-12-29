use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use sha2::{Digest, Sha256};

pub const PROFILE_LOCK: &str = ".qiuyue-desktop.lock";

#[derive(Debug, Clone)]
pub struct LaunchLayout {
    pub portable: bool,
    pub data_dir: PathBuf,
    pub config_path: PathBuf,
    pub exe_dir: PathBuf,
    pub resource_dir: Option<PathBuf>,
}

pub struct RuntimeFiles {
    pub node_bin: PathBuf,
    pub cli_entry: PathBuf,
    pub bundled_apps_dir: Option<PathBuf>,
}

#[derive(Debug, Default)]
struct CliOverrides {
    portable: bool,
    data_dir: Option<PathBuf>,
}

fn parse_cli_overrides<I, S>(args: I) -> CliOverrides
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut out = CliOverrides::default();
    let mut iter = args.into_iter();
    while let Some(raw) = iter.next() {
        let arg = raw.as_ref();
        if arg == "--portable" {
            out.portable = true;
        } else if arg == "--data-dir" {
            if let Some(next) = iter.next() {
                let trimmed = next.as_ref().trim();
                if !trimmed.is_empty() {
                    out.data_dir = Some(PathBuf::from(trimmed));
                }
            }
        } else if let Some(rest) = arg.strip_prefix("--data-dir=") {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                out.data_dir = Some(PathBuf::from(trimmed));
            }
        }
    }
    out
}

/// On macOS, a `.app` bundle's executable lives at `<parent>/Qiuyue OS.app/Contents/MacOS/<bin>`.
/// Return `<parent>` when running inside a `.app` bundle so sibling `portable.flag` / `userdata/` work.
fn bundle_root_dir(exe_dir: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        if exe_dir.file_name().and_then(|s| s.to_str()) == Some("MacOS") {
            if let Some(contents) = exe_dir.parent() {
                if contents.file_name().and_then(|s| s.to_str()) == Some("Contents") {
                    if let Some(app_bundle) = contents.parent() {
                        if let Some(parent) = app_bundle.parent() {
                            return parent.to_path_buf();
                        }
                    }
                }
            }
        }
    }
    exe_dir.to_path_buf()
}

pub fn has_portable_marker(dir: &Path) -> bool {
    dir.join("portable.flag").is_file() || dir.join(".portable").is_file()
}

pub fn default_os_data_dir() -> PathBuf {
    #[cfg(target_os = "linux")]
    let app_folder = "qiuyue-os";
    #[cfg(not(target_os = "linux"))]
    let app_folder = "QiuyueOS";

    dirs::data_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."))
        .join(app_folder)
}

/// Keep the original login item for standard installs. An isolated profile needs
/// both its own OS registration and the same absolute directory after login,
/// when neither the launch directory nor QIUYUE_DATA_DIR can be assumed.
pub fn autostart_entry(
    name: &str,
    data_dir: &Path,
    portable: bool,
    isolated: bool,
) -> Result<(String, Vec<String>), String> {
    if !isolated {
        return Ok((name.to_owned(), Vec::new()));
    }
    let path = data_dir.to_str().ok_or("Invalid UTF-8 in the data directory path.")?;
    let id: String = Sha256::digest(path.as_bytes())[..8].iter().map(|b| format!("{b:02x}")).collect();
    let mut args = vec![format!("--data-dir={path}")];
    if portable {
        args.push("--portable".to_owned());
    }
    Ok((format!("{name}-{id}"), args))
}

/// Canonicalize a path while avoiding Windows verbatim `\\?\` prefixes whenever a
/// standard Win32 path is equivalent. Extended-length `\\?\` paths break Node.js
/// entrypoint comparisons, Windows Explorer `open_path`, and legacy child tools.
fn canonicalize_clean(path: &Path) -> PathBuf {
    dunce::canonicalize(path).unwrap_or_else(|_| dunce::simplified(path).to_path_buf())
}

/// Resolve relative paths against the original launch working directory so subsequent `cwd`
/// changes for child processes never duplicate relative path prefixes.
fn absolutize_from_cwd(path: PathBuf) -> Result<PathBuf, String> {
    if path.is_absolute() {
        return Ok(path);
    }
    let cwd = env::current_dir().map_err(|e| format!("Failed to read current working directory: {e}"))?;
    Ok(cwd.join(path))
}

/// Check early (before building plugins) whether this launch targets an explicit custom or portable profile.
pub fn is_isolated_launch() -> bool {
    let overrides = parse_cli_overrides(env::args().skip(1));
    if overrides.portable || overrides.data_dir.is_some() {
        return true;
    }
    if env::var("QIUYUE_PORTABLE").ok().as_deref() == Some("1") {
        return true;
    }
    if env::var("QIUYUE_DATA_DIR")
        .ok()
        .is_some_and(|v| !v.trim().is_empty())
    {
        return true;
    }
    if let Ok(exe_path) = env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let root = bundle_root_dir(exe_dir);
            if has_portable_marker(exe_dir) || has_portable_marker(&root) {
                return true;
            }
        }
    }
    false
}

fn find_node_binary(runtime_dir: &Path) -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    let candidates = [
        runtime_dir.join("node").join("node.exe"),
        runtime_dir.join("node").join("bin").join("node.exe"),
    ];
    #[cfg(not(target_os = "windows"))]
    let candidates = [
        runtime_dir.join("node").join("bin").join("node"),
        runtime_dir.join("node").join("node"),
    ];

    candidates.into_iter().find(|candidate| candidate.is_file())
}

fn find_runtime_dir(exe_dir: &Path, resource_dir: Option<&Path>) -> Option<PathBuf> {
    if let Ok(explicit) = env::var("QIUYUE_RUNTIME_DIR") {
        let p = PathBuf::from(explicit.trim());
        if p.join("dist").join("cli.js").is_file() {
            return Some(p);
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(res) = resource_dir {
        candidates.push(res.join("runtime"));
        candidates.push(res.join("resources").join("runtime"));
    }
    candidates.push(exe_dir.join("runtime"));
    let bundle_parent = bundle_root_dir(exe_dir);
    if bundle_parent != exe_dir {
        candidates.push(bundle_parent.join("runtime"));
    }

    // Development checkout fallback (`desktop/src-tauri/target/...` -> repo root).
    let mut cursor = Some(exe_dir);
    for _ in 0..6 {
        if let Some(dir) = cursor {
            candidates.push(dir.to_path_buf());
            cursor = dir.parent();
        }
    }
    if let Ok(cwd) = env::current_dir() {
        candidates.push(cwd.clone());
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.to_path_buf());
            if let Some(grand) = parent.parent() {
                candidates.push(grand.to_path_buf());
            }
        }
    }

    candidates.into_iter().find(|candidate| candidate.join("dist").join("cli.js").is_file())
}

pub fn resolve_launch_layout(resource_dir: Option<&Path>) -> Result<LaunchLayout, String> {
    let exe_path = env::current_exe().map_err(|e| format!("Failed to determine executable path: {e}"))?;
    let exe_dir = exe_path
        .parent()
        .ok_or_else(|| "Executable has no parent directory.".to_string())?;
    let portable_root = bundle_root_dir(exe_dir);
    let overrides = parse_cli_overrides(env::args().skip(1));

    let portable = overrides.portable
        || env::var("QIUYUE_PORTABLE").ok().as_deref() == Some("1")
        || has_portable_marker(exe_dir)
        || has_portable_marker(&portable_root);

    let env_data_dir = env::var("QIUYUE_DATA_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);

    let raw_data_dir = if let Some(explicit) = overrides.data_dir {
        explicit
    } else if let Some(from_env) = env_data_dir {
        from_env
    } else if portable {
        portable_root.join("userdata")
    } else {
        default_os_data_dir()
    };

    let abs_data_dir = absolutize_from_cwd(raw_data_dir)?;
    fs::create_dir_all(&abs_data_dir)
        .map_err(|e| format!("Failed to create data directory {}: {e}", abs_data_dir.display()))?;
    let data_dir = canonicalize_clean(&abs_data_dir);

    Ok(LaunchLayout {
        portable,
        config_path: data_dir.join("config.json"),
        data_dir,
        exe_dir: exe_dir.to_owned(),
        resource_dir: resource_dir.map(Path::to_owned),
    })
}

// Resolve on each boot attempt so an incomplete installation can be repaired
// and retried from the splash without releasing the profile lock.
pub fn runtime_files(layout: &LaunchLayout) -> Option<RuntimeFiles> {
    let runtime_dir = find_runtime_dir(&layout.exe_dir, layout.resource_dir.as_deref())?;
    let runtime_dir = canonicalize_clean(&runtime_dir);

    let cli_entry = runtime_dir.join("dist").join("cli.js");
    let node_bin = find_node_binary(&runtime_dir)
        .or_else(|| {
            env::var("QIUYUE_NODE_BIN")
                .ok()
                .map(|s| dunce::simplified(Path::new(s.trim())).to_path_buf())
                .filter(|p| p.is_file())
        })
        .unwrap_or_else(|| {
            #[cfg(target_os = "windows")]
            {
                PathBuf::from("node.exe")
            }
            #[cfg(not(target_os = "windows"))]
            {
                PathBuf::from("node")
            }
        });

    let bundled_apps_dir = {
        let candidate = runtime_dir.join("bundled-apps");
        if candidate.is_dir() {
            Some(candidate)
        } else {
            None
        }
    };

    Some(RuntimeFiles {
        node_bin,
        cli_entry,
        bundled_apps_dir,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_items_preserve_each_profile_and_portable_mode() {
        let dir = env::temp_dir().join("Life A 秋月");
        let (default, args) = autostart_entry("Qiuyue", &dir, false, false).unwrap();
        assert_eq!(default, "Qiuyue");
        assert!(args.is_empty());

        let (a, args) = autostart_entry("Qiuyue", &dir, false, true).unwrap();
        let parsed = parse_cli_overrides(args);
        assert_eq!(parsed.data_dir.as_ref(), Some(&dir));
        assert!(!parsed.portable);
        let (b, args) = autostart_entry("Qiuyue", &dir.join("other"), true, true).unwrap();
        let portable = parse_cli_overrides(args);
        assert_eq!(portable.data_dir, Some(dir.join("other")));
        assert!(portable.portable);
        assert_ne!(a, default);
        assert_ne!(a, b);
        assert_eq!(a, autostart_entry("Qiuyue", &dir, false, true).unwrap().0);
    }

    #[test]
    fn parses_cli_flags_for_portable_and_data_dir() {
        let parsed = parse_cli_overrides(["--portable", "--data-dir", "/tmp/life-a"]);
        assert!(parsed.portable);
        assert_eq!(parsed.data_dir, Some(PathBuf::from("/tmp/life-a")));

        let parsed_eq = parse_cli_overrides(["--data-dir=/tmp/life-b"]);
        assert!(!parsed_eq.portable);
        assert_eq!(parsed_eq.data_dir, Some(PathBuf::from("/tmp/life-b")));
    }

    #[test]
    fn absolutizes_relative_data_dir_against_cwd() {
        let abs = absolutize_from_cwd(PathBuf::from("relative-profile")).unwrap();
        assert!(abs.is_absolute());
        assert!(abs.ends_with("relative-profile"));
    }

    #[test]
    fn detects_portable_marker_file() {
        let dir = env::temp_dir().join(format!("qiuyue-paths-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        assert!(!has_portable_marker(&dir));
        fs::write(dir.join("portable.flag"), "1").unwrap();
        assert!(has_portable_marker(&dir));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn canonicalize_clean_returns_absolute_non_verbatim_path() {
        let dir = env::temp_dir().join(format!("qiuyue-canon-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let cleaned = canonicalize_clean(&dir);
        assert!(cleaned.is_absolute());
        assert!(cleaned.is_dir());
        #[cfg(target_os = "windows")]
        {
            let text = cleaned.to_string_lossy();
            assert!(
                !text.starts_with(r"\\?\"),
                "Expected simplified Win32 path without verbatim prefix, got: {text}"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
