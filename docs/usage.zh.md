# 秋月 OS 系统运维手册

[返回 README](../README.zh.md) · [English](usage.md)

完成 [README](../README.zh.md) 中的首次启动后，用本手册配置和管理**秋月 OS**（[ADR-0034](adr/0034-digital-life-operating-system-architecture.md)）。`config.json` 的全部配置项见[配置参考](configuration.zh.md)，升级和回退见[升级指南](upgrading.zh.md)。

- [模型](#模型)
  - [使用 ChatGPT 登录](#使用-chatgpt-登录) · [使用 DeepSeek 登录](#使用-deepseek-登录) · [GitHub Copilot、Grok 和 Kimi Code](#github-copilotgrok-和-kimi-code) · [自定义端点](#自定义端点)
  - [音频、视频与文档](#音频视频与文档) · [按需加载工具](#按需加载工具)
  - [继承与压缩](#继承与压缩) · [图像生成](#图像生成-appsdrawing)
- [记忆](#记忆)
  - [原始记录保留多久](#原始记录保留多久) · [记忆如何淡忘](#记忆如何淡忘) · [调整记忆曲线](#调整记忆曲线memoryfading)
  - [语义记忆](#语义记忆-embedding) · [查阅记忆与回看旧经历](#查阅记忆与回看旧经历)
  - [跨账号认人](#跨账号认人) · [回放记忆](#回放记忆)
- [自主生活与限额](#自主生活与限额)
  - [自主生活](#自主生活-life) · [限额](#限额-limits) · [会话策略](#会话策略-policies)
- [人设与系统提示词](#人设与系统提示词)
  - [预设模板与角色卡](#预设模板与角色卡)
- [应用](#应用)
- [终端管理](#终端管理)
  - [在 Docker 中运行命令](#在-docker-中运行命令) · [实时界面](#实时界面)
- [管理网页](#管理网页)
  - [需要本机连接的功能](#需要本机连接的功能) · [接入机器人账号](#接入机器人账号)
  - [私聊](#私聊) · [模型计费单价](#模型计费单价) · [作品库](#作品库)
- [诊断与排障](#诊断与排障)
  - [排障步骤](#排障步骤) · [如何看健康诊断](#如何看健康诊断) · [思考停下来时](#思考停下来时)
- [生命快照备份与离线恢复](#生命快照备份与离线恢复)
- [内核设置、凭据与界面语言](#内核设置凭据与界面语言)
  - [凭据库](#凭据库) · [Linux 无人值守启动](#linux-无人值守启动) · [Docker 密钥存储](#docker-密钥存储)
  - [数据库与 socket 路径](#数据库与-socket-路径)

## 模型

在**模型与凭据 → 主模型**中用 DeepSeek、ChatGPT、GitHub Copilot、Grok 或 Kimi Code 登录，或选择**自定义接口**。选「自定义接口」后，可以用**其他在线服务**（内置供应商）、**本地模型**（本地服务），或第二行的**自定义接口**（自己填地址和接口格式，也可以从已保存的供应商填入）。**记忆复盘**和**上下文压缩**勾选**独立配置**后，提供同样的选项。模型修改一般在重启后生效。

`model` 负责日常思考与行动。可选的 `review.model` 和 `compaction.model` 接受同样的完整模型配置。`model` 和 `review.model` 须支持图片输入；`compaction.model` 可以是纯文本模型，这时图片会换成文字占位发给它。三者共享同一人格、长期记忆和持续状态。

`model.thinkingLevel` 设置推理模型每轮思考的强度：`off`（默认）、`minimal`、`low`、`medium`、`high`、`xhigh` 或 `max`。自定义模型还需设置 `reasoning: true`。模型不支持所选档位时会换用它支持的档位，`validate` 和管理页会给出提示。遇到临时性的 429 和 5xx 错误会自动重试（`model.maxRetries`，默认 `2`）。

采样参数在**高级设置**中调整。例如聊天时把 `temperature` 设为 `0.7`，在**记忆复盘**里设为 `0.2`，让复盘结果更稳定。清空字段即恢复模型默认值，填 `0` 会明确传入零。OpenAI 兼容的 Chat Completions 和 Responses 接口还支持 `top_p`，Chat Completions 另有频率惩罚和存在惩罚。建议一次只调一项，保存前先发测试请求。部分模型限制采样参数，Anthropic Messages 开启扩展思考时会省略温度，ChatGPT 和 DeepSeek 账号登录不提供采样设置。

**使用代理**：桌面版有自己的[代理设置](desktop.zh.md#代理和自动启动)。自己启动 `run` 或 `webui` 时（终端、systemd、Compose），设置 `HTTPS_PROXY` 的同时还要设置 `NODE_USE_ENV_PROXY=1`，并把回环地址和本地模型主机列入 `NO_PROXY`。

### 使用 ChatGPT 登录

在模型页选择 **ChatGPT 登录**，或运行：

```sh
npm run dev -- auth openai login --config config.json
```

CLI 会先监听 `127.0.0.1:1455` 再打开浏览器。端口被占用时，加 `--port 0` 自动选一个空闲端口，或指定其他端口。通过 SSH 或在 Docker 中使用时加 `--no-browser`，然后转发回环端口，或在十分钟内把浏览器最终跳转的完整网址粘贴回等待中的终端。这两个网址都不要分享给别人。关闭 CLI 即取消本次登录。

- `auth openai status` 列出已保存的注册。直接 `login` 会续期当前注册，或重试上次没有完成的登录；`login --add-account` 新增一个，`login --account <accountId>` 指定已保存的某一个（邮箱相同也能区分）。只有通过 [OpenAI 身份验证](https://developers.openai.com/siwc/token-sharing-open-source/sign-in/)后才会切换当前账号。
- `status=plan_disabled` 表示已登录，但无权使用订阅。执行 `login --reconsent` 再次请求授权，或改用自己的 API 密钥。
- `status=reauth_required` 表示需要重新登录。如果 `recovery` 是 `verification_pending`，执行 `login --account <accountId>` 即可完成验证，不会再次换取令牌。如果是 `refresh_unknown`，请重新登录，并在 ChatGPT 设置中检查已连接的应用。秋月不会自行改用付费 API 密钥。
- `auth openai logout [--account <accountId>]` 退出登录，尝试[远端撤销](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions/)并清除本地令牌。如果返回 `revocation=unconfirmed`，请在 ChatGPT 设置中断开应用。停在 `revoking` 状态的注册要先完成退出才能重新登录，再执行一次退出即可。

首次初始化之前的登录会绑定当时的配置路径。之后如果该配置丢失或链接失效，请先恢复配置。没有配置时，`logout` 必须带上 `--account`。

要使用该账号，把 `model`、`review.model` 或 `compaction.model` 设为账号提供的模型，填保留凭据名，不填 API 密钥：

```json
{ "provider": "openai", "id": "gpt-4.1", "apiKeyEnv": "OPENAI_CHATGPT_OAUTH" }
```

管理页会列出账号可见的模型。内置目录不能证明账号有权限，切换账号后请刷新列表。保留凭据名只适用于 `https://api.openai.com` 上的 `openai`，且只用于列模型和流式 Responses 请求。目录里没有的模型还要填写能力字段、`"api": "openai-responses"` 和 `"baseUrl": "https://api.openai.com/v1"`，不要带 `samplingParams`。嵌入、两类重排和图片生成须用另外命名的 API 密钥。修改模型配置后需重启；重新登录或刷新令牌后，下一次请求即生效。

标记为 `billingMode: "subscription"` 的用量是按 API 价格折算的估算值，不是实际扣款。缺价时留空，也不做币种换算。实际额度请查看 [ChatGPT 用量](https://chatgpt.com/settings/usage)。账号被限流或额度用完时，`auth openai status` 会给出 `retryAt`（Unix 毫秒），即秋月下次尝试的时间，这个时间不代表套餐何时重置。

登录信息保存在凭据目录的 `credentials.oauth.json` 中，共用该目录的实例也共用它。生命快照不包含此文件，恢复到其他主机后需重新登录。`credentials.oauth.json` 和 `credentials.oauth.json.*` 是保留文件名，自己的文件请另取名字。

### 使用 DeepSeek 登录

在**模型与凭据 → 主模型**（独立配置时也可以在**记忆复盘**或**上下文压缩**）选择 **DeepSeek 登录**，再点**在浏览器中登录**。请求费用从 DeepSeek 账户余额扣除，页面会显示余额。

- 只能在管理页或桌面端登录，没有对应的 CLI 命令。页面须用带端口的回环地址打开，例如 `http://127.0.0.1:8848`；从其他机器访问请用 SSH 隧道。Docker 部署见[需要本机连接的功能](#需要本机连接的功能)。
- 仅限 `https://api.deepseek.com` 上的内置 DeepSeek 模型，主模型和复盘模型须支持图片。配置中写入 `"apiKeyEnv": "DEEPSEEK_PLATFORM_OAUTH"`，令牌与其他凭据保存在一起。
- **切换账号**可登录另一个账号。**退出登录**会清除本地令牌，并请 DeepSeek 撤销授权；如果页面提示撤销尚未确认，本机仍已退出。页面要求重新登录时，照做即可。

### GitHub Copilot、Grok 和 Kimi Code

在**模型与凭据**中选择相应的登录方式。**登录 GitHub Copilot 时，Pi 可能会在你的 GitHub 账号中启用更多模型。** 用可信设备打开验证链接，核对账号和申请的权限，输入或确认页面显示的设备码。不要分享设备码，也不要确认别人发来的码。保持管理页打开，登录完成后选择可用模型并保存。设备码过期后请重新发起登录。

也可用命令行等待授权，运行命令的机器不需要浏览器，也不用转发回调端口。登录 Grok 时把 `github-copilot` 换成 `xai`，登录 Kimi Code 时换成 `kimi-coding`：

```sh
npm run dev -- auth github-copilot login --config config.json
npm run dev -- auth github-copilot status --config config.json
```

等待期间按 Ctrl+C 取消。登录后，`status` 会列出账号可用的内置模型。登录本身不会切换模型。配置 `model`、`review.model` 或 `compaction.model` 时，任选下列一项，把示例 ID 换成 `status` 列出的模型 ID：

| 账号 | 模型配置示例 |
| --- | --- |
| GitHub Copilot | `{ "provider": "github-copilot", "id": "claude-sonnet-4.6", "apiKeyEnv": "GITHUB_COPILOT_OAUTH" }` |
| Grok | `{ "provider": "xai", "id": "grok-4.3", "apiKeyEnv": "XAI_OAUTH" }` |
| Kimi Code | `{ "provider": "kimi-coding", "id": "k3", "apiKeyEnv": "KIMI_CODE_OAUTH" }` |

这些保留名表示使用登录的账号，不用设置同名环境变量。只能使用对应服务商的内置模型，不要填写 API 密钥、自定义地址、接口协议、请求头或输入能力。若要按 **API 用量计费**，请在**自定义接口 → 其他在线服务**中单独选择 xAI 或 Kimi 的 API Key 方式。账号登录使用对应套餐和额度；订阅费用估算不是账单，实际用量和费用以服务商为准。

只有已登录的操作者能在管理页管理这些账号。请用凭据保险库保护 `credentials.oauth.json`。共用凭据目录的配置也共用登录状态。应用的凭据权限不包含这些令牌，应用、向量化和重排须另配凭据。**退出登录**或执行 `auth github-copilot logout` 可清除本地登录状态。如需撤销服务商端的授权，请到对应账号设置中移除授权。

### 自定义端点

自定义端点支持 `openai-completions`、`openai-responses`、`anthropic-messages`、Gemini 原生的 `google-generative-ai` 和 Gemini Interactions（`google-interactions`）。管理页的**自定义接口**会帮你填好字段。手写 `config.json` 时需要：

- `api`（上述格式之一）和 `baseUrl`
- `id`（模型 ID）和 `provider`（名称自定，默认 `openai`）
- `apiKeyEnv`：凭据名（默认 `MODEL_API_KEY`）
- `input`：必须包含 `"text"`，主模型和复盘模型还要包含 `"image"`
- `contextWindow` 和 `maxTokens`：正整数，`maxTokens` 不能大于窗口

如果 ID 能对应到内置目录中的模型（也可以用 `baseModel` 指定），就沿用该模型固有的设置，例如思考档位和图片限制；依赖网关行为的功能不会默认开启，你显式填写的字段优先。OpenAI 兼容网关的写法如下：

```json
"model": {
  "provider": "my-gateway",
  "id": "your-model-id",
  "api": "openai-completions",
  "baseUrl": "https://gateway.example/v1",
  "apiKeyEnv": "MODEL_API_KEY",
  "input": ["text", "image"],
  "contextWindow": 128000,
  "maxTokens": 8192
}
```

不需要密钥的本地服务（Ollama、LM Studio 或其他 OpenAI 兼容服务）使用保留凭据名 `QIUYUE_LOCAL_NO_AUTH`，它只能配合 `openai-completions`：

```json
"model": {
  "provider": "ollama-local",
  "id": "your-vision-model",
  "api": "openai-completions",
  "baseUrl": "http://127.0.0.1:11434/v1",
  "apiKeyEnv": "QIUYUE_LOCAL_NO_AUTH",
  "input": ["text", "image"],
  "contextWindow": 128000,
  "maxTokens": 8192
}
```

LM Studio 默认监听 `http://127.0.0.1:1234/v1`，**自定义接口 → 本地模型**会在这两个默认端口上查找服务。`contextWindow` 按服务实际提供的窗口填写，且须大于 `limits.outputReserveTokens` 与 `limits.contextSafetyTokens` 之和（默认 32768 + 2048），窗口较小时请调低输出预留。模型迟迟不返回首个数据时，调大 `limits.modelIdleTimeoutMs`。在 Docker 中，`127.0.0.1` 指容器自身，请填容器能访问到的宿主机地址。

使用内置 Gemini 模型时，只需把 `provider` 填为 `google`，ID 从 `npm run dev -- models google` 的结果中选，不填 `api`。Gemini 原生自定义端点的写法如下，ID 和 token 上限请换成实际模型的值：

```json
"model": {
  "provider": "gemini-gateway",
  "id": "your-gemini-model-id",
  "api": "google-generative-ai",
  "baseUrl": "https://generativelanguage.googleapis.com/v1beta",
  "apiKeyEnv": "GEMINI_API_KEY",
  "input": ["text", "image"],
  "contextWindow": 1048576,
  "maxTokens": 8192,
  "reasoning": true,
  "thinkingLevel": "low"
}
```

在凭据页或未加密的 `credentials.json` 中保存 `GEMINI_API_KEY`。`baseUrl` 须包含 API 版本（通常是 `/v1beta`）以及网关的路径前缀。请求用 `x-goog-api-key` 携带密钥，发往 `models/{id}:streamGenerateContent`；改用 `"api": "google-interactions"` 时发往 `<baseUrl>/interactions`。参见 Google 的 [API 参考](https://ai.google.dev/api)。`embedding` 和 `apps.drawing` 仍使用 OpenAI 兼容接口。

通常无需填写 `compat`。如果 `google-generative-ai` 网关使用模型别名，无法自动识别能力，可按接口要求设置 `thinkingConfig`（`"level"` 或 `"budget"`）和 `requiresToolCallId`，并根据网关是否支持严格工具 Schema 设置 `supportsStrictMode`。这些选项不适用于 `google-interactions`。

**检查模型。** 在模型页点**探测能力**，或运行 `npm run dev -- models probe [main|review|compaction] --config config.json`，会发送真实的测试请求，检查连通、图片理解、多轮工具回放、严格 Schema 等，并给出建议的 `compat` 设置，网页上可一键应用。要对比不同模型的行为，运行 `npm run dev -- models eval [main|review] --config config.json`。它用模拟对话和内存数据库实际调用所配置的模型（会产生费用），不向任何聊天平台发送消息。详见[行为基准](benchmark.zh.md)。

### 音频、视频与文档

模型能直接听音频、看视频或读 PDF 时，在 `input` 中声明：在 `"text"`、`"image"` 之外加上 `"audio"`、`"video"` 或 `"pdf"`（[ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)）。只有 `google-generative-ai`、`google-vertex` 和 `google-interactions` 支持，其他 API 这样配置会被拒绝。内置目录只标了 text 和 image，所以内置 Gemini 模型也要自己填写 `input`，它会替换目录中的列表。只声明在自己线路上验证过的能力，因为网关可能丢掉模型本身支持的内容。不具备该能力的模型（包括独立的复盘或压缩模型）在媒体的位置只会读到一行文字，例如 `(12s audio omitted: model does not support audio)`。

支持音频的模型会在观察中直接收到聊天应用的语音消息。视频、音频文件和 PDF 在消息行里带编号（如 `[video 0]`、`[file paper.pdf, document 0]`），数字生命用 `view_event_media` 打开（PDF 需在 `input` 中声明 `"pdf"`）。以文件形式发送的图片像普通图片一样能看到；超过 5 MB 的要用 `view_event_image` 按需查看，动图 GIF 和动态 WebP 会采样成多帧拼图，让模型看到动态过程。超过 `limits.contextTokens` 四分之一的文档会被拒绝。模型接收不了的音频和文档不会下载，上下文归档里只保存备注，不保存原始媒体。重启检查点可以在请求大小上限内暂时保留近期图片。

以下传输限额对所有应用一致。`limits.maxMedia`（默认 `4`）控制一次观察自动附带几条语音（`0` 表示全部按需播放）。超过 `limits.maxMediaBytes`（默认 `12000000`）或长于 `limits.maxMediaSeconds`（默认 `300`）的媒体不会整段下载。应用提供流地址的视频（如 B 站、小红书）在这两项限额内分段观看：每段注明结束时间，`view_event_media` 带上 `from` 即可接着看。分段由常驻进程 `PATH` 中的 `ffmpeg` 不重新编码剪切；没有 `ffmpeg` 时，只能观看整段放得下的视频。不支持视频的模型（例如只看图的复盘模型）改看静帧：每段最多 `limits.maxVideoStills` 张（默认 `16`，`0` 表示不提供），间隔至少 3 秒，总量不超过 `limits.contextTokens` 的四分之一，没有动态和声音。

各聊天应用的附件阅读工具、链接刷新规则和平台权限见各自的指南：[Discord](../packages/discord/README.zh.md)、[Telegram](../packages/telegram/README.zh.md)、[QQ 机器人](../packages/qq-bot/README.zh.md)。

### 按需加载工具

不常用的原生操作只在指令里列出名称，模型用 `find_tools` 请求后才声明（[ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)），你的允许和拒绝规则照常生效。默认开启（`model.deferredTools: "auto"`）。设为 `never` 会在开头声明全部工具，设为 `in-place-only` 则只在能保留缓存前缀、在对话中途增加工具的线路上按需加载。

自定义网关支持时，在 `compat` 中启用 `supportsMidConvoSystemMessages`，再按接口加一项：`supportsMidConvoToolChanges`（Anthropic Messages）、`supportsAdditionalTools`（Responses）或 `supportsMidConvoToolAdditions`（Chat Completions）。支持客户端工具搜索的 Responses 网关也可用 `supportsToolSearch` 代替 `supportsAdditionalTools`，但 ChatGPT 订阅登录不支持这种替代方式。`google-interactions` 不需要声明。工具很多时，参阅[输入预算与按需加载](apps.zh.md#输入预算与按需加载)。

### 继承与压缩

不设 `review.model` 时，复盘使用主模型。不设 `compaction.model` 时，各个上下文用自己的模型生成摘要；设置后两者都由它压缩。省略某项表示沿用，空的模型对象或 `null` 无效。独立配置的模型不会借用其他模型的字段，请求失败也不会自动换模型。

复盘可以单独设置 `review.limits.contextTokens` 和 `review.limits.outputReserveTokens`。`compaction.contextTokens` 限制摘要请求的窗口，`compaction.summaryMaxTokens` 限制保存下来的摘要长度，摘要必须放得回原上下文。摘要默认不开启额外推理，只有独立的压缩模型设置了 `thinkingLevel` 才会开启。按预算分配推理的 Anthropic 模型需要超过 1,024 token 的输出空间。`validate` 会列出各项使用的模型、缺少的凭据和不足的预算。

主思考上下文超过输入预算的 `compaction.idleRatio`（85%）、思考空闲满 `compaction.idleAfterMs`（30 秒）且没有待处理事件时，在后台压缩。期间新消息照常用现有上下文回复，只有超过完整预算时才等摘要完成。

默认（`compaction.strategy: "auto"`）下，使用 ChatGPT 订阅的 `openai/gpt-6.3-astra` 且未单独指定压缩模型时，走 Responses API 的原生压缩，其余情况用文本摘要。在**模型与凭据 → 上下文压缩 → 主会话压缩方式**中选择**文本摘要**可关闭原生压缩。更换模型、接口或账号后，摘要模型会根据本地归档重建历史（计入调用限额），新的服务商会收到这些内容。如果摘要模型拒绝处理旧历史，思考会带着一段简短说明和归档引用继续进行，原始记录和长期记忆仍然保留。实际使用的压缩方式和回退原因记录在 `context_compacted` 追踪条目中。

修改 `model` 或 `api` 后重启即可：现有工作上下文会交给新模型继续使用，新模型窗口较小时会先压缩。只有生效的指令（人设、行为偏好或完整模板、虚构开关、应用使用说明）、接入的账号或工具集发生变化时，才会开启新的工作上下文。无论哪种情况，长期记忆和持续状态都会保留。

**管理 → 用量与费用 → 按用途分布**分别统计主思考、记忆复盘和上下文压缩。每次尝试（含重试）都计入每日调用上限。缺少的用量或单价显示为未知，并不代表免费。

### 图像生成 (`apps.drawing`)

开启后，数字生命可以用 `imagen` 生成和修改图片，也可以参考作品库或聊天里的图片。将 `apps.drawing.enabled` 设为 `true`，把 `apps.drawing.settings.baseUrl` 和 `apps.drawing.settings.model` 指向 OpenAI 兼容的 `/images/generations` 与 `/images/edits` 接口，在 `apps.drawing.tokenEnv` 中填写密钥的凭据名（默认 `MODEL_API_KEY`）。生成一张图要半分钟以上，完成后作为一条观察交给数字生命；超过 `settings.timeoutMs` 则放弃。图片保存在作品库中，不随聊天记录过期清理。修改后执行 `apps reload drawing` 生效。画图次数没有上限，请留意接口额度。全部设置见[应用与账号说明](apps.zh.md#内置预装应用)。

<a id="记忆调度与策略"></a>

## 记忆

### 原始记录保留多久

`memory.retentionDays`（默认 `90`）决定原始记录保留多少天，可以在 `config.json` 或**运行配置 → 高级调优 → 上下文与记忆预算**中修改。未暂停时，常驻进程每小时清理一次超期记录：已处理和已忽略的事件（聊天消息及其他观察）、思考记录、诊断追踪、模型调用记录，以及已完成或取消的计划和事项。长期记忆、作品库图片、仍被记忆或未了事项引用的事件、结果尚未确认的行动所依据的事件，以及尚未处理或已搁置的事件会保留。清掉的记录会从数据库中删除，需要长期存档时，请先调大天数或做一次[备份](#生命快照备份与离线恢复)。调小天数后，重启即按新值清理。

### 记忆如何淡忘

普通经历的初始半衰期默认为 14 天。琐事淡忘得更快，重要时刻和长期印象记得更久。回忆时可能只想起大意或一条线索，具体的提示也能唤起一条原本沉寂的记忆，主动查阅仍能看到完整内容。自动展示本身不会强化记忆。主动查阅后写进新记忆，或由新的经历印证，记忆会保持得更久。

**淡化**让一条记忆更少被想起，**停用**让它退出日常使用，**恢复**重新启用已停用的条目，**修正**会创建新版本。历史、原消息、承诺、画作和应用文件仍按各自规则保留，秋月也可能重新认识同一件事。

### 调整记忆曲线（`memory.fading`）

打开**运行配置 → 高级调优 → 记忆曲线**，或在 `config.json` 中只填写要调整的参数。例如在已有的 `memory` 对象内加入 `"fading": { "normalHalfLifeDays": 30 }`，普通经历的初始半衰期就调到 30 天。省略的参数沿用默认值。重启常驻进程后生效，记忆详情和离线回放按已保存的配置计算。

半衰期、强化权重、回忆阈值和排序权重的默认值与取值范围见[配置参考](configuration.zh.md#memoryfading)。

初始半衰期的调整只影响尚未强化的记忆。已强化的记忆保留积累的半衰期，计算时受当前上限约束。强化权重和手动淡化比例只影响后续操作。调整曲线不会改写历史记录，也不改变[原始记录保留天数](#原始记录保留多久)。

### 语义记忆 (`embedding`)

不启用向量检索时，思考不会自动想起记忆，主动调用 `recall` 仍能按词语搜索（支持中文分词）。要按语义回忆，将 `embedding.enabled` 设为 `true`，并把 `baseUrl` 和 `model` 指向 OpenAI 兼容的 embeddings 接口，可在**模型与凭据 → 向量检索**或 `config.json` 中设置；凭据名 `apiKeyEnv` 默认为 `MODEL_API_KEY`。保存后重启常驻进程。自动回忆会综合语义相似度、淡忘程度、当前会话与参与者，以及短时间（45 秒）内连续发来的消息。

- 按所用模型分别校准自动回忆的 `threshold` 和主动检索的 `searchThreshold`。
- 在 `selfNames` 中列出别人对数字生命的称呼，免得一条消息只因提到它，就匹配上所有提到它的记忆。
- 仅在模型支持指定输出维度时填写 `dimensions`。修改或清空后，下次启动会重建索引，请先用**测试**核对返回的维度。
- 更换嵌入模型会清除不兼容的向量，并重建活跃记忆的索引。`recall` 指定 `historical: true` 时还会搜索历史版本，并可能从新到旧向嵌入服务发送缺少向量的历史正文，每次最多 4 批、每批 10 行，历史较多时要搜索多次才能覆盖全部。没有向量的历史版本仍可按文字搜索。

**自动回忆精排。** 将 `embedding.rerank.enabled` 设为 `true` 并填写 `model`；如果用另一个 OpenAI 兼容聊天接口，同时填 `baseUrl` 与 `apiKeyEnv`，否则沿用 `embedding` 的设置。该接口会收到近期聊天上下文和候选记忆片段；开启 `generateDescriptions` 后，后台还会把记忆正文发给它，补写缺少的摘要。保存后，两种重排都可以点**测试已保存配置**，用两条虚构记忆检查。

- `disableThinking`（默认 `true`）时发送 `enable_thinking: false`，在 `api.deepseek.com` 上发送 `thinking: { "type": "disabled" }`。网关需要另一种字段时，将 `thinkingFormat` 设为 `"thinking"` 或 `"enable_thinking"`。网关只透传指定字段时，在 `allowed_openai_params` 中列出，例如 `["thinking"]`。
- 设置 `timeoutMs` 时，对比追踪记录中 `recall_reranked` 的耗时 `latencyMs` 与 `stage` 为 `rerank` 的 `recall_error` 超时频率。超时后改用向量检索结果。

**主动回忆重排。** 启用 Embedding 后添加 `embedding.searchRerank`：设置 `enabled: true`、完整接口地址 `url`（例如 `https://rerank.example/v1/rerank`）、`model` 和单独的 `apiKeyEnv`（不会从 `embedding` 继承），然后重启。`api: "flat"`（默认）时，请求的 `query`、`documents` 和响应的 `results` 都在顶层；`"nested"` 时，查询和文档放在 `input` 下，选项放在 `parameters` 下，从 `output.results` 读取结果。用 `recall` 按文本检索且至少命中两条时，接口会收到查询词、当地日期和最多 `memory.recallLimit` 条结果（含日期、类型、人物、标题、摘要和最多 600 字正文），只调整顺序。出错或超时（`timeoutMs` 默认 `2000`）时沿用本地顺序。按 ID 或范围读取不经过重排。追踪记录中记为 `search_reranked`。即使已有向量缓存，`replay` 也会调用已开启的重排服务。

### 查阅记忆与回看旧经历

数字生命用 `recall` 自己查记忆；你可以在**记忆**页查看，或用 `memory search` 和 `memory show`。已处理的实质性事件累计到 `memory.reflectionEveryEvents`（默认 `100`）条，或有未读聊天超过 `memory.reflectionMaxHours`（默认 `24` 小时）时开始记忆复盘。复盘按每个会话最多回看 7 天，暂停期间的内容也不会漏掉。复盘时，数字生命会回顾值得记住的人和事、可能的误解和未兑现的承诺，并自行判断是否调整相处方式。

`memory.revisitBatch`（默认 `4`，`0` 关闭）控制一次回看几段旧经历。复盘中断或回看没读完时任务保留，十分钟后再试；已经写入的内容仍然有效。

### 跨账号认人

数字生命可以用 `link_person` 关联两个它见过参与互动的账号，认错时用 `unlink_person` 纠正。只在消息里被提到的昵称或账号 ID 不算见过。关联后，印象和记忆检索立即互通。同一个人出现在群里，也不代表可以公开私聊内容。

在**记忆 → 人物与印象**打开人物详情，可以看到直接和传递关联；也可以运行 `npm start -- person list` 查看账号对和分组。要解除直接关联，点**解除关联**，或执行 `npm start -- person unlink <refA> <refB>`。如果两个账号还能通过其他关联连通，它们仍共享印象；最后一条路径断开后，各自独立，原有记忆不变。

### 回放记忆

`replay` 回放过去的时刻，看当时的思考能看到哪些记忆：用那一刻持有的记忆，跑思考现在的代码。它只读数据库，可以与常驻进程同时运行；只对样本里的消息做 embedding，并把向量存到 `<样本文件>.vectors.json`。

```sh
npm start -- replay data/eval/cases.json --config config.json
```

样本文件是一个 JSON 数组，和私有数据放在一起。每个样本有 `id`；`triggers`，那次思考看到的事件 ID；`gold`，写下了这一刻所需内容的记忆 ID（任一版本均可），当时没有任何记忆写下它时留空。`query` 是主动回忆时会用的查询，`did` 是数字生命当时的实际表现（`used`、`missed`、`wrong`），`where` 和 `note` 供标注者自己使用。把一条记忆写进 `gold` 前先读一遍：引用了某条事件，不等于写下了那里发生的事。

每个样本的结果是 `supplied`（作为个人发展随思考提供）、`recalled`（自己想起）、`listed`（标题随思考列出，读一次即可）、`findable`（只有主动回忆能找到）、`missed`（持有但两者都够不着）或 `unrecorded`（没有记下）。报告只含 ID、计数、相似度和名次，不含记忆或消息的内容。

## 自主生活与限额

### 自主生活 (`life`)

在**管理 → 运行总览**开关自主生活，也可以用 `life on` 和 `life off`。新资料库默认开启，`life.enabled` 只决定这个初始状态。**运行配置 → 自主生活**可设置是否允许虚构日常、聊天安静时是否提供空闲时间，以及每天最多提供几次（默认 8 次）。具体时间由程序按 `life.freeTime` 中的安静时长和间隔安排。

每天第一次因自主生活醒来时，TA 会看到日期、星期、节日提示和 48 小时内到期的承诺，可以粗略安排两三件事。最近几天的计划能帮它察觉机械重复。何时写日记由它自己决定。虚构的经历和随笔会打上标记，可在记忆页筛选。

TA 在 `schedule_activity` 中设置 `rest: true`，就会暂缓空闲唤醒和未点名的群聊。可选的 `watch` 能指定人物、会话或关键词，匹配时提前醒来，并读到休息期间错过的消息（[ADR-0016](adr/0016-hold-group-chat-while-resting.md)）。

在群聊、频道或话题里被 @、引用回复、戳一戳或触发 `watch` 后，TA 可以继续听大家聊，不用每句都点名。想继续睡时，可以单独调用 `resume_rest`，也可以在道晚安的同时调用。否则某个会话连续五分钟没有它参与，该会话就重新安静下来。原定起床时间和 `watch` 条件不变。想提前起床时，用 `finish_activity` 结束休息计划。

`life.calendarMarkers` 控制当天第一次生活唤醒的节日提示，与界面语言无关：`default` 和 `cn` 包含国际节日和中国节日，`international` 只保留国际节日，`none` 不提示。日期和星期仍按 `timeZone`。

### 限额 (`limits`)

在 `limits` 下或**运行配置 → 高级调优 → 节奏与限额**中设置。默认不限制每日调用次数、每小时行动次数和整轮思考时长。全部键和默认值见[配置参考](configuration.zh.md)。达到限额时：

- `modelCallsPerDay`：思考停到 `timeZone` 时区的次日零点，上下文压缩和记忆复盘的调用也计入。消息照常接收，排队等待。
- `actionsPerHour`：一小时内超出的对外行动会被拒绝，并告知数字生命。
- `runTimeoutMs`：停止当前调用。已完成的步骤和行动回执保留，只有还没处理的消息会重新交给下一轮。复盘会保留阅读进度和已保存的记忆。
- `modelIdleTimeoutMs`（2 分钟）：从等待首个数据开始计时，含服务方重试的时间，每收到一段数据就重新计时，因此持续输出的回答不会被它打断。无数据超时后，`maxRetries` 和 `compaction.retries` 都不会重试。
- `toolTimeoutMs`（每次应用工具调用 5 分钟，包含它调用其他应用的时间）：思考继续进行。已发出但未确认的行动记为结果未知，收到回执或人工核实后更新，重试前请先核实。后台画图不受影响。
- `maxTurnsPerRun`（16）：每轮思考或复盘分别计数，重试和前台摘要也占次数。思考到最后一次调用时，如果还有空间，会提醒数字生命想回复就现在发；这次调用的工具照常执行，回执保留。

聊天安静满 `debounceMs` 后开始思考，最长只等 `maxDelayMs`。把 `groupDebounceMs` 和 `groupMaxDelayMs` 调大（如 `8000` 和 `20000`），可以合并未点名的群聊闲聊，私聊和点名消息仍然回得快。

### 会话策略 (`policies`)

可选的 `policies` 按会话限制思考和对外动作，消息照常接收（[ADR-0011](adr/0011-perceive-all-snowluma-push-events.md)、[ADR-0030](adr/0030-conversation-action-policies-and-ignored-actors.md)）：

- `policies.conversations` 把会话标识、四段通配符（如 `qq:123:group:*`）、会话类型（`group`、`private`、`channel`、`thread`）或 `*` 设为 `"normal"`、`"addressed-only"` 或 `"observe-only"`，最具体的规则优先。受限会话的消息照常接收和保存；未点名的消息不唤醒思考，`observe-only` 会话中的对外社交动作会被拒绝，并给出策略提示。
- `policies.ignoredActors` 列出人物标识，例如刷屏机器人 `"qq:user:2854196310"`。其消息只保存，不唤醒思考。

## 人设与系统提示词

`persona.md` 描述数字生命的身份、世界观、性格和初始偏好，可在**人格与提示词 → 核心人格**中编辑，也可以用文本编辑器。示例人设（[中文](../persona.example.zh.md) · [English](../persona.example.md)）是可以直接删改的完整角色，其中的偏好只是起点，会随经历发展。各平台的使用说明由应用自带，不必写进人设。

在**人格与提示词 → 行为偏好**中描述你希望它怎样参与聊天。保存后写入 `systemPolicyFile`，取代[默认行为偏好](../src/prompts/kernel/policy.default.md)；[内核协议](../src/prompts/kernel/protocol.md)仍随程序更新。手动编写时，请使用独立的非空 UTF-8 文件，放在应用数据目录之外，与人设、凭据、数据库和完整模板分开。

配置了 `systemPromptFile`（完整模板）时以它为准，网页只读展示。点**停用完整模板**会恢复已有的行为偏好或默认偏好，模板文件保留在磁盘上。两个文件都配置时都须可读。手工维护的模板要保留 `{{persona}}` 和独占一行的 `<!-- current-context -->`。凭据文件即使改名或另做链接，也不能用作人设、偏好或模板。

重启常驻进程后生效。生效的指令一旦变化，就开启新的工作上下文，长期记忆保留。

### 预设模板与角色卡

**人格与提示词 → 核心人格**页上的按钮可以载入或导出角色：

- **预设模板**：预览内置角色，中英文各一套。
- **导入角色卡**：支持 PNG、JSON、CHARX 和 `.qiuyue-persona.json`，最大 10 MiB。**适配平等聊天**把 `{{char}}` 和 `{{user}}` 换成角色名和「对方」，并去掉示例里的 `*动作旁白*`。**加入世界书摘要**把已启用的世界观条目作为静态文本加入。开场白、问候语，以及角色卡自带的系统提示词和脚本会被略去，对话框会说明移除了什么。
- **导出角色包**：把已保存的人设导出为 JSON 或领养卡（PNG），不包含记忆和历史。内容里有凭据或账号 ID 时拒绝导出。

模板和导入只是填进编辑器：点**载入编辑器**，检查内容后再点**检查并保存…**。显示名不会自动改，需在运行配置中设置。

## 应用

内置应用有五个（`drawing`、`gallery`、`web-reader`、`web-search`、`workspace`），其他应用从**应用 → 应用市场**或用 `apps install` 安装，在应用页或 `config.json` 的 `apps` 下配置。配置、工具命名、权限和 App SDK 开发见[应用与账号说明](apps.zh.md)；B 站、小红书、RSS、YouTube、音乐和语音合成见[外部线上生活](online-life.zh.md)。聊天和桥接应用另有指南：[本地对话](../packages/local-chat/README.zh.md)、[Discord](../packages/discord/README.zh.md)、[Telegram](../packages/telegram/README.zh.md)、[QQ 机器人](../packages/qq-bot/README.zh.md)、[MCP 桥接](../packages/mcp-bridge/README.zh.md)。

## 终端管理

命令统一写作 `npm start -- <命令> --config config.json`，需要先 `npm run build`。`node dist/cli.js <命令>` 效果相同；`npm run dev -- <命令>` 直接运行源码，不用构建；链接过构建产物（`npm link`）后可以直接用 `qiuyue <命令>`。`npm start -- help` 列出全部命令。

| 命令 | 用途 |
| --- | --- |
| `run` / `webui` / `tui` | 启动常驻进程、[管理网页](#管理网页)或[实时界面](#实时界面) |
| `validate` | 离线检查配置、应用、模型与凭据 |
| `status` / `logs` / `health` | 查看持续状态、实时或历史日志，以及运行、记忆与应用健康情况 |
| `pause` / `resume` · `life on` / `life off` | 暂停或恢复思考 · 开关自主生活 |
| `tasks [list]` / `tasks cancel <thought\|review\|compaction>` | 查看内核任务、队列、休息状态和应用任务，或取消进行中的任务 |
| `actions unknown` / `actions show <ID>` | 列出未确认行动或查看单条回执。健康报告只给数量，仅缺回执不会把实例判为异常。 |
| `actions resolve <ID> --status <success\|failed>` | 记录已核实的结果，不会重发。可附原因码和备注。无法确认时保持原状。 |
| `events quarantined` · `events retry <ID>` / `events dismiss <ID>` | 查看已搁置的消息（脱敏预览）· 重试或忽略某一条 |
| `apps list` / `apps status` / `apps jobs` · `apps reload [ID\|all]` | 查看应用实例、待生效的修改和后台任务 · 在思考间隙热重载 |
| `apps install <来源...>` / `apps upgrade [ID\|all]` / `apps remove <ID>` | 从官方包 ID、目录、`.tgz` 压缩包或 Git 地址安装；升级；卸载代码并保留 `data/apps/` 和历史记录 |
| `apps packages` | 查看已安装应用包（含完整性校验）和可安装的官方包 |
| `auth openai login\|status\|logout` | [ChatGPT 登录](#使用-chatgpt-登录) |
| `auth <github-copilot\|xai\|kimi-coding> login\|status\|logout` | [设备码登录](#github-copilotgrok-和-kimi-code) |
| `models [provider]` · `models probe` / `models eval` | 列出内置模型 · [检查模型](#自定义端点) |
| `memory search <查询>` / `memory show <ID>` | 搜索记忆和笔记，或查看某条及其来源 |
| `memory weaken\|retire\|restore <ID...>` · `memory correct <ID> <内容>` | [管理记忆](#记忆如何淡忘) |
| `person link\|unlink\|list` | [关联同一人的账号](#跨账号认人) |
| `replay <cases.json>` | [回放记忆](#回放记忆) |
| `backup` / `backup inspect` / `restore` | [备份、校验与恢复](#生命快照备份与离线恢复) |
| `vault status\|export\|import\|enable\|switch` | [凭据库](#凭据库) |
| `service install\|status\|uninstall` | [Linux 无人值守启动](#linux-无人值守启动) |

修改核心配置或需重启的应用（`qq-bot`、`telegram`、`discord`）后，需重启常驻进程。

### 在 Docker 中运行命令

在镜像里用 `node dist/cli.js` 运行命令，配置文件是 `/data/config.json`：

```sh
# 一键安装
docker exec qiuyue node dist/cli.js health --config /data/config.json
# Docker Compose
docker compose exec qiuyue-daemon node dist/cli.js health --config /data/config.json
```

需要输入内容的命令（例如 ChatGPT 登录），`docker exec` 要加 `-it`。`restore` 要求常驻进程已停止。Compose 部署先停服务，再用一次性容器执行，先带 `--dry-run` 预览，确认后换成 `--yes`：

```sh
docker compose stop qiuyue-webui qiuyue-daemon
docker compose run --rm --no-deps qiuyue-daemon restore /data/data/backups/<快照目录> --dry-run --config /data/config.json
docker compose run --rm --no-deps qiuyue-daemon restore /data/data/backups/<快照目录> --yes --config /data/config.json
docker compose up -d
```

一键安装请改在**管理 → 备份与恢复**中恢复。

### 实时界面

```sh
npm start -- tui --config config.json
```

退出实时界面不会停止常驻进程。界面以交流为主：收到的消息和对外行动在一轮结束后仍然可见，工具过程与模型输出按需展开。模型输出标明「未发送到聊天」，消息行动分别显示已发送、等待远端回执、失败或结果未知。长正文默认预览八行。顶部显示连接与暂停状态，底部显示当前步骤和上下文用量。已收到但还没交给模型的事件单独列出。超过两分钟没有新输出会提示「等待较久」，这不代表确认卡住。

用 `Alt↑↓` 选择记录、`Tab` 展开详情，或用 `/details` 查看完整记录和流式进度；`/filter errors` 查看失败和结果未知的记录，`/filter all` 清除筛选。输入 `/` 浏览命令，`↑↓` 选择、`Tab` 补全、回车执行。`Esc` 关闭候选列表、状态或帮助，并保留输入。`/status` 查看调用与行动次数。

`logs --follow` 以逐行 JSON 输出同样的事件，其中包括阶段变化（`kind: "embodiment"`：`idle`、`thinking`、`acting`、`resting`、`paused`、`reviewing`），供其他客户端使用。

## 管理网页

```sh
npm start -- webui --config config.json
```

管理网页独立于常驻进程运行，从不执行外部应用代码（[ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)）。常驻进程重启时网页不断开，配置出错时也能打开网页修复。顶栏是日常页面：**此刻**、**对话**、**生活记录**、**作品**、**记忆**和**应用**。**管理**中有**运行总览**、**模型与凭据**、**人格与提示词**、**运行配置**、**用量与费用**、**诊断与评测**和**备份与恢复**。聊天消息属于社交请求，暂停和恢复思考请用**管理 → 运行总览**（[ADR-0003](adr/0003-separate-runtime-control-from-social-requests.md)）。

- **访问：** 监听 `webui.host`:`webui.port`（默认 `127.0.0.1:8848`）。从其他机器访问请用 SSH 隧道，例如 `ssh -L 8848:127.0.0.1:8848 <服务器>`。登录框里填 `webui.tokenEnv` 所指凭据（默认 `WEBUI_TOKEN`）的值，不是凭据名。没有配置令牌时，每次启动会在终端或服务日志中打印临时令牌。URL 查询参数中的令牌不能用于登录。桌面版自动登录。
- **记忆 → 习惯与惯例**列出个人习惯和共同做法。选择会话后先显示该会话的条目；下方的**全局**条目默认折叠，搜索匹配时展开。**查看当时的生活记录**可回看形成或修订的经过。已停用的条目在**全部记忆 → 历史**中恢复。
- **运行配置：** 支持按名称或字段名搜索。时长可用毫秒、秒、分钟或小时填写。原始 JSON 先应用到草稿，检查后再保存。文件被别处改过时，可以保留草稿对照，或放弃后加载最新版本。
- **用量与费用**展示今天（按配置时区）、24 小时、7 天或 30 天的用量。**诊断与评测**查看应用健康、内核任务（可取消思考、复盘或压缩）、未确认行动和已搁置消息。其中**行为评测**运行主思考或记忆复盘用例，**选择模型与配置**可以换模型试跑，不改已保存的分配。评测会用模拟对话实际调用模型。评测历史和回放草稿保存在 `data/webui/eval-history.json` 和 `data/webui/replay-drafts.json`。
- **保存：** 每次保存都按常驻进程的加载方式校验配置；读取后被别处改过的文件会拒绝保存；配置、人设和行为偏好的旧版本保存在 `data/webui/history`。凭据不保存旧值，只记录最近 100 次变更的名称、时间和操作。支持热重载的应用在**应用 → 应用与账号**点**热重载**生效；`qq-bot`、`telegram`、`discord` 和核心设置要重启常驻进程。保存前留意对工作上下文的影响。
- **行为偏好**可以预览最终提示词，已知密钥会打码。首次保存通常在配置旁创建 `system-policy.md`，已有同名文件时保留原文件不动。
- **重启：** 把 `webui.service` 设为常驻进程的 systemd 用户服务名（例如 `qiuyue-digital-life.service`），就能在网页上启动、停止和重启。重启可以等到没有思考和记忆复盘时执行。
- **日志：** **管理 → 运行总览 → 日志与追踪 → 查看原始日志**显示最近 300 行日志和 80 条追踪记录，敏感字段已脱敏。桌面版和 `webui --managed` 把常驻进程输出写入数据库旁的 `runtime.log`。自行启动时请重定向到该文件，例如 `npm start -- run --config config.json >> data/runtime.log 2>&1`。追踪记录来自数据库，日志文件为空时也能看到。
- **凭据：** 网页会找出模型、embedding、管理网页和各应用实例用到的凭据名，显示掩码和来源。来自环境变量的值只读，新值只写入 `credentialsFile`。连接测试读取最新文件。应用的凭据改动后，热重载该应用即可；核心凭据和不支持热重载的应用要重启常驻进程，网页登录令牌要重启管理网页。
- **供应商：** 供应商端点保存在 `data/webui/providers.json`。选用某个供应商时，会把地址、API 和凭据名复制到当前模型、`embedding` 或 `apps.drawing`。常驻进程只读 `config.json`。
- **外观：** 右上角的**外观**可选主题、强调色和浅色或深色模式，设置保存在当前浏览器。

### 需要本机连接的功能

扫码添加机器人、**自检**、**发测试消息**、DeepSeek 登录和 DeepSeek 余额查询只接受回环连接：在同一台机器上用 `127.0.0.1`、`localhost` 或 `[::1]` 打开页面，或通过 SSH 隧道访问。经由其他主机名的反向代理会被拒绝。

**Docker 部署：** 经由发布端口的连接，在容器看来是从它的网络网关发来的。一键安装和 Compose 文件只把管理页发布到宿主机的 `127.0.0.1`，并设置 `QIUYUE_PUBLISHED_ON_LOOPBACK=1`，这些功能因此也接受网关这一个地址。仍按上面的方式在宿主机上或通过 SSH 隧道打开页面；登录令牌照常需要。旧版安装脚本或 Compose 文件创建的容器没有这项设置，请按[升级指南](upgrading.zh.md)换成新的。

**只要端口还发布在别的地址上（`-p 8848:8848`、`0.0.0.0`、局域网或 VPN 地址），就绝不要设置 `QIUYUE_PUBLISHED_ON_LOOPBACK`。** 容器使用 host、macvlan 或 ipvlan 网络，或宿主机把其他机器路由进容器网络时，同样不要设置。否则这些连接可能被当作本机。

这套做法在 Linux 的 Docker Engine 29 上试过，同一网络上的另一个容器会被拒绝。其他环境：

- **28.0.0 之前的 Docker Engine：** 同一网段的机器[能访问发布到 `127.0.0.1` 的端口](https://docs.docker.com/engine/network/port-publishing/)，请升级。
- **Docker Desktop：** Docker 文档没有说明容器看到的发布端口来源地址，这些功能可能仍被拒绝。其中的容器可以通过 `host.docker.internal` [访问宿主机上的服务](https://docs.docker.com/desktop/features/networking/networking-how-tos/)，能否访问到这个端口，我们不确定；如果能，这些容器会被当作本机。
- **Rootless Docker：** [默认不传递客户端地址](https://docs.docker.com/engine/security/rootless/troubleshoot/)，区分本机和远程只靠 `127.0.0.1` 这条发布规则。未试过。
- **Podman：** 未试过，这些功能可能仍被拒绝。默认的 rootless 模式下，容器[照搬宿主机的路由](https://docs.podman.io/en/latest/markdown/podman-run.1.html)，它的网关就是你的路由器。Podman 6 之前的 bridge 网络默认[彼此不隔离](https://docs.podman.io/en/latest/markdown/podman-network-create.1.html)，另一个网络上的容器可能从网关地址连进来，被当作本机。

这些功能被拒绝时，请手动填写 AppID 和 AppSecret 或机器人令牌，在**应用**页查看账号状态，再直接在聊天里发消息测试。DeepSeek 请用 API Key。

### 接入机器人账号

- **QQ 机器人：** 在**应用 → 应用市场**的 QQ 机器人卡片上（或添加实例对话框中）点**扫码接入**，用手机 QQ 扫码。机器人按默认设置（WebSocket）保存，AppSecret 存为 `QQ_BOT_SECRET_<AppID>`。二维码 5 分钟后过期。重启常驻进程后连接。
- **Discord 和 Telegram：** 填写令牌时点**自检**，不保存即可检查，包括 Discord 的消息内容权限和 Telegram 的群隐私模式。然后填频道 ID 或 chat_id，点**发测试消息**，向该处发送一条固定的测试文字。暂停期间无法发送。

手动配置见[应用包指南](#应用)。

### 私聊

在**对话**中打开置顶的本地私聊。它使用第一个已启用的本地对话实例和默认发言人，托盘的**迷你聊天**和已配对浏览器用同一身份。可以翻看最近 200 条可见消息，收发文字和图片，查看画作，播放语音。暂停时可以留言，离线时只能看已保存的记录。

- 在主窗口的**桌面陪伴与提醒**或浏览器的**消息提醒**中开启**私信提醒**。只提醒默认私聊的新回复，不显示姓名和正文。重新打开页面后需再次开启。
- **作品 → 共同作品**展示确认分享到该私聊的画作，并附上它引用的照片、旧作和对话（最多 24 件，每件 12 个片段）。缺失或无法核实的来源会略过。
- **生活记录 → 近七天**回顾近期活动、查看离开期间的摘要或生成分享卡。

#### 连接自己的另一个浏览器

已配对的浏览器可以查看默认私聊和共同作品，并以你的身份发言。只连接自己的可信设备。

1. 在**应用 → 应用与账号**中，点默认本地对话卡片上的**浏览器配对**，输入设备名称，生成一次性连接码。连接码 5 分钟内有效，新码会替换旧码。
2. 在未登录管理工作台的独立浏览器环境中打开 `/chat`，输入连接码。服务默认只监听本机；另一台设备需先建立安全隧道，用转发后的地址访问。请勿把管理网页暴露到公网。
3. 在私聊窗口断开，或到**浏览器配对**撤销授权。最多同时连接 8 个浏览器，授权最长 24 小时。重启管理服务或恢复快照会清除授权，默认私聊或身份切换后需重新连接。在该浏览器单独登录管理网页，会授予管理权限。

#### 配置群聊参与

在**应用 → 应用与账号**中，点聊天账号所在行的**群聊参与**查看它的会话。要查看所有账号，或在接入账号前设置策略，点**应用**页顶部的**群聊参与**，也可以从**运行配置 → 会话策略与过滤**进入。

选择最近的群、频道或话题，或填入应用提供的会话标识。示意聊天只在本地显示。检查规则并确认保存，按页面提示让它生效，再到平台上把账号拉进群。三种方式都会接收并保存消息，所选模型可能在远端处理这些消息。**被点名时才唤醒**仍允许主动发言；要阻止对外发言，请选**只看，不发言**。详见[会话策略](#会话策略-policies)。

### 模型计费单价

打开**用量与费用 → 计费单价**，点**自动补齐单价**补齐当前时间范围内缺价的模型，或为单个模型点**获取单价**。网页先读取供应商 `/models` 列表中的 OpenRouter `pricing` 或 LiteLLM `model_info` 单价，没有时匿名下载 [OpenRouter 目录](https://openrouter.ai/docs/guides/overview/models)，在本地匹配模型 ID。

这些美元基础价可能与实际账单不同。缺少缓存读或缓存写单价时填 0，可以手动修改。覆盖已有单价前会请你确认。核对每百万 token 的价格后点**保存单价**，更新本地估算。其他币种需手动填写。

### 作品库

顶栏的**作品**存放生成的图片，支持搜索、按日期/来源/标签筛选、收藏、归档、下载和删除。图片一生成就连同来历保存下来，无论是否分享出去。归档可以撤销；删除会永久清除原图、缩略图和搜索索引，只保留删除记录。常驻进程停止时仍可浏览和下载，修改需要常驻进程和 `gallery` 应用运行。只显示目录里登记的作品，不会导入散落的图片文件。

数字生命用 `search_drawings` 查找、`view_drawing` 看图、`update_drawing` 整理（`reference: true` 标记可复用的设定图或风格参考），并能把保存的 `drawing:<uuid>` 附到任何接受图片的应用工具上。语义搜索使用向量接口，不可用时回退为关键词搜索。`gallery` 默认开启，`drawing` 关闭时仍可使用；`apps.gallery: false` 停用它的工具和索引，不删除作品。除非设置了 `apps.gallery.settings.dir`，它和画图共用同一目录；修改后执行 `apps reload gallery`。

## 诊断与排障

### 排障步骤

1. 运行 `validate`，在不启动任何服务的情况下检查配置、应用、模型与凭据。配置有错时管理网页仍可打开，便于修复。
2. 运行 `health`，或打开**管理 → 诊断与评测**，[按结果处理](#如何看健康诊断)。
3. 查日志：**管理 → 运行总览 → 日志与追踪 → 查看原始日志**、`logs --follow`，Compose 部署还可用 `docker compose logs qiuyue-daemon`。
4. 模型出错时，在**模型与凭据**中点**发送测试请求**或**探测能力**，或运行 `models probe`。
5. 反馈问题时，点**管理 → 运行总览 → 复制脱敏诊断**，把结果贴进 Issue。内容包括程序、操作系统和 Node 版本、服务状态、配置是否有效、主模型的供应商和 ID、已启用的应用 ID，以及近期错误的时间、来源和类别，不含消息内容、配置项或文件路径。

### 如何看健康诊断

`health` 命令和**诊断与评测**页用同一套判定：总评 `status` 和按严重程度排序的 `issues`。只有 `bad` 会让 `ok` 为 `false`。常驻进程运行时以它的判定为准，离线检查只反映数据库里能确认的情况。

- **异常**（`bad`）：无法访问数据库、连续两次 SQLite 错误导致记忆没能保存、主模型不可用、必需应用失败，或队列停滞。停滞指可唤醒的事件等了至少 5 分钟、期间没有任何调度；配置的合并等待时间更长时按更长时间算。休息期间暂存的群聊不算，私聊、点名和匹配唤醒条件的消息照算。暂停、等待重试或等待每日额度时不报停滞。
- **提醒**（`warn`）：自动重试中、每日额度用完、非必需应用失败、有已搁置消息，或生效记忆的索引被拒、一小时内反复失败。同一范围一小时内多次写入超限也会提醒，写入成功或腾出空间后解除。
- **正常**（`ok`）时仍可能看到待处理事件、未确认行动、接近写满的范围、从未被回忆的经历和历史错误，单凭数量不会提醒。

### 思考停下来时

在 `status` 或 `tasks` 中查看 `health`。等待期间消息照常接收。如果会自动重试，`resumesAt` 给出时间（Unix 毫秒时间戳）。

- **模型不可用**（`model_unavailable`）：检查密钥、权限、接口地址和模型名称，账号登录的模型请重新登录。访问失败后，在当前配置中改好主模型或生效的密钥会自动重试；环境变量优先于文件中的密钥。配置没改时，用 `resume` 再试一次。
- **稍后重试**（`retrying`）：等到服务商指定的时间，没有指定时先等约 30 秒，之后逐次加倍，最长 15 分钟。`resume` 可以提前结束本地等待，订阅账号仍需等冷却结束。
- **今日次数已用完**（`budget_exhausted`）：到 `timeZone` 时区的次日零点恢复。

消息被服务商拒绝、思考超时或失败原因不明时，系统会逐条重试这批消息。单独重试仍失败的会被搁置，让其他对话继续。即使状态为 `ok`，`health.quarantined` 仍会统计这些消息，重启后也保留。可以让消息重新排队，或忽略它（忽略的消息不算已读），在**诊断与评测**页操作，或执行 `events retry <ID>`、`events dismiss <ID>`。

如果不同消息单独重试时接连失败，请检查模型或网关。`resume` 结束本地等待，继续处理队列。重启、换密钥或恢复运行都不会清掉已搁置的消息。换用新的工作上下文解决了拒绝问题时，只自动重试上一条受影响的消息。详见 [ADR-0038](adr/0038-recover-attention-and-quarantine-failing-events.md)。

## 生命快照备份与离线恢复

`backup` 可以在常驻进程运行时执行，在配置旁的 `data/backups/`（或 `--out <目录>` 指定处）生成 **Life Snapshot v2** 目录，包含 `manifest.json`、`life.sqlite`、`config.json`、人设、行为偏好和完整模板文件、`drawings/`、各应用实例数据 `apps-data/`，以及已安装应用清单。`--keep <N>` 只保留最新的 N 份。也可以在**管理 → 备份与恢复**中创建和查看快照。

快照不包含运行中配置和磁盘配置所指定的凭据文件；备份途中配置改变时请重新备份。模型认证请用 `apiKeyEnv` 引用：配置校验和备份会拒绝 `Authorization`、`X-Api-Key`、`Cookie` 等常见敏感请求头。不要把密钥写进自定义请求头、其他配置项或应用数据，快照请按私有数据保管。

```sh
npm start -- backup --keep 5 --config config.json
npm start -- backup inspect data/backups/<快照目录> --config config.json
# 先停止常驻进程，预览恢复计划后再用 --yes 执行：
npm start -- restore data/backups/<快照目录> --dry-run --config config.json
npm start -- restore data/backups/<快照目录> --yes --config config.json
```

不带 `--yes` 时 `restore` 只做预览。它在写盘前校验快照完整性；常驻进程占用数据库时拒绝执行；先为现有文件生成 `pre-restore-*` 安全备份，再替换数据库（清理残留的 `-wal`/`-shm` 文件）并复核；列出恢复后的配置用到但尚未安装的应用；绝不覆盖或删除 `credentialsFile`。它读取记录了来源平台的第 2 版快照格式。快照里的数据库仍是生成它的版本的格式，`restore` 既不转换也不检查，所以恢复 0.4.0 及更早版本的快照后，常驻进程会无法启动，见[升级指南](upgrading.zh.md#040-及更早版本的快照)。

恢复期间不能启动或离线写入，结束后再试。异常退出后如果留下 `<数据库路径>.restore.lock`，请先核对其中记录的进程和数据库状态，确认没有操作在进行再删除。

在管理网页恢复时，先停止常驻进程并等停止完成，再到**管理 → 备份与恢复**预览并确认。恢复由独立的本地进程检查和执行，之后网页重新连接到恢复出的数据库。如果提示需要重开，请退出并重新打开管理网页或桌面应用。结果不确定时，先检查文件和安全备份，再决定是否重试。

**策略、模板与跨系统迁移：**

- 快照包含行为偏好（`system-policy/<文件名>`，带校验和）和 `systemPromptFile` 指定的完整模板。文件缺失、校验和不符或目标冲突时，恢复会在替换任何内容前停止。快照里缺少模板时，请在来源端找回文件后重新备份。
- 恢复前，先补全目标位置丢失或为空的策略和模板。如果同一路径在一份配置里是策略、在另一份里是模板，请改用不同路径后重新预览，保证安全备份能恢复。
- 跨操作系统迁移时，请使用相对于配置目录的正斜杠路径。无歧义的 Windows 相对路径会自动转换；绝对路径、越出目录或有歧义的路径会被拒绝。
- 预览和确认时都会检查目标控制地址。地址被占用时，先查清它属于哪份配置。

## 内核设置、凭据与界面语言

`credentials.example.json` 中的 `credentials` 对象默认为空。只填实际用到的凭据：主模型凭据（`model.apiKeyEnv`，如 `MODEL_API_KEY`）、聊天平台令牌（`DISCORD_BOT_TOKEN`、`TELEGRAM_BOT_TOKEN`、`QQ_BOT_SECRET`）、启用 `apps["web-search"]` 时的搜索密钥，以及独立运行管理网页时可选的 `WEBUI_TOKEN`（桌面版自动生成令牌）。保留示例中的 `version` 和 `changes`。

`apiKeyEnv`、`tokenEnv` 以及应用中标记了 `credential: true` 的字段填的都是凭据名称，不是密钥本身。环境变量优先于凭据文件；值为空的环境变量或文件中的 `null` 会停用该凭据，用不到的条目可以在凭据页删除。程序不读取 `.env`。`credentialsFile` 默认是配置旁的 `credentials.json`，可以改为绝对路径放到别处，移走后旧文件仍须保密。未启用凭据库时它是明文文件，POSIX 上权限为 `0600`；启用加密后请在管理网页中编辑。

`identity.name` 是终端和网页界面显示的名字，`uiLanguage: "zh"` 切换为中文界面。时区默认在启动时读取电脑设置（识别不到时用 UTC）；可用 `timeZone` 固定，或在**运行配置 → 主体身份与语言**中选择（选**跟随系统**取消固定）。时区影响聊天时间、每日调用限额和日历提示。修改这些设置后需重启常驻进程和查看界面。

### 凭据库

在**模型与凭据 → 凭据**中保存 API Key 和 Cookie，页面会显示存储方式。新安装的桌面版使用系统账号加密，便携版首次启动时需设置至少 12 个字符的密码。升级已有桌面配置时，确认迁移后才会加密原文件。Docker 之外的命令行和服务器部署默认仍存明文，可以手动启用凭据库，新装时也可以指定密钥文件。

配置的数据库是本版本打不开的那种时，不会启用凭据库，因为旧版本读不了加密后的凭据（[从旧版本升级](upgrading.zh.md#从-040-及更早版本升级到-050)）。

**迁移前**请停止常驻进程和其他会写凭据的程序。每个实例使用独立的凭据目录。已有的明文凭据可以在迁移前直接导出为带密码的凭据包。在已构建的项目目录执行以下命令，按需替换配置路径。

```sh
node dist/cli.js vault status --config config.json
node dist/cli.js vault export --config config.json --out transfer.qvault
node dist/cli.js vault enable --config config.json --provider system
```

创建时选择一种解锁方式。

- `system` 使用 Windows 当前用户的 DPAPI、macOS 钥匙串或 Linux Secret Service，需要原系统账号和已解锁的钥匙串。系统服务不可用时，请在迁移前改选其他方式。
- `password` 启动时提示输入密码。非交互运行时加 `--password-stdin`，从管道逐行读取所需密码。导入导出时，如需解锁，先输入凭据库密码，再输入凭据包密码。不要把密码写进命令行参数、环境变量或命令历史。
- `file` 从 `QIUYUE_VAULT_KEY_FILE` 指定的绝对路径读取密钥。常驻进程、管理网页和 CLI 都要能读到同一把密钥。密钥文件应放在实例目录和凭据目录之外的私有目录中，**只生成一次**，并另行备份。文件内容是 32 个随机字节的 64 位十六进制表示，例如在独立的私有目录中执行 `(umask 077 && set -C && openssl rand -hex 32 > qiuyue-vault.key)`，再把 `QIUYUE_VAULT_KEY_FILE` 设为它的绝对路径。空配置会自动启用，已有凭据须执行 `vault enable --provider file`。

**恢复和换机。** 把 `credentials.vault.json`、主凭据文件（默认 `credentials.json`，含 DeepSeek 授权）和存在时的 `credentials.oauth.json` 放在一起保管。复制到 Linux 或 macOS 后恢复仅本人可读写的权限（`chmod 600`）。不要手改密文。写入中途中断时，用原方式再执行一次 `vault enable`。如果文件期间被改过，先恢复匹配的原件。`vault status` 可查看是否有未完成的操作，其中 `unlocked` 只表示本次 CLI 进程的状态。

生命快照不包含凭据库和 `.qvault` 凭据包。换机时先导出凭据包，在目标机器上启用空凭据库，再执行 `node dist/cli.js vault import transfer.qvault --config config.json`。凭据包含已保存的登录授权，不含只来自环境变量的凭据。刷新令牌可能轮换，使用迁移过去的登录前请停掉旧实例，必要时重新登录。丢失原密钥或密码后，只能用单独的凭据包恢复或重新配置。迁移不会清除旧备份中的明文。

### Linux 无人值守启动

需要已构建并配好模型的项目、可用的 systemd 用户管理器（247 或更高版本），且所需文件在登录前可读。如果主目录要登录后才能解密，请改用桌面登录启动。把同一实例交给 systemd 前，关闭桌面端的开机启动项并退出桌面端，停掉已有的常驻进程和管理网页。之前手写过该实例的服务单元时，先停用，并清空 `webui.service` 设置。安装器不会改动自定义单元。

```sh
node dist/cli.js service install --autostart --config config.json
node dist/cli.js service status --config config.json
```

链接过构建产物后，第一条命令也可以写成 `qiuyue service install --autostart`。加 `--dry-run` 可预览服务名和密钥处理方式，不写文件、不启用服务，也不唤起系统钥匙串。

安装时会按需迁移已有凭据。密码凭据库需要输入原密码，非交互时用管道配合 `--password-stdin`。系统凭据库请在能解锁原钥匙串的会话中安装。启用开机启动前，先把模型凭据保存到实例里，安装程序不会复制终端里的环境变量密钥。它会在 `$XDG_CONFIG_HOME/qiuyue-os/vault-keys/<凭据库 ID>/qiuyue-vault.key`（通常位于 `~/.config`）生成私有密钥，或沿用你配置的固定密钥文件。密钥要和实例目录分开保管，凭据另行备份。

`--autostart` 让两个服务开机启动，必要时为当前账号开启用户驻留（linger），这样注销后用户服务继续运行、开机即启动。不加此参数则保持原启用状态。要立即启动，执行安装器给出的 `start` 命令。本次登录提示用 `journalctl --user -u <管理页服务名>` 查看。`service status` 显示两个单元是否启用、账号是否开启驻留、服务密钥能否解锁凭据库。更换 Node 或移动运行时后，停掉两个服务重新安装。开启驻留失败时，检查 loginctl 权限后重新执行。卸载时先 `systemctl --user stop <常驻服务名> <管理页服务名>`，再执行 `node dist/cli.js service uninstall --config config.json`。实例数据、密钥和账号级驻留设置会保留。

自定义单元需为两个服务分别设置 `LoadCredential=qiuyue-vault.key:/密钥文件的绝对路径`。秋月从 `$CREDENTIALS_DIRECTORY` 读取同名文件，显式设置的 `QIUYUE_VAULT_KEY_FILE` 优先。安装器生成的服务会清除该变量，使用自己单元中的绑定，不依赖可迁移的配置文件。

### 切换凭据库解锁方式

停止所有写入进程后，执行 `node dist/cli.js vault switch --provider file --config config.json`，也可以换成 `system` 或 `password`。从自动安装的服务切回交互式解锁前，先卸载这对服务。切换时原凭据库必须能解锁。切到文件方式且未指定外部密钥时，会自动生成长期密钥。旧密钥请留着，用于恢复旧副本。开始写入后中断时，用目标方式执行 `vault enable` 续接。密钥丢失时只能从备份恢复。

### Docker 密钥存储

新装时数据和解锁密钥分开存放。一键安装使用 `qiuyue-data` 和 `qiuyue-vault` 两个卷；Compose 使用 `./docker-data` 和当前项目的 `qiuyue-vault` 卷。两处都要保留，Compose 项目名不要改，避免执行 `docker compose down -v`。只有离线初始化容器能写密钥卷。请使用包含 `dist/docker-init.js` 的配套镜像，或从同一份源码构建。自管密钥时，每条 Compose 命令都加上 `-f docker-compose.yml -f docker-compose.vault.yml` 使用[可选的 Compose 扩展配置](../docker-compose.vault.yml)，并把 `QIUYUE_VAULT_SECRET_PATH` 设为 UID 1000 可读的宿主机密钥文件绝对路径。

仍存着明文凭据的 Docker 实例要先加密一次才能启动，见[升级指南](upgrading.zh.md#升级之后)。加密实例的密钥卷丢失时必须从备份恢复，重新初始化找不回密钥。

### 数据库与 socket 路径

`socket` 的绝对路径按 UTF-8 计算，Linux 最多 107 字节，macOS 最多 103 字节。配置目录层级很深时，请在自己的私有目录中指定更短的路径。Windows 命名管道不受限制。

在管理网页修改 `database` 或 `socket` 前，先停止常驻进程并等停止完成，保存新路径后再启动。网页会重新连接新数据库和实时数据流，启动前再次核对路径。提示地址或数据库被占用时，先查清占用它的进程再重试；网页无法安全切换时请重新打开。网页和 CLI 会核对运行中的常驻进程是否用着同一份配置和数据库，无法确认时，请用启动它的服务管理器停掉它，再启动对应版本。
