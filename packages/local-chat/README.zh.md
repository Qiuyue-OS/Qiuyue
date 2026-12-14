# 聊天应用：`local-chat`

[English](README.md) | 简体中文

基于 App SDK v3（`apiVersion: 3`）的本地直接对话聊天应用，让你无需先配置 Discord、Telegram 或 QQ，即可通过 CLI 或 WebUI 直接与秋月 OS 中的数字生命进行本地社交对话。

> **ADR-0003 边界：** 通过 `local-chat` 发送的消息是普通**社交请求**，绝非运行控制指令。暂停、恢复、人格修改、配置调整与记忆管理仍严格保留在管理员 CLI / WebUI 中。

## 前置准备

- 在仓库根目录使用 [`.nvmrc`](../../.nvmrc) 指定的 Node.js 版本完成内核依赖安装与构建：
  ```bash
  npm ci && npm run build
  ```
- 无需任何外部机器人账号、密钥或网络服务（`tokenOptional: true`）。

## 安装

在仓库根目录执行：

```bash
npm run app:install -- local-chat
```

该命令会构建 `output/apps/local-chat/` 并安全覆写到 `apps/local-chat/`。如果 `config.json` 自定义了 `appsDirectory`，可附加 `--dir <路径>`。

如需手动构建并复制：

```bash
npm run build:apps -- local-chat
mkdir -p apps/local-chat
cp -R output/apps/local-chat/. apps/local-chat/
```

## 配置

安装完成后，可启动管理网页（`npm start -- webui --config config.json`）在 **应用与账号 → + 添加实例** 中添加实例，也可以手动在 `config.json` 的 `apps` 下添加：

```json
"local_main": {
  "app": "local-chat",
  "accountId": "default",
  "tools": {
    "allow": "*",
    "deny": []
  },
  "settings": {
    "defaultRoom": "main",
    "defaultSenderId": "owner",
    "defaultSenderName": "User",
    "maxHistory": 200
  }
}
```

### 设置项说明

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `defaultRoom` | `"main"` | 省略 `room_id` / `roomId` 时使用的默认房间 ID（`^[a-zA-Z0-9_-]{1,64}$`）。 |
| `defaultSenderId` | `"owner"` | 省略 `senderId` 时使用的默认发送者社交 ID（`^[a-zA-Z0-9_-]{1,64}$`）。 |
| `defaultSenderName` | `"User"` | 省略 `senderName` 时使用的默认发送者显示名。 |
| `maxHistory` | `200` | 应用存储中保留的最近本地消息条数上限（`1`–`5000`）。 |

## 使用方式

通过 CLI 控制命令（或 WebUI **应用与账号 → Local Chat → 查看内容** 面板）发送普通本地社交消息与查看记录：

```bash
npm start -- apps manage local_main send '{"text":"你好，今晚过得怎么样？"}'
npm start -- apps manage local_main view '{"roomId":"main","limit":20}'
```

`send` 支持可选字段：`roomId`、`senderId`、`senderName`。

## 目录与行为特性

- 提供两个原生操作（`catalog.json`）：`send_message`（写操作，标记 `staleActions` 与 `endsThoughtActions`，支持 `drawing:<uuid>` 与 `voice:<uuid>` 媒体引用）和 `list_messages`（只读）。
- 将每个本地房间映射为规范私聊会话引用：`local:<accountId>:private:<roomId>`。
- 声明标准能力 `messaging.sendText`、`messaging.sendLink`、`messaging.sendMedia` 与 `messaging.sendVoice`，`bilibili`、`xiaohongshu`、`music`、`voice-tts` 等应用可直接向 `local-chat` 分享链接与语音，并严格遵循 `tools.allow`/`deny` 与 ADR-0030 `observe-only` 会话策略。
- 声明只读 WebUI 视图（`messages` → `manage('view')`），并注册 TUI/WebUI 活动流投影与 `read_chat_record` 聊天记录格式化器。
- 重载模式为 `hot`、`essential` 为 `false`：更新配置可在思考间隙热重载，无需重启常驻进程。

## 校验与启动

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```
