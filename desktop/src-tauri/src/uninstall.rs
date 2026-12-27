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

// A None handle records absence. A later arrival never inherits consent.
// Keep handles open through all waits to prevent identifier reuse.
struct Target {
    path: PathBuf,
    file: Option<File>,
    directory: bool,
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE};
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, GetFileInformationByHandle, SetFileInformationByHandle,
        BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_INFO,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY,
        FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    pub(super) fn open(path: &Path, directory: bool) -> io::Result<File> {
        // DELETE on this handle, no FILE_SHARE_DELETE for other callers. Do
        // not drop the guard to rename/delete a possibly different object.
        let access = if directory {
            FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES
        } else {
            GENERIC_READ | GENERIC_WRITE
        };
        OpenOptions::new()
            .access_mode(access | DELETE)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
    }

    fn info(file: &File) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
        let mut data = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        // SAFETY: the borrowed file remains open and data is a writable result buffer.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), data.as_mut_ptr()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: GetFileInformationByHandle initialized the result on success.
        let data = unsafe { data.assume_init() };
        ensure(data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0)?;
        Ok(data)
    }

    pub(super) fn verify(file: &File, path: &Path, directory: bool) -> io::Result<()> {
        let current = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let a = info(file)?;
        let b = info(&current)?;
        ensure(
            (directory || a.nNumberOfLinks == 1)
                && (a.nFileIndexHigh != 0 || a.nFileIndexLow != 0)
                && a.dwVolumeSerialNumber == b.dwVolumeSerialNumber
                && a.nFileIndexHigh == b.nFileIndexHigh
                && a.nFileIndexLow == b.nFileIndexLow,
        )
    }

    pub(super) fn remove(file: &File, _: &Path, _: bool) -> io::Result<()> {
        let mut disposition = FILE_DISPOSITION_INFO {
            DeleteFile: true.into(),
        };
        // SAFETY: the disposition type and length match FileDispositionInfo.
        let ok = unsafe {
            SetFileInformationByHandle(
                file.as_raw_handle(),
                FileDispositionInfo,
                std::ptr::from_mut(&mut disposition).cast(),
                std::mem::size_of_val(&disposition) as u32,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(unix)]
mod platform {
    use super::*;
    use std::os::unix::fs::MetadataExt;

    pub(super) fn open(path: &Path, directory: bool) -> io::Result<File> {
        OpenOptions::new().read(true).write(!directory).open(path)
    }

    pub(super) fn verify(file: &File, path: &Path, directory: bool) -> io::Result<()> {
        let a = file.metadata()?;
        let b = fs::symlink_metadata(path)?;
        ensure((directory || a.nlink() == 1) && (a.dev(), a.ino()) == (b.dev(), b.ino()))
    }

    pub(super) fn remove(_: &File, path: &Path, directory: bool) -> io::Result<()> {
        if directory {
            fs::remove_dir(path)
        } else {
            fs::remove_file(path)
        }
    }
}

impl Target {
    fn capture(path: PathBuf, directory: bool) -> io::Result<Self> {
        let exists = if directory {
            checked_directory(&path)?
        } else {
            match plain_metadata(&path)? {
                Some(meta) => {
                    ensure(meta.is_file())?;
                    true
                }
                None => false,
            }
        };
        let file = exists
            .then(|| platform::open(&path, directory))
            .transpose()?;
        let target = Self {
            path,
            file,
            directory,
        };
        target.verify()?;
        Ok(target)
    }

    fn verify(&self) -> io::Result<()> {
        if self.directory {
            ensure(checked_directory(&self.path)? == self.file.is_some())?;
        }
        match &self.file {
            Some(file) => platform::verify(file, &self.path, self.directory),
            None => ensure(plain_metadata(&self.path)?.is_none()),
        }
    }

    fn remove(&mut self) -> io::Result<()> {
        self.verify()?;
        if let Some(file) = &self.file {
            platform::remove(file, &self.path, self.directory)?;
            self.file = None; // commit a Windows delete-on-close before checking the path
        }
        self.verify()
    }
}

fn claim_request(cwd: &Path) -> io::Result<Target> {
    ensure(checked_directory(cwd)?)?;
    let request = Target::capture(cwd.join(".qiuyue-delete-confirmed"), false)?;
    let file = request.file.as_ref().ok_or(ErrorKind::NotFound)?;
    file.try_lock()?;
    let metadata = file.metadata()?;
    ensure(metadata.is_file() && metadata.len() == 0)?;
    ensure(plain_metadata(&cwd.join(".qiuyue-delete-complete"))?.is_none())?;
    Ok(request) // retain the exclusive lock while capturing the deletion targets
}

struct Cleanup {
    profile: Target,
    marker: Target,
    cache: Target,
    webview: Option<Target>,
}

impl Cleanup {
    fn capture(profile: PathBuf, cache: PathBuf) -> Result<Self, Failure> {
        let profile = Target::capture(profile, true).map_err(|_| Failure::Profile)?;
        let marker = Target::capture(profile.path.join(PROFILE_LOCK), false)
            .map_err(|_| Failure::Profile)?;
        let cache = Target::capture(cache, true).map_err(|_| Failure::Cache)?;
        let webview = cache
            .file
            .as_ref()
            .map(|_| Target::capture(cache.path.join("EBWebView"), true))
            .transpose()
            .map_err(|_| Failure::Cache)?;
        Ok(Self {
            profile,
            marker,
            cache,
            webview,
        })
    }

    fn verify_profile(&self) -> io::Result<()> {
        self.profile.verify()?;
        self.marker.verify()
    }

    fn verify_cache(&self) -> io::Result<()> {
        self.cache.verify()?;
        if let Some(webview) = &self.webview {
            webview.verify()?;
        }
        Ok(())
    }

    fn lock_profile(&self) -> Result<(), Failure> {
        if let Some(lock) = &self.marker.file {
            retry(|| {
                self.verify_profile()?;
                lock.try_lock().map_err(io::Error::from)
            })
            .map_err(|_| Failure::Profile)?;
        } else if self.profile.file.is_some() {
            // An initially empty directory can only be removed non-recursively.
            ensure(
                fs::read_dir(&self.profile.path)
                    .map_err(|_| Failure::Profile)?
                    .next()
                    .is_none(),
            )
            .map_err(|_| Failure::Profile)?;
        }
        self.verify_profile().map_err(|_| Failure::Profile)
    }

    fn run(mut self) -> Result<(), Failure> {
        self.lock_profile()?;
        if self.clear_cache().is_err() {
            self.verify_profile().map_err(|_| Failure::Profile)?;
            return Err(Failure::Cache);
        }
        self.clear_profile().map_err(|_| Failure::Profile)?;
        self.verify_profile().map_err(|_| Failure::Profile)?;
        self.verify_cache().map_err(|_| Failure::Cache)
    }

    fn clear_cache(&mut self) -> io::Result<()> {
        let verify_profile = || {
            self.profile.verify()?;
            self.marker.verify()
        };
        self.verify_cache()?;
        if let Some(webview) = &mut self.webview {
            for entry in fs::read_dir(&self.cache.path)? {
                ensure(entry?.file_name() == "EBWebView")?;
            }
            if webview.file.is_some() {
                clear_children(&webview.path, None, || {
                    verify_profile()?;
                    self.cache.verify()?;
                    webview.verify()
                })?;
                retry(|| {
                    verify_profile()?;
                    self.cache.verify()?;
                    webview.remove()
                })?;
            }
        }
        retry(|| {
            verify_profile()?;
            self.cache.remove()
        })?;
        self.webview = None; // its parent no longer exists
        Ok(())
    }

    fn clear_profile(&mut self) -> io::Result<()> {
        self.verify_profile()?;
        self.verify_cache()?;
        let marked = self.marker.file.is_some();
        if marked {
            clear_children(&self.profile.path, Some(PROFILE_LOCK), || {
                self.verify_profile()
            })?;
            self.profile.verify()?;
            self.marker.remove()?;
        }
        self.finish_profile(marked)
    }

    fn finish_profile(&mut self, marked: bool) -> io::Result<()> {
        let result = retry(|| {
            self.verify_profile()?;
            self.profile.remove()
        });
        if result.is_err() && marked && self.profile.file.is_some() {
            // A late writer can make the final non-recursive removal fail.
            // Restore evidence only in the directory we still hold, never
            // overwrite a newly arrived lock, and require a fresh request.
            self.verify_profile()?;
            File::create_new(&self.marker.path)?;
        }
        result
    }
}

fn clear_children(
    dir: &Path,
    keep: Option<&str>,
    verify: impl Fn() -> io::Result<()>,
) -> io::Result<()> {
    verify()?;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if keep.is_some_and(|name| entry.file_name() == name) {
            continue;
        }
        let path = entry.path();
        let directory = entry.file_type()?.is_dir();
        retry(|| {
            verify()?;
            if directory {
                fs::remove_dir_all(&path)
            } else {
                fs::remove_file(&path)
            }
        })?;
    }
    Ok(())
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
    // Snapshot all four objects before the first wait. Consume this request
    // even when the snapshot fails, so a later replacement cannot use it.
    let mut request = claim_request(cwd).map_err(|_| Failure::Context)?;
    let targets = Cleanup::capture(profile, cache);
    request.remove().map_err(|_| Failure::Context)?;
    targets?.run()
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

        fn retry(&self) -> Result<(), Failure> {
            File::create_new(self.root.join(".qiuyue-delete-confirmed")).unwrap();
            self.remove()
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
            f.retry().unwrap();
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
        f.retry().unwrap();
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
        assert_eq!(f.retry(), Err(Failure::Profile));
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
        assert_eq!(f.retry(), Err(Failure::Cache));
        fs::remove_file(&f.cache).unwrap();
        symlink(&other, f.profile.join("data/link")).unwrap();
        f.retry().unwrap();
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
        f.retry().unwrap();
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
        f.retry().unwrap();
    }
    #[test]
    fn completed_request_cannot_remove_a_recreated_profile() {
        let f = Fixture::new();
        f.remove().unwrap();
        fs::write(f.root.join(".qiuyue-delete-complete"), "").unwrap();
        fs::create_dir(&f.profile).unwrap();
        fs::write(f.profile.join(PROFILE_LOCK), "").unwrap();
        fs::write(f.profile.join("new"), "later").unwrap();
        assert_eq!(f.remove(), Err(Failure::Context));
        assert!(f.profile.join("new").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn linked_request_does_not_authorize_deletion() {
        let f = Fixture::new();
        let request = f.root.join(".qiuyue-delete-confirmed");
        fs::remove_file(&request).unwrap();
        std::os::unix::fs::symlink(f.root.join("other/keep"), request).unwrap();
        assert_eq!(f.remove(), Err(Failure::Context));
        assert!(f.profile.join("config.json").is_file());
    }
    #[test]
    fn request_is_claimed_once_even_when_two_helpers_start_together() {
        let f = Fixture::new();
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let consume = || {
                barrier.wait();
                claim_request(&f.root)
                    .and_then(|mut request| request.remove())
                    .is_ok()
            };
            let other = scope.spawn(consume);
            assert_ne!(consume(), other.join().unwrap());
        });
        assert!(claim_request(&f.root).is_err());
        assert!(f.profile.join("config.json").is_file());
    }

    #[test]
    fn stale_receipt_or_malformed_request_fails_before_data_changes() {
        let f = Fixture::new();
        let receipt = f.root.join(".qiuyue-delete-complete");
        fs::write(&receipt, "").unwrap();
        assert_eq!(f.remove(), Err(Failure::Context));
        fs::remove_file(receipt).unwrap();
        fs::write(f.root.join(".qiuyue-delete-confirmed"), "not a request").unwrap();
        assert_eq!(f.remove(), Err(Failure::Context));
        assert!(f.profile.join("config.json").is_file());
    }

    #[test]
    fn request_hard_link_cannot_be_consumed() {
        let f = Fixture::new();
        fs::hard_link(
            f.root.join(".qiuyue-delete-confirmed"),
            f.root.join("alias"),
        )
        .unwrap();
        assert_eq!(f.remove(), Err(Failure::Context));
        assert!(f.profile.join("config.json").is_file());
    }

    #[test]
    fn initially_absent_targets_cannot_be_adopted_later() {
        let f = Fixture::new();
        fs::remove_dir_all(&f.profile).unwrap();
        let targets = Cleanup::capture(f.profile.clone(), f.cache.clone()).unwrap();
        fs::create_dir(&f.profile).unwrap();
        fs::write(f.profile.join(PROFILE_LOCK), "").unwrap();
        assert_eq!(targets.run(), Err(Failure::Profile));
        assert!(f.profile.join(PROFILE_LOCK).exists());

        let targets = Cleanup::capture(f.profile.clone(), f.cache.clone()).unwrap();
        fs::create_dir_all(f.cache.join("EBWebView")).unwrap();
        assert_eq!(targets.run(), Err(Failure::Cache));
        fs::remove_dir(f.cache.join("EBWebView")).unwrap();
        let targets = Cleanup::capture(f.profile.clone(), f.cache.clone()).unwrap();
        fs::create_dir(f.cache.join("EBWebView")).unwrap();
        assert_eq!(targets.run(), Err(Failure::Cache));
        assert!(f.cache.join("EBWebView").exists());
    }

    #[test]
    fn a_new_lock_cannot_be_removed_from_an_initially_empty_profile() {
        let f = Fixture::new();
        fs::remove_dir_all(&f.profile).unwrap();
        fs::create_dir(&f.profile).unwrap();
        let targets = Cleanup::capture(f.profile.clone(), f.cache.clone()).unwrap();
        File::create_new(f.profile.join(PROFILE_LOCK)).unwrap();
        assert_eq!(targets.run(), Err(Failure::Profile));
        assert!(f.profile.join(PROFILE_LOCK).is_file());
    }

    #[test]
    fn pins_the_profile_lock_and_both_cache_objects_during_cleanup() {
        for which in ["profile", "lock", "cache", "webview"] {
            let f = Fixture::new();
            let webview = f.cache.join("EBWebView");
            fs::create_dir_all(&webview).unwrap();
            fs::write(webview.join("original"), "").unwrap();
            let targets = Cleanup::capture(f.profile.clone(), f.cache.clone()).unwrap();
            targets.lock_profile().unwrap();
            let path = match which {
                "profile" => f.profile.clone(),
                "lock" => f.profile.join(PROFILE_LOCK),
                "cache" => f.cache.clone(),
                _ => webview.clone(),
            };
            let moved = f.root.join("saved");
            // No polling: this is the exact point after the lock was acquired.
            #[cfg(windows)]
            assert!(fs::rename(path, moved).is_err());
            #[cfg(unix)]
            {
                let mut targets = targets;
                fs::rename(&path, &moved).unwrap();
                if which == "profile" || which == "lock" {
                    fs::create_dir_all(&f.profile).unwrap();
                    let new_lock = File::create_new(f.profile.join(PROFILE_LOCK)).unwrap();
                    new_lock.try_lock().unwrap();
                    fs::write(f.profile.join("new"), "").unwrap();
                    assert!(targets.clear_profile().is_err());
                    assert!(f.profile.join("new").exists());
                    assert!(f.profile.join(PROFILE_LOCK).exists());
                } else {
                    fs::create_dir_all(&webview).unwrap();
                    fs::write(webview.join("new"), "").unwrap();
                    assert!(targets.clear_cache().is_err());
                    assert!(webview.join("new").exists());
                }
            }
        }
    }

    #[test]
    fn late_writer_allows_fresh_confirmation_only_for_the_original_root() {
        let f = Fixture::new();
        let mut request = claim_request(&f.root).unwrap();
        let mut targets = Cleanup::capture(f.profile.clone(), f.cache.clone()).unwrap();
        request.remove().unwrap();
        targets.lock_profile().unwrap();
        clear_children(&f.profile, Some(PROFILE_LOCK), || targets.verify_profile()).unwrap();
        targets.marker.remove().unwrap();
        fs::create_dir(f.profile.join(".webview")).unwrap();
        fs::write(f.profile.join(".webview/late"), "late").unwrap();
        assert!(targets.finish_profile(true).is_err());
        drop(targets);
        assert!(f.profile.join(PROFILE_LOCK).exists());
        assert!(f.profile.join(".webview/late").exists());
        assert_eq!(f.remove(), Err(Failure::Context));
        f.retry().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn final_failure_must_not_create_a_marker_in_a_replacement() {
        let f = Fixture::new();
        let mut targets = Cleanup::capture(f.profile.clone(), f.cache.clone()).unwrap();
        targets.lock_profile().unwrap();
        targets.marker.remove().unwrap();
        fs::rename(&f.profile, f.root.join("saved")).unwrap();
        fs::create_dir(&f.profile).unwrap();
        fs::write(f.profile.join("unrelated"), "").unwrap();
        assert!(targets.finish_profile(true).is_err());
        assert!(!f.profile.join(PROFILE_LOCK).exists());
        assert!(f.profile.join("unrelated").exists());
    }
}
