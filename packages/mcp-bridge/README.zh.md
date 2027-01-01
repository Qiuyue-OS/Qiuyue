# 桥接应用：`mcp-bridge`

[English](README.md) | 简体中文

基于 App SDK v3（`apiVersion: 3`）的官方 MCP（Model Context Protocol）桥接应用，将外部 MCP 服务器（支持 **Streamable HTTP** 与 **stdio 子进程** JSON-RPC 2.0 传输）封装为受治理的秋月 OS 应用实例——确保外部 MCP 工具不会绕过内核权限、每日配额、动作账本或 [ADR-0008](../../docs/adr/0008-preserve-unknown-action-outcomes.md) 未知结果保障。

## 前置准备

- 在仓库根目录使用 [`.nvmrc`](../../.nvmrc) 指定的 Node.js 版本完成依赖安装与构建：
  ```bash
  npm ci && npm run build
  ```
- 准备以下任一目标服务：
  - 可访问的 MCP Streamable HTTP 端点（`http://` 或 `https://`），或
  - 本地可执行的 MCP stdio 服务命令与参数列表。

## 安装

在仓库根目录执行：

```bash
npm run app:install -- mcp-bridge
```

如果 `config.json` 自定义了 `appsDirectory`，可附加 `--dir <路径>`。

## 配置

`mcp-bridge` 支持多实例（`defaultInstancePrefix: "mcp"`）、热重载（`reload: "hot"`）、非关键隔离（`essential: false`），且默认不启用（`defaultEnabled: false`）。每个远端 MCP 服务使用独立实例名与工具命名空间（`<instanceId>__<op>`）。

### Streamable HTTP 配置示例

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

在管理网页的 **模型与凭据 → 凭据** 里（或 `credentials.json` / 环境变量）保存 `MCP_DOCS_API_KEY`；也可省略 `apiKeyEnv` 并改用实例顶层 `tokenEnv`。无需鉴权的服务请同时省略两者（不要填写空字符串）。

### Stdio 子进程配置示例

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

### 设置项说明

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `transport` | `"http"` | 传输方式：`"http"`（Streamable HTTP JSON-RPC 2.0，支持 `application/json` 与 `text/event-stream` SSE 响应）或 `"stdio"`（按行分隔的 JSON-RPC 子进程）。 |
| `endpoint` | `""` | HTTP/HTTPS MCP 端点地址（`transport` 为 `"http"` 时使用；禁止内嵌凭据、查询参数与锚点）。 |
| `allowLocalEndpoint` | `false` | SSRF 防护开关。默认关闭（仅允许公网 IP）；接入本机（`127.0.0.1` / `::1`）或内网 MCP HTTP 服务时需显式开启。链路本地 / 云元数据（`169.254.0.0/16`、`fe80::/10`）、未指定地址与组播地址始终禁止访问。 |
| `command` | `""` | `stdio` 传输的可执行程序名或路径。始终以 `shell: false` 直接启动，绝不经由 shell 解析。 |
| `args` | `[]` | `stdio` 传输传递给 `command` 的参数数组（无 shell 插值）。 |
| `allowTools` | `[]` | 可选远端 MCP 工具白名单；留空表示允许所有未被拒绝的远端工具。 |
| `denyTools` | `[]` | 始终在派发前拒绝的远端 MCP 工具名列表（拒绝规则始终优先于白名单）。 |
| `readOnlyTools` | `[]` | 由运维显式声明为只读的远端 MCP 工具名列表。默认忽略远端声明的 `annotations.readOnlyHint`，除非显式开启 `trustReadOnlyHint`。 |
| `allowedResourceUriPrefixes` | *（未设置）* | 省略时保持原有的资源读取权限，设为 `[]` 则禁止所有读取。配置后按区分大小写的前缀匹配，例如 `memo://guide/`。桥接会过滤资源列表，在派发前拒绝越界请求，并在记录前拒绝含越界 URI 的响应。 |
| `trustReadOnlyHint` | `false` | [ADR-0008](../../docs/adr/0008-preserve-unknown-action-outcomes.md) 防护开关。为 `false` 时，仅 `readOnlyTools` 中的工具可绕过动作账本，防止不可信远端服务通过 `annotations.readOnlyHint: true` 将写操作自称为只读。仅在连接可信 MCP 服务时开启。 |
| `passCredentialEnvToStdio` | `false` | [ADR-0020](../../docs/adr/0020-a-management-page-apart-from-the-daemon.md) 防护开关。stdio 子进程仅接收最小化非敏感系统环境变量白名单（`PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`LANG`、`LC_ALL`、`LC_CTYPE`、`TERM`、`TMPDIR`、`TEMP`、`TMP`、`TZ`、`NODE_ENV`、`NO_COLOR`、`SSL_CERT_FILE`、`SSL_CERT_DIR`、`NODE_EXTRA_CA_CERTS`，Windows 下额外包含 `SYSTEMROOT`/`COMSPEC`/`PATHEXT`）。为 `false` 时绝不向子进程注入 `apiKeyEnv`/`tokenEnv`；仅在可信本地 stdio 服务确需该单一声明变量时显式开启。 |
| `timeoutMs` | `30000` | 单次 JSON-RPC 请求超时毫秒数（`1000`–`300000`）。 |
| `requestsPerDay` | `200` | 滚动 24 小时请求上限（`1`–`10000`），通过内核 `ctx.quota('mcp_requests', ...)` 强制执行。 |
| `apiKeyEnv` | *（未设置）* | 可选凭据环境变量名（`^[A-Za-z_][A-Za-z0-9_]*$`），用于 HTTP `Authorization: Bearer <token>` 请求头（以及仅在 `passCredentialEnvToStdio` 为 `true` 时的 stdio 单一变量注入）；未设置时回退至实例 `tokenEnv`。无需鉴权时请省略。 |

## 暴露的工具

每个实例暴露 4 个带命名空间前缀的操作（`<instanceId>__<op>`）：

| 操作名 | 只读 | 记忆回顾可用 | 行为说明 |
| --- | --- | --- | --- |
| `list_tools` | 是 | 是 | 调用 `tools/list`，按 `allowTools`/`denyTools` 过滤并刷新 `ctx.storage` 缓存，返回工具名、描述、有效只读标识与 `inputSchema`。 |
| `call_tool` | 否 | 否 | 按 `name` 与 `arguments` 调用远端 MCP 工具。被拒绝或不在白名单中的工具在派发前即以 `ActionNotDispatchedError` 拒绝（账本记为 `failed`）；已确认只读的工具直接执行并通过 `call.record('mcp_read', ...)` 保留溯源；其余一切写操作或未标注副作用的工具均经由 `call.action('mcp_call', ...)` 纳入动作账本与 ADR-0008 未知结果保护。 |
| `list_resources` | 是 | 是 | 通过 `resources/list` 列出远端只读资源（支持分页 `cursor`）。 |
| `read_resource` | 是 | 是 | 通过 `resources/read` 读取远端只读资源，并以 `call.record('mcp_resource', ...)` 保留溯源。 |

## 敏感读取与未知写入的处理

接入桌面、剪贴板或文件服务时，请显式收紧 `allowTools`、`readOnlyTools` 和 `allowedResourceUriPrefixes`。目录前缀应以 `/` 结尾，以免匹配同名前缀的其他目录。前缀检查只覆盖 MCP 资源。对于通过工具参数指定的文件路径等对象，还需在服务端设置访问范围，并逐一核实声明为只读的工具没有副作用。

有潜在副作用的工具返回 `isError: true` 时，操作可能已部分生效。账本会保留脱敏收据，将结果记为 `unknown`，并阻止后续思考重复派发相同请求。`-32601`、`-32602` 等明确的 JSON-RPC 拒绝仍记为 `failed`。

查看收据时，在管理网页打开**诊断与评测**，在**健康诊断**页签展开**未确认行动**，也可以用 CLI。先到远端系统核实结果再结案。用 CLI 结案时可以记下日志或工单编号，不要写凭据。结案不会重发请求、解除暂停或生成远端成功响应。常驻进程离线时请使用 CLI。

```bash
npm start -- actions unknown --limit 20 --offset 0
npm start -- actions show "$ACTION_ID"
npm start -- actions resolve "$ACTION_ID" --status success --reason confirmed_remote_effect --evidence "远端日志编号 735"
```

- `success` 仅接受 `confirmed_remote_effect` 或 `duplicate_already_applied`。
- `failed` 仅接受 `confirmed_no_remote_effect` 或 `rejected_by_remote_before_effect`。必须确认操作未生效且不会延迟生效。部分生效或仍有疑问时保留 `unknown`。

## 安全与治理保障

- **禁止读取聊天历史：** 清单静态声明 `"permissions": { "history": "none" }`，桥接实例无法访问对话历史或其他应用的动作记录。
- **ADR-0008 未知结果保留与只读提示不默认信任：** 除非显式开启 `trustReadOnlyHint: true`，否则忽略远端 `annotations.readOnlyHint`，默认仅运维配置的 `readOnlyTools` 可跳过动作账本。派发后的超时、断连、进程异常退出、HTTP 5xx/429 或响应解析失败均保留为 `unknown` 状态，绝不盲目重试；派发前的策略拒绝、SSRF 拦截、配置缺失或配额耗尽则抛出 `ActionNotDispatchedError` 并记为 `failed`。
- **SSRF、DNS 重绑定与重定向防护：** HTTP 传输在发送请求头或凭据前校验每个解析目标 IP，并通过 `node:http`/`node:https` 的自定义 `lookup` 固定连接到已校验的 IP 以防 DNS 重绑定；拒绝 HTTP 3xx 重定向；对 `text/event-stream` SSE 响应进行增量解析（收到匹配的 JSON-RPC 帧后立即关闭流）；并将单次响应体大小限制在 4 MiB 以内。
- **最小化 stdio 环境、凭据脱敏与零僵尸子进程：** stdio 子进程以 `shell: false` 与最小化非敏感环境变量白名单启动（绝不继承 `MODEL_API_KEY`、`WEBUI_TOKEN`，且除非开启 `passCredentialEnvToStdio: true`，否则绝不注入凭据存储中的 `apiKeyEnv`/`tokenEnv`）。非 JSON 的 stdout/stderr 输出在记录前会经过脱敏，stdout 按单行校验 4 MiB 上限而不丢弃整块多行输出，且在 `onDispose` / 热重载时先发 `SIGTERM`，超时后自动回退 `SIGKILL` 清理。
- **只读声明式 WebUI 视图：** 声明只读 `tools` 视图（`manage('view')`），仅从 `ctx.storage` 展示缓存工具列表与近期调用摘要，绝不暴露凭据或触发远端调用（[ADR-0020](../../docs/adr/0020-a-management-page-apart-from-the-daemon.md)）。
- **大输出截断与完整溯源：** 超长文本在即时工具返回中干净截断，同时通过 `sourceId` 在事件存储中保留完整内容以供 `read_event` 按偏移读取。

## 校验与启动

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```
