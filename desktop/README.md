# Qiuyue OS Desktop Client (`desktop/`)

Lightweight **Tauri v2** desktop wrapper for Qiuyue OS, isolated from root `package.json` so core kernel contributors do not need Rust installed.

## Architecture

- Keeps the **Management Shell (`webui`)** and **Kernel Daemon (`run`)** as strictly separate Node.js 24 processes ([ADR-0020](../docs/adr/0020-a-management-page-apart-from-the-daemon.md), [ADR-0036](../docs/adr/0036-desktop-distribution-and-managed-runtime.md)).
- Spawns bundled Node.js 24 running `dist/cli.js webui --desktop --managed --host 127.0.0.1 --port 0` with an ephemeral per-launch 256-bit `WEBUI_TOKEN`.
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
npm install
npx tauri dev
# or full release build + portable archive:
# node ../scripts/stage-desktop-runtime.mjs --build
# npx tauri build
# node ../scripts/pack-desktop-portable.mjs
```

## Runtime Overrides (Dev)

- `QIUYUE_RUNTIME_DIR` — override staged runtime directory.
- `QIUYUE_NODE_BIN` — override Node.js executable path.
- `QIUYUE_DATA_DIR` / `--data-dir <path>` — override data directory.
- `QIUYUE_PORTABLE=1` / `--portable` / sibling `portable.flag` — force portable `userdata/` mode.
