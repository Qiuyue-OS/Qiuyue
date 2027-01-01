# Security Policy

## Supported Versions

Security fixes go into `main` and ship with the next release.

| Version | Supported |
| --- | --- |
| [Latest release](https://github.com/Qiuyue-OS/Qiuyue/releases/latest) and `main` | Yes |
| Earlier releases | No. [Upgrade](docs/upgrading.md) to the latest release. |

## Reporting a Vulnerability

**Please do not report exploitable security vulnerabilities in public GitHub Issues or Discussions.**

1. Use GitHub's **Private Vulnerability Reporting** under the repository's **Security → Advisories** tab if enabled.
2. Otherwise, open a minimal issue asking the maintainer for a private contact channel **without** disclosing exploit details, tokens, logs, or private chat records.

When reporting, please include:

- The affected version or commit hash, operating system, and Node.js version.
- Reproduction steps or a minimal proof of concept using synthetic/sanitized data.
- Expected security boundary vs. observed behavior and potential impact.

## Security Model & Boundaries

Qiuyue OS is designed as a **local-first** Digital Life Operating System with explicit trust boundaries:

- **Control Plane vs. Social Plane ([ADR-0003](docs/adr/0003-separate-runtime-control-from-social-requests.md)):** All chat messages—including messages from the operator in `local-chat`, Discord, Telegram, or QQ—are treated strictly as `Social Request`s. Pause/resume, core persona edits, configuration, and operator memory controls are available only through the local Management Shell (WebUI, TUI, CLI).
- **Process Isolation ([ADR-0020](docs/adr/0020-a-management-page-apart-from-the-daemon.md)):** The Management WebUI runs in a separate OS process from the Kernel daemon, never executes third-party App code, and listens on loopback (`127.0.0.1`) by default.
- **Linked browsers ([ADR-0037](docs/adr/0037-limited-life-access.md)):** You can [pair another browser](docs/usage.md#connect-another-browser-you-own) with a one-time code that expires after five minutes. A paired browser can read your primary private chat and shared works and send messages and images as you. It gets no management access. Access lasts up to 24 hours, at most eight browsers can be connected, and you can revoke each one under **Linked browsers**. Restarting the management service or restoring a snapshot ends all access.
- **Credential Hygiene:** Desktop and Docker installations keep credentials in an [encrypted vault](docs/usage.md#credential-vault). Server and command-line installations outside Docker can enable one or keep plaintext files. Life Snapshots exclude credential files and vault archives. Protect key files separately. Encryption at rest cannot protect secrets from code running inside an unlocked daemon.
- **Memory history** ([ADR-0042](docs/adr/0042-revise-and-retire-memories-without-erasing-history.md)). Weakening, retiring or correcting a memory preserves history and its evidence. Earlier exchanges, App files and snapshots can still contain it. A fact can be learned again. Protect the local profile and backups accordingly.
- **Unknown Action Outcomes ([ADR-0008](docs/adr/0008-preserve-unknown-action-outcomes.md)):** Timeouts, disconnects, or ambiguous remote errors are recorded as `unknown` and block blind retries until externally verified.

## Operator Guidance

- **Verify downloads:** Check desktop binaries against `SHA256SUMS.txt` attached to each official [GitHub Release](https://github.com/Qiuyue-OS/Qiuyue/releases).
- **Keep backups private:** Even though Life Snapshots exclude `credentials.json`, they contain personal memories, persona files, and conversation logs.
- **Audit third-party Apps:** Installed external App packages run inside the daemon's Node.js runtime; install external `.tgz` or Git packages only from sources you trust.
- **Remote access:** Keep WebUI bound to `127.0.0.1` on the host (including under Docker Compose) and use an SSH tunnel or authenticated reverse proxy if accessing remotely. The same applies to linked browsers.
- **Pair only your own devices:** Whoever holds a paired browser can speak as you until the access expires or you revoke it.
