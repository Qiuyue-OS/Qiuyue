# Qiuyue OS Desktop Client (`desktop/`)

Lightweight **Tauri v2** desktop wrapper for Qiuyue OS, isolated from root `package.json` so core kernel contributors do not need Rust installed.

## Architecture

- Keeps the **Management Shell (`webui`)** and **Kernel Daemon (`run`)** as strictly separate Node.js 24 processes ([ADR-0020](../docs/adr/0020-a-management-page-apart-from-the-daemon.md), [ADR-0036](../docs/adr/0036-desktop-distribution-and-managed-runtime.md)).
- Spawns bundled Node.js 24 running `dist/cli.js webui --desktop --managed --host 127.0.0.1 --port 0` with an ephemeral per-launch 256-bit session token in `QIUYUE_DESKTOP_SESSION_TOKEN`.
- Authenticates inside the WebView via an origin-checked Tauri IPC command (`consume_session_token`) submitting the standard same-origin `POST /login` form.
- Reads the OS proxy (Windows Registry / macOS `scutil` / Linux env). The WebUI switches routes with Node's `setGlobalProxyFromEnv` and passes `--use-env-proxy` to the managed daemon when needed. Both bypass loopback.

## Local Development

Prerequisites: Node.js 24 (`.nvmrc`), Rust stable toolchain, and Tauri v2 OS libraries (on Ubuntu: `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`).

```bash
# From repository root:
npm ci
npm run build
node scripts/stage-desktop-runtime.mjs --skip-node   # uses local node during dev; drop --skip-node to bundle Node 24

# Run Rust unit tests:
cargo test --manifest-path desktop/src-tauri/Cargo.toml

# Launch Tauri dev shell or build installers:
cd desktop
npm ci
npx tauri dev
# or full release build + portable archive:
# node ../scripts/stage-desktop-runtime.mjs --build
# node ../scripts/build-nsis-ui.mjs --windows-only   # auto-run by Tauri beforeBundleCommand on Windows
# npx tauri build
# node ../scripts/pack-desktop-portable.mjs
```

## Runtime Overrides (Dev)

- `QIUYUE_RUNTIME_DIR` — override staged runtime directory.
- `QIUYUE_NODE_BIN` — override Node.js executable path.
- `QIUYUE_DATA_DIR` / `--data-dir <path>` — override data directory.
- `QIUYUE_PORTABLE=1` / `--portable` / sibling `portable.flag` — force portable `userdata/` mode.

## Release Code Signing (GitHub Actions)

[`.github/workflows/desktop-release.yml`](../.github/workflows/desktop-release.yml) automatically builds unsigned previews when no signing secrets are set, and enables code signing automatically as soon as repository secrets are configured:

- **Windows — SignPath Foundation (free for open-source MIT projects):** Configure `SIGNPATH_API_TOKEN`, `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG`, and `SIGNPATH_SIGNING_POLICY_SLUG`. The workflow submits the built Windows release artifact to SignPath Cloud HSM and replaces the published files with the signed outputs before generating `SHA256SUMS.txt`.
- **Windows — Custom `signCommand` (Azure Trusted Signing / DigiCert KeyLocker / SSL.com):** Set `WINDOWS_SIGN_COMMAND` (containing `%1` for the target binary, e.g. `dotnet sign code artifact-signing ... %1`) and optional `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`. Tauri v2 signs both the inner executable and the NSIS setup installer during build.
- **Windows — PFX / PKCS#12 Certificate:** Set `WINDOWS_CERTIFICATE_BASE64`, `WINDOWS_CERTIFICATE_PASSWORD`, and optional `WINDOWS_TIMESTAMP_URL` (defaults to `http://timestamp.digicert.com`). The certificate is written to `$RUNNER_TEMP` and deleted in an `always()` cleanup step.
- **macOS — Apple Developer ID:** Set `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, and `APPLE_TEAM_ID`.
