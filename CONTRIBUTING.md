# Contributing

Contributions to the code, documentation, and project direction are welcome. You may write issues and pull requests in English or Chinese.

## Reporting issues

Search existing issues before opening a new one. Use the bug report or feature request form when applicable; blank issues remain available for other topics. Requirements and specifications belong in GitHub Issues; pull requests provide implementations.

- **Bug reports:** Include the version or commit, Node.js version, operating system, minimal reproduction steps, expected and actual behavior, and sanitized logs. Include app names and versions when relevant.
- **Feature requests:** Describe the use case, proposed behavior, acceptance criteria, and effects on existing configuration, data, or apps. Discuss substantial features or architecture changes in an issue before implementation.
- **Private information:** Use synthetic or sanitized examples. Keep API keys, tokens, private chat records, personal information, `config.json`, `credentials.json`, and runtime databases out of public issues, pull requests, and test fixtures. For exploitable vulnerabilities, use private vulnerability reporting if enabled; otherwise, ask the maintainer for a private contact channel before sharing details.

Maintainers use the [five canonical triage labels](docs/agents/triage-labels.md) to track status. A label indicates the current state, not a delivery commitment.

## Submitting pull requests

1. Create a branch from `main` and keep each PR focused on one problem. Link the relevant issue when implementing an existing request; use `Fixes #123` when the PR resolves that issue.
2. Explain the behavior before and after the change, why it is needed, and what you actually verified. Include screenshots for UI changes and upgrade and rollback instructions for changes to persistent data or configuration formats.
3. Read [GLOSSARY.md](GLOSSARY.md) and the relevant ADRs (see the [index](docs/adr/README.md)). Follow the existing vocabulary and architecture. If a change revises an existing decision, cite the ADR and explain why it should change.
4. Add meaningful tests for behavior changes. Documentation-only changes and changes that do not affect behavior do not require tests for their own sake. Update affected documentation, configuration examples, and public interface guidance.
5. AI-assisted contributions follow the same requirements. Contributors are responsible for understanding their changes, checking dependencies and licenses, and accurately reporting validation results and known limitations.

## Local checks

Use the Node.js version specified in `.nvmrc`, then run the checks CI runs, from the project directory:

```bash
nvm use
npm ci
npm run check:release
npm run check
npm run test:all
npm run build
npm run test:built-prompts
npm run build:apps
npm run check:app-upgrades
```

The compiled prompt check runs with plain Node against a fresh `dist/`. It verifies the packaged Markdown files against their sources and renders prompts through the compiled modules. Run it again after rebuilding if you change prompt templates or the asset copier.

`check:app-upgrades` builds the latest reachable release tag and compares its App bundles with yours, so your clone needs the full Git history and tags. If a first-party App bundle changed, including through shared code, raise the `version` in `packages/<id>/app.json`.

CI runs on Linux and Windows. It also runs these checks, which you need locally only if you change the matching files:

| Changed | Command |
| --- | --- |
| `website/`, `scripts/website-guides/` or the website scripts | `npm run website:check` and `node --test test/website/website-publish.test.mjs` |
| `desktop/src-tauri/` | `cargo test --manifest-path desktop/src-tauri/Cargo.toml` (see the [desktop prerequisites](desktop/README.md#local-development)) |

All first-party chat and online-life apps live under `packages/` (MIT-licensed, zero isolated runtime dependencies), are type-checked by `npm run check`, bundled by `npm run build:apps`, and installed locally into `apps/` with `npm run app:install -- <id...>`. See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) and [`docs/apps.md`](docs/apps.md) for external third-party apps built on `@qiuyue-os/app-sdk`.

For daily checks, `npm test` runs the Kernel and App SDK suites. Run the affected suite with `npm run test:apps`, `test:integration`, `test:webui`, `test:desktop`, `test:release`, or `test:website`. For one package, use `node --import tsx --test "packages/telegram/test/**/*.test.ts"` with its directory name. CI runs all TypeScript suites together with `npm run test:all`. The compiled prompt, website publishing and Rust checks remain separate. If you cannot complete a check, state the command, reason, and impact in the PR. Update generated API catalogs through the repository's synchronization scripts and check for unrelated changes.

## Codex PR review

This repository uses ChatGPT's Codex GitHub integration, with review rules in [AGENTS.md](AGENTS.md). A maintainer must connect the repository and enable automatic review in ChatGPT; see the [official setup guide](https://learn.chatgpt.com/docs/third-party/github). These Markdown files do not enable the remote settings themselves.

Once the integration is enabled, maintainers can also comment `@codex review` on a PR to request a review. Check the specific findings, add verification where needed, and explain how you addressed them. Automated review complements CI and does not constitute maintainer approval.

The current scope is PR review. Maintainers continue to triage issues through the process above and make the final decisions on accepting requests and merging changes.
