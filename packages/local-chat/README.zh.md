# 聊天应用：`local-chat`

[English](README.md) | 简体中文

通过 CLI 或 WebUI，可以在私聊和模拟群聊中与同一个 Agent 对话。这个 App SDK v3 应用的所有房间共享长期记忆、持续状态和单一注意力流。

> 所有消息都是普通**社交请求**（ADR-0003），包括运营者以自己身份发送的消息。暂停、恢复、人格修改、配置调整和记忆管理请使用管理端 CLI 或 WebUI。暂停期间发来的消息会保存下来，等待恢复后处理。

## 前置准备

- 在仓库根目录使用 [`.nvmrc`](../../.nvmrc) 指定的 Node.js 版本完成内核依赖安装与构建：
  ```bash
  npm ci && npm run build
  ```
- 本地对话无需外部机器人账号或 Bot Token。回复和看图使用已配置的模型。

## 安装

在仓库根目录执行：

```bash
npm run app:install -- local-chat
```

该命令会构建 `output/apps/local-chat/` 并安全覆写到 `apps/local-chat/`。如果 `config.json` 自定义了 `appsDirectory`，可附加 `--dir <路径>`。

如需手动复制构建产物，见[仅构建产物不安装](../../docs/apps.zh.md#仅构建产物不安装npm-run-buildapps)。手动复制的包没有安装记录，「更新官方应用」不会为它提供更新。

## 配置

安装完成后，可启动管理网页（`npm start -- webui --config config.json`）在 **应用 → 应用与账号 → 添加实例** 中添加实例，也可以手动在 `config.json` 的 `apps` 下添加：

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
| `identityName` | `"Digital Life"` | 可选，供 CLI 直接发送消息时识别正文中的 `@名字`。使用自定义角色名时，可在此填写同名，或显式传入 `addressed: true`。WebUI 会自动识别配置中的 `identity.name`。 |
| `maxHistory` | `200` | 应用存储中保留的最近本地消息条数上限（`1`–`5000`）。 |

## 在 WebUI 中体验

启动常驻进程后，打开**对话**。从旧版升级时，请先在**应用与账号**中更新并重载 `local-chat` 至 1.2.0 或更高版本。

1. 打开置顶的本地私聊。点击会话标题可临时修改昵称。你可以发送文字，也可以选择、拖入或粘贴图片。
2. 在会话列表点击**新建本地群聊**。有多个本地账号时先选择账号，填好群名，点击**创建群聊**。群聊会直接打开并保留在列表中，建群本身不会发送消息。
3. 在输入框上方切换 Alice、Bob 和我，或自行编辑昵称和各不相同的发言人 ID。先不点名聊几句，再勾选 **@TA（点名）** 提问。
4. 打开**思考透视（X-Ray）**，查看跨房间最近 5 轮思考的自动召回，以及生效的习惯、惯例、印象、追求、使用的工具和新记忆。点击记忆标题可查看依据。透视窗仅展示结构化摘要，省略模型内部推理、工具参数和图片字节。

未点名群聊受 `limits.groupDebounceMs` 和 `limits.groupMaxDelayMs` 控制，会合批进入思考。思考正常结束后也可能主动保持沉默。休息期间的普通群聊会暂存，稍后通过 `rest_backlog` 送达。点名消息可以打断当前参与会话中尚未完成的决策。状态栏区分沉默、暂停、出错和结果待确认。每个会话各自保留草稿。发送结果待确认时，请先查看会话再决定是否重发。

## CLI 和房间类型

```bash
npm start -- apps manage local_main send '{"text":"我喜欢喝茶。"}'
npm start -- apps manage local_main send '{"roomId":"cafe_group","roomType":"group","senderId":"alice","senderName":"Alice","text":"来杯茶？"}'
npm start -- apps manage local_main send '{"roomId":"cafe_group","senderId":"bob","senderName":"Bob","text":"我想喝咖啡！"}'
npm start -- apps manage local_main send '{"roomId":"cafe_group","addressed":true,"text":"你会选哪一种？"}'
npm start -- apps manage local_main view '{"roomId":"cafe_group","limit":20}'
```

- `defaultRoom` 按私聊处理。首次发消息后，房间 ID 对应的类型固定。私聊恒为点名。群聊中的发言人由不同的人物引用区分，例如 `local:user:alice`。
- 原生工具 `send_message` 和只读的 `list_messages` 根据 `room_id` 自动识别类型。新建群聊时可指定 `room_type`。与已有类型冲突的请求会被拒绝。目标房间未知时，派发前会检查两种可能的会话类型（ADR-0030）。
- `messaging.sendText`、`sendLink`、`sendMedia` 和 `sendVoice` 支持 `local:<accountId>:private:<roomId>` 与 `local:<accountId>:group:<roomId>`。回复可以展示 `drawing:<uuid>` 缩略图或播放已保存的 `voice:<uuid>` 语音。
- 只读视图 `messages` 返回 `roomDetails` 和按时间倒序排列的消息。使用 `roomId: "*"` 查看所有房间。配置变更支持热重载。同时升级宿主和应用后，请重新构建并重启常驻进程与 WebUI。

## 图片和历史记录

已登录的 WebUI 每条消息最多暂存 4 张 PNG、JPEG、WebP 或 GIF 图片。每次 `POST /api/apps/:instanceId/composer/uploads` 的 JSON 包含 composer `binding`、`mimeType`、`dataBase64` 和可选的 `filename`，JSON 上限为 8 MiB，解码后上限为 5 MiB。超过 10 分钟仍未认领的文件会被清理：应用启动时和每分钟检查一次，每次新上传时也会检查。`POST /api/apps/:instanceId/composer` 只把 `uploadTokens` 和社交消息字段通过控制套接字传给常驻进程。

应用在自己的私有数据目录中把图片从 `.staging/` 移入 `uploads/`。事件只保存引用。模型原生看图，思考结束后图片折叠。只要来源事件仍保留，仍可使用 `view_event_image` 回看。`maxHistory` 限制的是近期消息列表，证据另按其保留规则管理。

淡化、停用或修正记忆会保留原消息和上传图片。应用启动时，只删除它自己记录过、且所属消息已经不在的上传文件。上传图片不另存缩略图。

## 校验与启动

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```
