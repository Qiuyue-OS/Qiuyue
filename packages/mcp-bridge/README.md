# Bridge App: `mcp-bridge`

English | [简体中文](README.zh.md)

App SDK v3 (`apiVersion: 3`) package that wraps an external Model Context Protocol (MCP) server (JSON-RPC 2.0 over **Streamable HTTP** or **stdio subprocess**) as a governed Qiuyue OS App Instance—so external MCP tools never bypass kernel permissions, daily quotas, the action ledger, or [ADR-0008](../../docs/adr/0008-preserve-unknown-action-outcomes.md) unknown-outcome guarantees.

## Prerequisites

- Repository root prepared with the Node.js version in [`.nvmrc`](../../.nvmrc):
  ```bash
  npm ci && npm run build
  ```
- Either:
  - A reachable MCP Streamable HTTP endpoint (`http://` or `https://`), or
  - A local MCP stdio server executable and argument vector.

## Install

From the repository root:

```bash
npm run app:install -- mcp-bridge
```

Pass `--dir <path>` if your `config.json` uses a custom `appsDirectory`.

## Configure

`mcp-bridge` is multi-instance (`defaultInstancePrefix: "mcp"`), hot-reloadable (`reload: "hot"`), non-essential (`essential: false`), and opt-in (`defaultEnabled: false`). Each remote MCP server gets its own named instance and tool namespace (`<instanceId>__<op>`).

### Streamable HTTP example

```json
"mcp_docs": {
  "app": "mcp-bridge",
  "enabled": true,
  "settings": {
    "transport": "http",
    "endpoint": "https://mcp.example.com/mcp",
    "allowLocalEndpoint": false,
    "apiKeyEnv": "MCP_DOCS_API_KEY",
    "allowTools": [],
    "denyTools": ["delete_project"],
    "readOnlyTools": ["search_docs"],
    "timeoutMs": 30000,
    "requestsPerDay": 200
  }
}
```

Save `MCP_DOCS_API_KEY` on the WebUI **Credentials** page (or in `credentials.json` / environment variables), or omit `apiKeyEnv` and set instance-level `tokenEnv`. Leave both empty for unauthenticated servers.

### Stdio subprocess example

```json
"mcp_local": {
  "app": "mcp-bridge",
  "enabled": true,
  "settings": {
    "transport": "stdio",
    "command": "node",
    "args": ["/path/to/mcp-server.mjs"],
    "allowTools": ["get_status", "create_note"],
    "denyTools": [],
    "readOnlyTools": ["get_status"],
    "timeoutMs": 30000,
    "requestsPerDay": 200
  }
}
```

### Settings

| Field | Default | Description |
| --- | --- | --- |
| `transport` | `"http"` | Transport protocol: `"http"` (Streamable HTTP JSON-RPC 2.0, supporting `application/json` and `text/event-stream` SSE responses) or `"stdio"` (newline-delimited JSON-RPC subprocess). |
| `endpoint` | `""` | HTTP/HTTPS MCP endpoint URL (used when `transport` is `"http"`; forbids embedded credentials, query strings, and fragments). |
| `allowLocalEndpoint` | `false` | SSRF protection toggle. Off by default (public IPs only); enable explicitly for loopback (`127.0.0.1` / `::1`) or private LAN MCP servers. Link-local/metadata (`169.254.0.0/16`, `fe80::/10`), unspecified, and multicast addresses are always blocked. |
| `command` | `""` | Executable name or path for `stdio` transport. Always launched with `shell: false` (never shell-interpolated). |
| `args` | `[]` | Argument string array passed directly to `command` when `transport` is `"stdio"`. |
| `allowTools` | `[]` | Optional allowlist of remote MCP tool names. Empty allows all non-denied remote tools. |
| `denyTools` | `[]` | Remote MCP tool names always refused before dispatch (`denyTools` always wins over `allowTools`). |
| `readOnlyTools` | `[]` | Remote MCP tool names explicitly declared read-only by the operator, in addition to tools advertising `annotations.readOnlyHint === true`. |
| `timeoutMs` | `30000` | Per-request timeout in milliseconds (`1000`–`300000`). |
| `requestsPerDay` | `200` | Rolling 24-hour request cap (`1`–`10000`) enforced through kernel `ctx.quota('mcp_requests', ...)`. |
| `apiKeyEnv` | `""` | Optional credential variable name for `Authorization: Bearer <token>` on HTTP (and scoped single-variable env injection for stdio); falls back to instance `tokenEnv`. |

## Exposed Tools

Every instance exposes 4 namespaced operations (`<instanceId>__<op>`):

| Operation | Read-only | Review | Behavior |
| --- | --- | --- | --- |
| `list_tools` | Yes | Yes | Calls `tools/list`, filters through `allowTools`/`denyTools`, refreshes the cached directory in `ctx.storage`, and returns tool names, descriptions, effective `readOnly` flags, and `inputSchema`. |
| `call_tool` | No | No | Invokes a remote MCP tool by `name` + `arguments`. Denied or non-allowlisted tools fail before dispatch (`ActionNotDispatchedError` -> ledger `failed`). Confirmed read-only tools run directly with `call.record('mcp_read', ...)`. All other tools execute through `call.action('mcp_call', ...)` under the kernel action ledger and ADR-0008 unknown-outcome guarantees. |
| `list_resources` | Yes | Yes | Lists remote MCP resources via `resources/list` (with optional pagination `cursor`). |
| `read_resource` | Yes | Yes | Reads a remote MCP resource via `resources/read` and records provenance via `call.record('mcp_resource', ...)`. |

## Security & Governance Guarantees

- **Zero chat history access:** Manifest declares `"permissions": { "history": "none" }`, so the bridge cannot read conversation history or other apps' actions.
- **ADR-0008 unknown-outcome preservation:** For mutating or unannotated remote tools, timeouts, disconnects, process crashes, HTTP 5xx/429 responses, or malformed responses after dispatch stay `unknown` in the shared action ledger and are never blindly retried. Pre-dispatch policy refusals, SSRF rejections, missing config, and quota exhaustion throw `ActionNotDispatchedError` and record `failed`.
- **SSRF & redirect defense:** HTTP transport validates every target address before sending headers or credentials, blocks redirects (`redirect: "manual"`), and caps response size at 4 MiB.
- **No leaked subprocesses:** Stdio servers spawn with `shell: false` and terminate cleanly on `onDispose` / hot reload (`SIGTERM` with `SIGKILL` fallback).
- **Safe WebUI view:** Declares the read-only `tools` view (`manage('view')`) showing cached remote tools and recent call summaries from `ctx.storage`—never secrets or live remote calls ([ADR-0020](../../docs/adr/0020-a-management-page-apart-from-the-daemon.md)).
- **Bounded outputs with full provenance:** Oversized text outputs truncate cleanly in tool responses while retaining full recorded content under `sourceId` for `read_event`.

## Validate & run

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```
