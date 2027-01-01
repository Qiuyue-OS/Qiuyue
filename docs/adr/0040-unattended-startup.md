# Unattended startup and login sessions

Accepted. Extends [ADR-0039](0039-protect-local-credentials-with-a-vault.md), [ADR-0036](0036-desktop-distribution-and-managed-runtime.md) and [ADR-0020](0020-a-management-page-apart-from-the-daemon.md).

## Context

Desktop login items run in the operator's session. A service that starts at boot can run before the Linux Secret Service has an unlocked login keyring. A portable profile needs its password on each launch. The management shell must be able to open the profile even when the daemon has stopped.

## Decision

- Keep desktop launch, vault unlock and managed daemon startup separate. Show the unlock requirement during setup and report a locked vault in the tray. An authenticated desktop settings request can verify the key file afresh. Regular status polling must never open a native keyring prompt.
- Treat `service install` as an explicit request to provision a file vault for one configured profile. Check the user manager, existing units, runtime, selected vault and model setup before enabling startup. An offline provider change uses the existing cross-process locks, authenticated recovery journal and independently verified replacements. Existing keys remain available for old copies. Never mint a replacement to open a file vault whose key was lost.
- Install paired systemd user units named for the configuration path. Each loads the same persistent key through [LoadCredential](https://man7.org/linux/man-pages/man5/systemd.exec.5.html). Resolve an explicit file path first, then the named credential in `CREDENTIALS_DIRECTORY`. An ordinary local CLI can also discover an installer-generated key by vault ID. The generated WebUI controls its own paired service. Keep the unit binding outside portable configuration and snapshots.
- Only `--autostart` enables both units and, when needed, [user lingering](https://man7.org/linux/man-pages/man1/loginctl.1.html). Show the start command for the current session. Removal preserves the profile, its key and account-wide lingering. Report partial installation so the operator can inspect or repeat setup.
- The offline Docker initializer provisions a separate persistent key volume. Runtime services receive a read-only mount. Existing plaintext profiles remain compatible until explicit migration. An operator-supplied Docker secret takes priority over the named volume.

## Consequences

A boot-time service needs access to the profile, runtime and key before login. Storage unlocked only by interactive login cannot satisfy this requirement. Local file protection keeps the key out of a copied profile and its Life Snapshots. An account that can read both files can unlock the profile. Moving to a new machine requires a separate protected credential export or the original key.

Revision of 2027-01-01. The Docker initializer no longer lets a plaintext profile start: run `qiuyue-init migrate` before the services.
