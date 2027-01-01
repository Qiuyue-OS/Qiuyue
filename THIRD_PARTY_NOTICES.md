# Third-party licensing

The repository's MIT license applies to its original code. Dependencies and downloaded material keep their own licenses. This notice records dependency provenance and distribution conditions; it is not an additional permission from any dependency author.

## Core & chat apps

The **Qiuyue OS core kernel repository** (`package.json` and `package-lock.json`) does **not** depend on or install any third-party chat platform runtime SDK. Default installations (`npm ci`) include only the kernel, the zero-dependency [`@qiuyue-os/app-sdk`](sdk/app-sdk/) package, and the five platform-neutral pre-installed system apps (`drawing`, `gallery`, `web-reader`, `web-search`, `workspace`). All first-party chat apps (`local-chat`, `discord`, `telegram`, `qq-bot`), online-life/media apps, and bridge apps (`mcp-bridge`) live under `packages/` with zero external runtime dependencies and are installed into `apps/` via `apps install <id>` or `npm run app:install -- <id>`.

Third-party community or source-available apps (such as a standalone `qiuyue-app-snowluma` repository) are not included in this repository and remain governed by their own repositories and licenses when installed externally via `apps install`.

## QQ Bot catalog

[`packages/qq-bot/catalog.ts`](packages/qq-bot/catalog.ts), built into the App as `catalog.json`, describes Tencent Official QQ Bot OpenAPI operations (Group, C2C, and Guild REST APIs) under the repository's [MIT license](LICENSE), authored directly from public QQ Bot API documentation without vendoring upstream SDK code.

## Telegram catalog

[`packages/telegram/catalog.json`](packages/telegram/catalog.json) is generated from all API methods in `@grammyjs/types` 5.0.0, published by the [grammY types project](https://github.com/grammyjs/types) under MIT. Its copyright and full license are included at [`packages/telegram/LICENSE`](packages/telegram/LICENSE) and copied into builds. Generator inputs replace the generic upload type with a local upload descriptor and retain native parameter structure. This is a fixed type-package coverage statement, not an assertion of parity with future Telegram releases.

## Discord catalog

[`packages/discord/catalog.ts`](packages/discord/catalog.ts), built into the App as `catalog.json`, describes Discord REST API v10 operations under the repository's [MIT license](LICENSE), referencing Discord's public REST API v10 specification without vendoring upstream SDK code.

## Web content extraction

[`src/apps/web-reader/index.ts`](src/apps/web-reader/index.ts) uses `@mozilla/readability` 0.6.0 (Apache-2.0), `linkedom` 0.18.15 (ISC), and `turndown` 7.2.5 (MIT) as standard npm dependencies to extract main article content and convert HTML to Markdown. Their transitive dependencies use MIT, ISC, Apache-2.0, and BSD-2-Clause licenses.

## System credential storage

[`src/vault-system.ts`](src/vault-system.ts) uses [`@primno/dpapi`](https://github.com/primno/dpapi) (MIT) for Windows DPAPI and [`@napi-rs/keyring`](https://github.com/Brooooooklyn/keyring-node) (MIT) for macOS Keychain and Linux Secret Service. The platform-specific keyring packages include `LICENSE.third-party.md` with the native dependencies' notices, including those for libdbus on Linux.

## QR code encoder

[`src/webui/public/vendor/uqr.js`](src/webui/public/vendor/uqr.js) is a vendored copy of the encoder from `uqr` 0.1.2 under MIT, copyright Project Nayuki and Anthony Fu. The file header carries the full license.

## Windows installer template

[`desktop/src-tauri/nsis/installer.nsi`](desktop/src-tauri/nsis/installer.nsi) is adapted from the NSIS installer template of [Tauri](https://github.com/tauri-apps/tauri) v2, which is licensed under MIT or Apache-2.0.

## Website fonts

The website serves subsets of JetBrains Mono, Newsreader, Plus Jakarta Sans, Noto Sans CJK SC and Noto Serif CJK SC under SIL OFL 1.1. [`website/assets/fonts/LICENSE.md`](website/assets/fonts/LICENSE.md) lists the copyright holders, and the license text is in [`OFL.txt`](website/assets/fonts/OFL.txt).

## Components redistributed in desktop packages and container images

Each component below keeps its own license.

- Desktop installers and portable bundles include Node.js and npm, and the container image is built on the official `node:24-bookworm-slim` image.
- Both include the production dependencies from `package-lock.json`. `sharp` is Apache-2.0 and comes with prebuilt libvips binaries under LGPL-3.0-or-later, installed as platform packages under `node_modules/@img/`.
- The container image installs Debian's `ffmpeg` package by default, under the licenses Debian records for it. Build with `--build-arg INSTALL_FFMPEG=0` to leave it out.
- The desktop client is compiled with the Rust crates recorded in `desktop/src-tauri/Cargo.lock`. The Windows installer also embeds Microsoft's WebView2 bootstrapper under Microsoft's terms.

## Other dependencies

`package-lock.json` records the installed dependency versions. Their own license and notice files remain authoritative. Third-party source, generated API data and font files kept in this repository are described above. The build uses esbuild to bundle the official App packages and the WebUI's account setup modules from this repository's own code.
