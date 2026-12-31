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

## Other dependencies

`package-lock.json` records the installed dependency versions. Their own license and notice files remain authoritative. Apart from the attributed generated Telegram catalog, the project does not vendor dependency source or build a bundled JavaScript release.
