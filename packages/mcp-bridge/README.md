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
    "allowedResourceUriPrefixes": ["memo://guide/"],
    "timeoutMs": 30000,
    "requestsPerDay": 200
  }
}
```

Save `MCP_DOCS_API_KEY` in the WebUI under **Models & keys → Credentials** (or in `credentials.json` / environment variables), or omit `apiKeyEnv` and set instance-level `tokenEnv`. Omit both for unauthenticated servers (do not pass an empty string).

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
| `readOnlyTools` | `[]` | Remote MCP tool names explicitly declared read-only by the operator. Remote `annotations.readOnlyHint` is ignored by default unless `trustReadOnlyHint` is enabled. |
| `allowedResourceUriPrefixes` | *(unset)* | Omit to keep unrestricted resource reads. Set `[]` to deny all reads. Otherwise only case-sensitive prefixes such as `memo://guide/` are allowed. The bridge filters listings and rejects out-of-scope requests before dispatch and out-of-scope URIs in replies before recording. |
| `trustReadOnlyHint` | `false` | [ADR-0008](../../docs/adr/0008-preserve-unknown-action-outcomes.md) safeguard. When `false`, only tools listed in `readOnlyTools` bypass the OS action ledger, so untrusted remote servers cannot self-certify mutating tools as read-only via `annotations.readOnlyHint: true`. Enable only for trusted MCP servers. |
| `passCredentialEnvToStdio` | `false` | [ADR-0020](../../docs/adr/0020-a-management-page-apart-from-the-daemon.md) safeguard. Stdio subprocesses receive only a minimal allowlist of non-secret system environment variables (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TERM`, `TMPDIR`, `TEMP`, `TMP`, `TZ`, `NODE_ENV`, `NO_COLOR`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, plus `SYSTEMROOT`/`COMSPEC`/`PATHEXT` on Windows). When `false`, `apiKeyEnv`/`tokenEnv` is never injected into stdio subprocesses; enable only when a trusted local stdio server requires that single declared variable. |
| `timeoutMs` | `30000` | Per-request timeout in milliseconds (`1000`–`300000`). |
| `requestsPerDay` | `200` | Rolling 24-hour request cap (`1`–`10000`) enforced through kernel `ctx.quota('mcp_requests', ...)`. |
| `apiKeyEnv` | *(unset)* | Optional credential variable name (`^[A-Za-z_][A-Za-z0-9_]*$`) for `Authorization: Bearer <token>` on HTTP (and single-variable env injection for stdio only when `passCredentialEnvToStdio` is `true`); falls back to instance `tokenEnv`. Omit when unauthenticated. |

## Exposed Tools

Every instance exposes 4 namespaced operations (`<instanceId>__<op>`):

| Operation | Read-only | Review | Behavior |
| --- | --- | --- | --- |
| `list_tools` | Yes | Yes | Calls `tools/list`, filters through `allowTools`/`denyTools`, refreshes the cached directory in `ctx.storage`, and returns tool names, descriptions, effective `readOnly` flags, and `inputSchema`. |
| `call_tool` | No | No | Invokes a remote MCP tool by `name` + `arguments`. Denied or non-allowlisted tools fail before dispatch (`ActionNotDispatchedError` -> ledger `failed`). Confirmed read-only tools run directly with `call.record('mcp_read', ...)`. All other tools execute through `call.action('mcp_call', ...)` under the kernel action ledger and ADR-0008 unknown-outcome guarantees. |
| `list_resources` | Yes | Yes | Lists remote MCP resources via `resources/list` (with optional pagination `cursor`). |
| `read_resource` | Yes | Yes | Reads a remote MCP resource via `resources/read` and records provenance via `call.record('mcp_resource', ...)`. |

## Sensitive reads and uncertain writes

For desktop, clipboard and file servers, explicitly narrow `allowTools`, `readOnlyTools` and `allowedResourceUriPrefixes`. End directory prefixes with `/` to keep sibling paths out. The prefix check covers MCP resources. Restrict file paths and other arguments to named tools on the server as well. Verify that each tool declared read-only has no side effects.

When a potentially mutating tool returns `isError: true`, it may have completed part of the operation. The ledger keeps the redacted response as `unknown` and blocks an identical request across thoughts. Definite JSON-RPC rejections such as `-32601` and `-32602` remain `failed`.

To inspect the receipt, open **Health & evaluation** in the WebUI and expand **Unconfirmed actions** on the **Health diagnostics** tab, or use the CLI. Verify the effect in the remote system before resolving it. With the CLI, record a log or ticket reference without credentials. Resolution never sends a request, resumes the agent or supplies a remote success payload. Use the CLI when the daemon is offline.

```bash
npm start -- actions unknown --limit 20 --offset 0
npm start -- actions show "$ACTION_ID"
npm start -- actions resolve "$ACTION_ID" --status success --reason confirmed_remote_effect --evidence "Remote log entry 735"
```

- `success` requires `confirmed_remote_effect` or `duplicate_already_applied`.
- `failed` requires `confirmed_no_remote_effect` or `rejected_by_remote_before_effect`. Verify that no effect occurred and none can occur later. Leave partial or uncertain effects `unknown`.

## Security & Governance Guarantees

- **Zero chat history access:** Manifest declares `"permissions": { "history": "none" }`, so the bridge cannot read conversation history or other apps' actions.
- **ADR-0008 unknown-outcome preservation & untrusted hints:** Remote `annotations.readOnlyHint` is ignored unless `trustReadOnlyHint: true`, so only operator-approved `readOnlyTools` bypass the action ledger by default. Timeouts, disconnects, process crashes, HTTP 5xx/429 responses, or malformed responses after dispatch stay `unknown` in the shared action ledger and are never blindly retried. Pre-dispatch policy refusals, SSRF rejections, missing config, and quota exhaustion throw `ActionNotDispatchedError` and record `failed`.
- **SSRF, DNS-rebinding & redirect defense:** HTTP transport validates every resolved IP before sending headers or credentials, connects via `node:http`/`node:https` with a custom `lookup` pinned to the verified IP to prevent DNS rebinding, refuses HTTP 3xx redirects, parses `text/event-stream` SSE responses incrementally (closing the stream immediately once the matching JSON-RPC frame arrives), and caps response size at 4 MiB.
- **Minimal stdio environment, secret scrubbing & clean disposal:** Stdio servers spawn with `shell: false` and a minimal non-secret environment allowlist (never inheriting `MODEL_API_KEY`, `WEBUI_TOKEN`, or credential-file secrets unless `passCredentialEnvToStdio: true` is set for the single declared credential). Non-JSON stdout/stderr output is scrubbed before logging, stdout framing enforces the 4 MiB cap per line rather than per chunk, and child processes terminate cleanly on `onDispose` / hot reload (`SIGTERM` with `SIGKILL` fallback).
- **Safe WebUI view:** Declares the read-only `tools` view (`manage('view')`) showing cached remote tools and recent call summaries from `ctx.storage`—never secrets or live remote calls ([ADR-0020](../../docs/adr/0020-a-management-page-apart-from-the-daemon.md)).
- **Bounded outputs with full provenance:** Oversized text outputs truncate cleanly in tool responses while retaining full recorded content under `sourceId` for `read_event`.

## Validate & run

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```
