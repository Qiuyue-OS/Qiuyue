use serde::Serialize;
use std::path::Path;

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
    #[default]
    Starting,
    Waiting,
    Opening,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Reason {
    PortBusy,
    RuntimeMissing,
    Timeout,
    Exited,
    Launch,
    Interface,
}

#[derive(Clone, Serialize)]
pub struct Failure {
    pub kind: Reason,
    pub diagnostics: String,
}

impl Failure {
    // Only fixed fields leave the supervisor. Never include stderr, request
    // headers, file paths, the environment or the WebUI session in a report.
    pub fn new(stage: Stage, kind: Reason) -> Self {
        let diagnostics = format!(
            "Qiuyue OS {} ({}-{})\n{stage:?} / {kind:?}",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            std::env::consts::ARCH,
        );
        Self { kind, diagnostics }
    }

    pub fn exited(stderr: &str, code: Option<i32>) -> Self {
        let kind = if stderr.contains("EADDRINUSE") || stderr.contains("address already in use") {
            Reason::PortBusy
        } else if stderr.contains("MODULE_NOT_FOUND")
            || stderr.contains("bad option: --no-use-env-proxy")
            || code == Some(0xc0000135_u32 as i32)
        {
            Reason::RuntimeMissing
        } else {
            Reason::Exited
        };
        let mut failure = Self::new(Stage::Waiting, kind);
        if let Some(code) = code {
            failure.diagnostics.push_str(&format!("\nexit code {code}"));
            if code < 0 {
                failure
                    .diagnostics
                    .push_str(&format!(" / 0x{:08x}", code as u32));
            }
        }
        failure
    }

    // The daemon may not have started or created runtime.log yet. Keep just
    // the latest startup report in the profile's default log directory.
    pub fn record(&self, profile: &Path) -> std::io::Result<()> {
        let dir = profile.join("data");
        std::fs::create_dir_all(&dir)?;
        std::fs::write(dir.join("desktop-startup.log"), &self.diagnostics)
    }
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootState {
    pub stage: Stage,
    pub login_url: Option<String>,
    pub error: Option<Failure>,
}

impl BootState {
    // Only a confirmed failure permits replacing the WebUI child.
    pub fn claim_retry(&mut self) -> bool {
        if self.login_url.is_some() || self.error.is_none() {
            return false;
        }
        *self = Self::default();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exit_reasons_and_reports_do_not_repeat_child_output() {
        for (stderr, kind) in [
            ("listen EADDRINUSE", Reason::PortBusy),
            ("ERR_MODULE_NOT_FOUND", Reason::RuntimeMissing),
            ("uncaught exception", Reason::Exited),
        ] {
            let raw = format!("{stderr}\nAuthorization: Bearer private\n/Users/name/token=secret");
            let failure = Failure::exited(&raw, Some(42));
            assert_eq!(failure.kind, kind);
            assert!(failure.diagnostics.ends_with("exit code 42"));
            let json = serde_json::to_string(&failure).unwrap();
            for forbidden in ["private", "secret", "Users", "Bearer", stderr] {
                assert!(!json.contains(forbidden));
            }
        }
        let missing_dll = Failure::exited("", Some(-1073741515));
        assert_eq!(missing_dll.kind, Reason::RuntimeMissing);
        assert!(missing_dll
            .diagnostics
            .ends_with("exit code -1073741515 / 0xc0000135"));
    }

    #[test]
    fn only_a_confirmed_failure_can_reset_progress() {
        let mut boot = BootState::default();
        assert!(!boot.claim_retry());
        assert_eq!(boot.stage, Stage::Starting);
        boot.stage = Stage::Waiting;
        boot.error = Some(Failure::new(boot.stage, Reason::Timeout));
        let json = serde_json::to_value(&boot).unwrap();
        assert_eq!(json["stage"], "waiting");
        assert_eq!(json["error"]["kind"], "timeout");
        assert!(boot.claim_retry());
        assert_eq!(boot.stage, Stage::Starting);
        assert!(!boot.claim_retry());
        boot.stage = Stage::Opening;
        boot.login_url = Some("http://127.0.0.1:1234/login".to_owned());
        assert!(!boot.claim_retry());
    }
}
