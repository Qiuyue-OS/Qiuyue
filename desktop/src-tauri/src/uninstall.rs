//! Non-UI operation requested by the NSIS uninstaller before it removes the
//! installed binary. Never launch the WebView, create a profile or read config.
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use crate::paths::PROFILE_LOCK;

// NSIS maps these exit codes to the paths displayed in the retry dialog.
#[derive(Debug, PartialEq)]
enum Failure {
    Context = 2,
    Profile = 10,
    Cache = 11,
}

#[cfg(windows)]
pub fn handle_request() {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new("--uninstall-delete-app-data")) {
        return;
    }
    // Require both exact paths from the confirmation. No fallback to HOME,
    // CWD, environment overrides, the install location or registry paths.
    let result = match (
        dirs::data_dir(),
        dirs::data_local_dir(),
        std::env::current_exe(),
        std::env::current_dir(),
    ) {
        (Some(roaming), Some(local), Ok(exe), Ok(cwd)) => exe
            .parent()
            .ok_or(Failure::Context)
            .and_then(|install| cleanup(&roaming, &local, install, &cwd, args.map(PathBuf::from))),
        _ => Err(Failure::Context),
    };
    // NSIS checks this receipt as well as our exit code. No old executable
    // or early single-instance return can be mistaken for successful cleanup.
    let result = result.and_then(|_| {
        File::create_new(".qiuyue-delete-complete")
            .map(|_| ())
            .map_err(|_| Failure::Context)
    });
    std::process::exit(result.map_or_else(|failure| failure as i32, |_| 0));
}

fn ensure(safe: bool) -> io::Result<()> {
    safe.then_some(())
        .ok_or_else(|| ErrorKind::InvalidInput.into())
}

fn plain_metadata(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                ensure(meta.file_attributes() & 0x400 == 0)?; // FILE_ATTRIBUTE_REPARSE_POINT
            }
            ensure(!meta.is_symlink())?;
            Ok(Some(meta))
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn checked_directory(dir: &Path) -> io::Result<bool> {
    ensure(dir.is_absolute() && dir.parent().and_then(Path::parent).is_some())?;
    ensure(!dir.components().any(|part| part == Component::ParentDir))?;
    for parent in dir
        .ancestors()
        .skip(1)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        ensure(plain_metadata(parent)?.is_some_and(|meta| meta.is_dir()))?;
    }
    match plain_metadata(dir)? {
        Some(meta) => ensure(meta.is_dir()).map(|_| true),
        None => Ok(false),
    }
}

// WebView2 may release its last handle shortly after the shell exits. Keep
// retries synchronous and bounded. Never queue a deletion across a reinstall.
fn retry<T>(mut op: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    for _ in 0..10 {
        match op() {
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::PermissionDenied
                        | ErrorKind::WouldBlock
                        | ErrorKind::DirectoryNotEmpty
                ) || matches!(e.raw_os_error(), Some(32 | 33)) =>
            {
                std::thread::sleep(Duration::from_millis(200))
            }
            result => return result,
        }
    }
    op()
}

fn lock_profile(dir: &Path) -> io::Result<Option<File>> {
    if !checked_directory(dir)? || fs::read_dir(dir)?.next().is_none() {
        return Ok(None);
    }
    // Every desktop launch creates this file and holds an exclusive lock.
    let marker = dir.join(PROFILE_LOCK);
    ensure(plain_metadata(&marker)?.is_some_and(|m| m.is_file()))?;
    let lock = retry(|| OpenOptions::new().read(true).write(true).open(&marker))?;
    retry(|| lock.try_lock().map_err(io::Error::from))?;
    Ok(Some(lock))
}

fn cleanup(
    roaming: &Path,
    local: &Path,
    install: &Path,
    cwd: &Path,
    confirmed: impl Iterator<Item = PathBuf>,
) -> Result<(), Failure> {
    let profile = roaming.join("QiuyueOS");
    let cache = local.join("io.qiuyue.os");
    // The private NSIS working directory distinguishes an uninstall from an
    // ordinary launch. It never supplies a deletion target.
    if !confirmed.eq([profile.clone(), cache.clone()])
        || !cwd.join(".qiuyue-delete-confirmed").is_file()
        || !install.join("uninstall.exe").is_file()
        || !install.join("runtime/runtime-manifest.json").is_file()
        || crate::paths::has_portable_marker(install)
        || install.starts_with(&profile)
        || install.starts_with(&cache)
        || cwd.starts_with(&profile)
        || cwd.starts_with(&cache)
    {
        return Err(Failure::Context);
    }
    let lock = lock_profile(&profile).map_err(|_| Failure::Profile)?;
    clear_cache(&cache).map_err(|_| Failure::Cache)?;
    clear_profile(&profile, lock).map_err(|_| Failure::Profile)?;
    // An access error is not evidence that a directory is absent.
    if plain_metadata(&profile)
        .map_err(|_| Failure::Profile)?
        .is_some()
    {
        return Err(Failure::Profile);
    }
    if plain_metadata(&cache)
        .map_err(|_| Failure::Cache)?
        .is_some()
    {
        return Err(Failure::Cache);
    }
    Ok(())
}

fn clear_cache(cache: &Path) -> io::Result<()> {
    // Older Tauri builds used the bundle-specific local WebView2 directory.
    // Current builds keep .webview inside the profile. Absence is normal.
    if checked_directory(cache)? {
        for entry in fs::read_dir(cache)? {
            let entry = entry?;
            ensure(entry.file_name() == "EBWebView" && entry.file_type()?.is_dir())?;
            ensure(plain_metadata(&entry.path())?.is_some())?;
        }
        let webview = cache.join("EBWebView");
        if plain_metadata(&webview)?.is_some() {
            retry(|| fs::remove_dir_all(&webview))?;
        }
        retry(|| fs::remove_dir(cache))?;
    }
    Ok(())
}

fn clear_profile(profile: &Path, lock: Option<File>) -> io::Result<()> {
    if !checked_directory(profile)? {
        return Ok(());
    }
    // Keep the marker and lock until all contents have been removed, so an
    // interrupted removal can be retried. remove_dir_all does not traverse
    // directory symlinks or junctions.
    if let Some(lock) = lock {
        for entry in fs::read_dir(profile)? {
            let entry = entry?;
            if entry.file_name() == PROFILE_LOCK {
                continue;
            }
            let path = entry.path();
            if entry.file_type()?.is_dir() {
                retry(|| fs::remove_dir_all(&path))?;
            } else {
                retry(|| fs::remove_file(&path))?;
            }
        }
        fs::remove_file(profile.join(PROFILE_LOCK))?;
        drop(lock);
    }
    retry(|| fs::remove_dir(profile))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        root: PathBuf,
        install: PathBuf,
        profile: PathBuf,
        cache: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let root = dunce::canonicalize(std::env::temp_dir())
                .unwrap()
                .join(format!("秋月 OS uninstall {}", rand::random::<u64>()));
            fs::create_dir(&root).unwrap();
            let install = root.join("Local/Qiuyue OS");
            let profile = root.join("Roaming/QiuyueOS");
            let cache = root.join("Local/io.qiuyue.os");
            fs::create_dir_all(install.join("runtime")).unwrap();
            fs::write(install.join("runtime/runtime-manifest.json"), "{}").unwrap();
            fs::write(root.join(".qiuyue-delete-confirmed"), "").unwrap();
            fs::write(install.join("uninstall.exe"), "fixture").unwrap();
            fs::create_dir_all(profile.join("data")).unwrap();
            fs::write(profile.join(PROFILE_LOCK), "").unwrap();
            fs::write(profile.join("data/life.sqlite"), "original").unwrap();
            fs::write(profile.join("config.json"), r#"{"dataDir":"../../other"}"#).unwrap();
            fs::create_dir_all(profile.join(".webview")).unwrap();
            fs::write(profile.join(".webview/session"), "old session").unwrap();
            for sibling in [
                "other",
                "Local/Qiuyue OS/userdata",
                "Other User/Roaming/QiuyueOS",
            ] {
                fs::create_dir_all(root.join(sibling)).unwrap();
                fs::write(root.join(sibling).join("keep"), "safe").unwrap();
            }
            Self {
                root,
                install,
                profile,
                cache,
            }
        }

        fn remove(&self) -> Result<(), Failure> {
            cleanup(
                &self.root.join("Roaming"),
                &self.root.join("Local"),
                &self.install,
                &self.root,
                [self.profile.clone(), self.cache.clone()].into_iter(),
            )
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.root).unwrap();
        }
    }

    #[test]
    fn reinstall_recreates_an_empty_profile_with_or_without_legacy_cache() {
        for legacy in [false, true] {
            let f = Fixture::new();
            if legacy {
                fs::create_dir_all(f.cache.join("EBWebView")).unwrap();
                fs::write(f.cache.join("EBWebView/session"), "old").unwrap();
            }
            f.remove().unwrap();
            assert!(!f.profile.exists() && !f.cache.exists());
            f.remove().unwrap();
            fs::create_dir_all(&f.profile).unwrap();
            assert!(fs::read_dir(&f.profile).unwrap().next().is_none());
            for sibling in [
                "other",
                "Local/Qiuyue OS/userdata",
                "Other User/Roaming/QiuyueOS",
            ] {
                assert!(f.root.join(sibling).join("keep").is_file());
            }
        }
    }

    #[test]
    fn legacy_cache_only_does_not_require_or_create_a_profile() {
        let f = Fixture::new();
        fs::remove_dir_all(&f.profile).unwrap();
        fs::create_dir_all(f.cache.join("EBWebView")).unwrap();
        f.remove().unwrap();
        assert!(!f.profile.exists() && !f.cache.exists());
    }

    #[test]
    fn ordinary_launch_or_incomplete_install_has_no_authority() {
        let f = Fixture::new();
        fs::remove_file(f.root.join(".qiuyue-delete-confirmed")).unwrap();
        assert_eq!(f.remove(), Err(Failure::Context));
        fs::write(f.root.join(".qiuyue-delete-confirmed"), "").unwrap();
        fs::remove_file(f.install.join("runtime/runtime-manifest.json")).unwrap();
        assert_eq!(f.remove(), Err(Failure::Context));
        assert!(f.profile.join("data/life.sqlite").is_file());
    }

    #[test]
    fn locked_profile_fails_before_deletion_and_allows_retry_after_quit() {
        let f = Fixture::new();
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .open(f.profile.join(PROFILE_LOCK))
            .unwrap();
        lock.try_lock().unwrap();
        assert_eq!(f.remove(), Err(Failure::Profile));
        assert!(f.install.join("uninstall.exe").exists());
        assert!(f.profile.join("data/life.sqlite").exists());
        drop(lock);
        f.remove().unwrap();
    }

    #[test]
    fn unrecognized_folder_portable_and_wrong_confirmations_fail_closed() {
        let f = Fixture::new();
        for wrong in [
            PathBuf::new(),
            f.root.clone(),
            f.root.join("other"),
            f.profile.join(".."),
        ] {
            assert!(cleanup(
                &f.root.join("Roaming"),
                &f.root.join("Local"),
                &f.install,
                &f.root,
                [wrong, f.cache.clone()].into_iter()
            )
            .is_err());
        }
        fs::write(f.install.join("portable.flag"), "").unwrap();
        assert!(f.remove().is_err());
        fs::remove_file(f.install.join("portable.flag")).unwrap();
        fs::create_dir(&f.cache).unwrap();
        fs::write(f.cache.join("foreign"), "keep").unwrap();
        assert_eq!(f.remove(), Err(Failure::Cache));
        assert!(f.cache.join("foreign").is_file());
        fs::remove_file(f.cache.join("foreign")).unwrap();
        fs::remove_file(f.profile.join(PROFILE_LOCK)).unwrap();
        assert!(f.remove().is_err());
        assert!(f.profile.join("config.json").exists());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_redirected_ancestors_and_never_follows_nested_links() {
        use std::os::unix::fs::symlink;
        let f = Fixture::new();
        let other = f.root.join("other");
        let roaming = f.root.join("Roaming");
        let moved = f.root.join("moved");
        fs::rename(&roaming, &moved).unwrap();
        symlink(&moved, &roaming).unwrap();
        assert!(f.remove().is_err());
        fs::remove_file(&roaming).unwrap();
        fs::rename(&moved, &roaming).unwrap();
        symlink(&other, &f.cache).unwrap();
        assert!(f.remove().is_err());
        fs::remove_file(&f.cache).unwrap();
        symlink(&other, f.profile.join("data/link")).unwrap();
        f.remove().unwrap();
        assert!(other.join("keep").is_file());
    }

    #[cfg(windows)]
    #[test]
    fn windows_sharing_violation_preserves_retry_entry() {
        use std::os::windows::fs::OpenOptionsExt;
        let f = Fixture::new();
        let db = OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(f.profile.join("data/life.sqlite"))
            .unwrap();
        assert_eq!(f.remove(), Err(Failure::Profile));
        assert!(f.profile.join(PROFILE_LOCK).is_file());
        drop(db);
        f.remove().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn permission_failure_leaves_the_marker_for_retry() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        let data = f.profile.join("data");
        fs::set_permissions(&data, fs::Permissions::from_mode(0o500)).unwrap();
        let result = f.remove();
        fs::set_permissions(&data, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(result.is_err());
        assert!(f.profile.join(PROFILE_LOCK).is_file());
        f.remove().unwrap();
    }
}
