# Third-party licensing

The repository's MIT license applies to its original code. Dependencies and downloaded material keep their own licenses. This notice records dependency provenance and distribution conditions; it is not an additional permission from any dependency author.

## SnowLuma (optional external package)

The **Qiuyue OS core kernel repository** (`package.json` and `package-lock.json`) does **not** depend on or install `@snowluma/sdk` (or any other chat platform SDK). Default installations (`npm ci`) include only the kernel and the five platform-neutral pre-installed system apps (`drawing`, `gallery`, `web-reader`, `web-search`, `workspace`); all chat apps (`local-chat`, `discord`, `telegram`, `snowluma`), online-life/media apps, and bridge apps (`mcp-bridge`) live under `packages/` and are installed into `apps/` via `apps install <id>` or `npm run app:install -- <id>`.

The optional, isolated external app package under [`packages/snowluma/`](packages/snowluma/) declares `@snowluma/sdk` 2.4.0 in its own [`packages/snowluma/package.json`](packages/snowluma/package.json) (exact version and integrity hash recorded in [`package-lock.json`](packages/snowluma/package-lock.json) beside it) for WebSocket communication, CQ message parsing, and streaming actions, and uses API definitions from SnowLuma commit `e44e4ced17c5911b9aa9db449ba29f2d9e567d2a`. The SDK and catalog retain the [SnowLuma Source-Available Non-Commercial License, version 1.0](https://github.com/SnowLuma/SnowLuma/blob/e44e4ced17c5911b9aa9db449ba29f2d9e567d2a/LICENSE); neither becomes MIT-licensed through this repository. The Chinese text takes precedence under that license.

npm marks `@snowluma/sdk` 2.4.0 as unsupported. Both the optional package and its deployed manifest pin [`ws`](https://github.com/websockets/ws) (MIT) to 8.23.2 via npm overrides. The SDK source stays unchanged.

SnowLuma's [SDK documentation](https://github.com/SnowLuma/SnowLuma/blob/e44e4ced17c5911b9aa9db449ba29f2d9e567d2a/packages/sdk/README.md) describes installing the package and using it in client applications. `packages/snowluma/` keeps `@snowluma/sdk` external at build time without vendoring or modifying its source (`output/apps/snowluma/index.mjs` imports `@snowluma/sdk` from the operator's `apps/snowluma/node_modules/`). Users install and run the SnowLuma server separately; this project does not bundle or deploy its server or proprietary native components.

`npm --prefix packages/snowluma run sync` (also invoked automatically by `npm run app:install -- snowluma` when no local catalog is present) downloads the pinned API definitions (from pinned mirrors if the upstream repository is unavailable), validates their operation names against the installed SDK, applies compatibility filtering, and saves the catalog and full upstream license under ignored `.qiuyue-cache/snowluma/`. These local files are not tracked or copied into `dist/`. `QIUYUE_SNOWLUMA_CATALOG` may select an existing local catalog. Running Discord, Telegram, or any other app requires neither `@snowluma/sdk` nor this catalog.

The upstream terms restrict commercial use, require license and notice retention on redistribution, and require prior written permission for public release of modified or derivative versions. Section 4(b) also restricts other projects based on the software; its application to independently authored SDK clients is not clarified here. No additional authorization is recorded. This notice does not conclude that ordinary SDK use is prohibited or automatically makes the host a derivative work. MCP and SDK access do not provide different license exemptions.

Redistributing SDK code, modified catalogs, bundled dependencies, or historical source containing upstream material must be assessed against the applicable upstream terms. Do not include the local catalog in release artifacts without resolving its redistribution conditions. Excluding a file from new snapshots does not remove it from older Git history.

## Telegram catalog

[`packages/telegram/catalog.json`](packages/telegram/catalog.json) is generated from all API methods in `@grammyjs/types` 5.0.0, published by the [grammY types project](https://github.com/grammyjs/types) under MIT. Its copyright and full license are included at [`packages/telegram/LICENSE`](packages/telegram/LICENSE) and copied into builds. Generator inputs replace the generic upload type with a local upload descriptor and retain native parameter structure. This is a fixed type-package coverage statement, not an assertion of parity with future Telegram releases.

## Discord catalog

[`packages/discord/catalog.json`](packages/discord/catalog.json) describes Discord REST API v10 operations under the repository's [MIT license](LICENSE), referencing Discord's public REST API v10 specification without vendoring upstream SDK code.

## Web content extraction

[`src/apps/web-reader/index.ts`](src/apps/web-reader/index.ts) uses `@mozilla/readability` 0.6.0 (Apache-2.0), `linkedom` 0.18.15 (ISC), and `turndown` 7.2.5 (MIT) as standard npm dependencies to extract main article content and convert HTML to Markdown. Their transitive dependencies use MIT, ISC, Apache-2.0, and BSD-2-Clause licenses.

## Other dependencies

`package-lock.json` records the installed dependency versions. Their own license and notice files remain authoritative. Apart from the attributed generated Telegram catalog, the project does not vendor dependency source or build a bundled JavaScript release.
