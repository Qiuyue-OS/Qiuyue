# 聊天应用：`telegram`

[English](README.md) | 简体中文

基于 App SDK v3（`apiVersion: 3`）的 Telegram 聊天平台应用，将 Telegram 机器人接入秋月 OS，通过 Telegram Bot API HTTP 接口通信，支持 multipart 文件上传与可选长轮询。

## 前置准备

- 在仓库根目录使用 [`.nvmrc`](../../.nvmrc) 指定的 Node.js 版本完成秋月 OS 内核依赖安装与构建：
  ```bash
  npm ci && npm run build
  ```
- 通过 `@BotFather` 创建 Telegram 机器人：
  - 记录 **Bot Token** 以及数字 **Bot ID**（即 Token 中冒号 `:` 之前的数字，在 `accountId` 中以字符串形式填写）。
  - 如需在群聊中感知全部普通消息（而不仅是回复和 `/` 命令），请在 `@BotFather` 中通过 `/setprivacy` 关闭隐私模式。

## 安装

在仓库根目录执行：

```bash
npm run app:install -- telegram
```

该命令会构建 `output/apps/telegram/`（含 `LICENSE`）并安全覆写到 `apps/telegram/`（自动保留 `.qiuyue-cache/`）。如果 `config.json` 自定义了 `appsDirectory`，可附加 `--dir <路径>`。

如需手动构建并复制：

```bash
npm run build:apps -- telegram
mkdir -p apps/telegram
cp -R output/apps/telegram/. apps/telegram/
```

## 配置

安装完成后，可直接启动管理网页（`npm start -- webui --config config.json`），在 **应用与账号 → + 添加实例** 中添加账号（并在 **凭据** 页面保存 `TELEGRAM_BOT_TOKEN`）；也可以手动在 `config.json` 的 `apps` 下添加实例：

```json
"telegram_main": {
  "app": "telegram",
  "accountId": "123456789",
  "tokenEnv": "TELEGRAM_BOT_TOKEN",
  "tools": {
    "allow": "*",
    "deny": []
  },
  "settings": {
    "receive": "polling",
    "maxFileBytes": 50000000
  }
}
```

在 `credentials.json` 的 `credentials` 对象中（或环境变量中）设置 `TELEGRAM_BOT_TOKEN`。

### 设置项说明

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `url` | `"https://api.telegram.org"` | Telegram Bot API 基地址（`http-url`，禁止包含凭据、查询参数与锚点）。 |
| `receive` | `"polling"` | 更新接收模式：`"polling"`（长轮询 `getUpdates`）或 `"manual"`（仅由显式调用拉取）。 |
| `maxFileBytes` | `50000000` | 媒体下载/上传大小上限（字节）。 |
| `pollTimeoutSeconds` | `30` | 可选长轮询超时时间（秒，`0`–`60`）。 |

## 目录与行为特性

- 完整暴露由 MIT 许可的 `@grammyjs/types` 5.0.0 生成的全部 187 个 `ApiMethods` 成员（含别名，见 `catalog.json` 与 `LICENSE`；可在仓库根目录运行 `npm run sync:telegram` 重新生成）。
- 启动时通过 `getMe` 核验机器人身份是否与 `accountId` 一致。
- 下载收到的图片、图片文件、贴纸缩略图、语音、音频、视频或 PDF 需要允许 `getFile` 权限；含 Bot Token 的下载地址仅在应用内部使用，不会写入历史记录或管理界面信息流。
- 支持通过 `{ "file": "/absolute/path/image.png", "filename": "image.png", "contentType": "image/png" }` 上传本地文件，并自动解析永久 `drawing:<uuid>` 引用。
- 工具声明默认省略重复参数长文以节省上下文；需要完整参数文档时可对具体工具（如 `telegram_main__sendMessage`）调用 `find_tools`。
- 支持多实例并行（独立 `accountId` 与 `tokenEnv`）。重载模式为 `restart`。

## 校验与启动

```bash
npm start -- validate --config config.json
npm start -- run --config config.json
```
