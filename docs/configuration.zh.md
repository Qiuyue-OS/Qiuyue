# 配置参考

[返回 README](../README.zh.md) · [操作手册](usage.zh.md) · [English](configuration.md)

本页列出 `config.json` 的配置项。可以从 [`config.example.json`](../config.example.json) 改起，多数配置项也能在 WebUI 中修改。

- [修改配置文件](#修改配置文件)
- [通用](#通用)
- [`webui`](#webui)
- [`apps`](#apps)
- [`policies`](#policies)
- [`model`](#model)
- [`review`](#review)
- [`compaction`](#compaction)
- [`life`](#life)
- [`limits`](#limits)
- [`memory`](#memory)
- [`development`](#development)
- [`embedding`](#embedding)

## 修改配置文件

- 相对路径从 `config.json` 所在目录算起。
- 以 `Env` 结尾的配置项填凭据的**名称**，不填凭据本身。名称按环境变量名的写法。参见[凭据说明](usage.zh.md#内核设置凭据与界面语言)。
- 改完用 `npm start -- validate --config config.json` 检查。
- 拼错的配置项往往会被忽略而不报错。`identity`、`review.limits`、`policies`、`memory.fading` 和 `apps` 下的每个实例条目会拒绝未知配置项；应用的 `settings` 按应用自己的定义检查。

常驻进程启动时读取配置文件，改完要重启。以下情况例外：

- 支持热重载的应用，`apps` 下的改动用 `apps reload` 生效。`telegram`、`discord` 和 `qq-bot` 需要重启常驻进程。
- 管理页启动时读取 `webui.host`、`webui.port` 和 `webui.tokenEnv`，改完重启管理页。
- 常驻进程因模型不可用而等待时，会[自行读取修正后的主模型配置](usage.zh.md#思考停下来时)。

## 通用

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `identity.name` | 无（显示为“数字生命”） | 1–80 个字符 | TUI 和 WebUI 中显示的名字。 |
| `uiLanguage` | `"en"` | `en`、`zh` | 界面语言。 |
| `timeZone` | 宿主机时区，检测不到时为 `UTC` | IANA 时区名，如 `Asia/Shanghai` | 聊天时间、每日调用上限和节日提示按它计算。 |
| `credentialsFile` | `"credentials.json"` | 文件路径，不能是 `config.json` | 保存凭据的文件。 |
| `database` | `"data/life.sqlite"` | 文件路径 | 生命数据库。 |
| `socket` | `"data/control.sock"` | 展开后的路径在 Linux 上最多 107 字节，macOS 上 103 字节，Windows 不限 | 常驻进程与各客户端之间的控制通道。 |
| `personaFile` | 必填 | 非空文件的路径 | [人设](usage.zh.md#人设与系统提示词)。 |
| `systemPromptFile` | 不设置 | 文件路径 | 自己维护的[完整提示词模板](usage.zh.md#人设与系统提示词)，须包含 `{{persona}}` 和单独一行 `<!-- current-context -->`。 |
| `systemPolicyFile` | 不设置 | 非空文件的路径，要和上面几个文件分开 | [行为偏好](usage.zh.md#人设与系统提示词)。 |

## `webui`

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `webui.host` | `"127.0.0.1"` | 监听地址 | 管理页监听的地址，`webui --host` 优先。 |
| `webui.port` | `8848` | 1–65535 | 管理页端口，`webui --port` 优先。 |
| `webui.tokenEnv` | `"WEBUI_TOKEN"` | 凭据名 | 登录令牌。凭据为空时，每次启动打印一个临时令牌。 |
| `webui.service` | `null` | systemd 用户服务名或 `null` | 填写后可以在管理页启停、重启常驻进程。环境变量 `QIUYUE_SERVICE_UNIT` 优先。 |

桌面端自己决定监听地址、端口和登录令牌。参见[管理网页](usage.zh.md#管理网页)。

## `apps`

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `appsDirectory` | `"apps"` | 目录路径 | 已安装的应用包。 |
| `appsDataDirectory` | `"data/apps"` | 目录路径 | 应用的私有数据，每个实例一个子目录。 |
| `appReloadTimeoutMs` | `120000` | 100–900000 | 热重载最长等待时间，超时后保留正在运行的版本。 |
| `apps` | `{}` | 对象 | 每个应用实例一项，以实例 ID 为键。 |

单实例应用用应用 ID 作键，值可以直接写 `true` 或 `false`。多实例应用的键须匹配 `^[a-z][a-z0-9_]{0,23}$`，不含 `__`，也不能是 `all`。参见[实例键名](apps.zh.md#实例键名与严格工具命名)。

### `apps.<instanceId>`

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `app` | 实例 ID | 应用 ID | 对应哪个应用。多实例应用必填。 |
| `enabled` | `true` | 布尔值 | 是否运行。没有写条目的内置应用按应用自己的默认值。 |
| `essential` | 由应用决定 | 布尔值 | 这个实例启动失败时，常驻进程是否停止启动。 |
| `accountId` | 无 | 按平台格式填写的账号 ID | 聊天平台实例启用时必填；B 站和小红书可以省略。 |
| `tokenEnv` | 由应用决定 | 凭据名 | [这个实例使用的凭据](apps.zh.md#按实例隔离凭据tokenenv)。 |
| `tools.allow` | `"*"` | `"*"` 或操作名列表 | [允许使用的操作](apps.zh.md#操作权限toolsallow-与-toolsdeny)。 |
| `tools.deny` | `[]` | 操作名列表 | 禁用的操作。 |
| `settings` | 应用默认值 | 对象 | 按应用声明的结构检查。各应用包的设置见[应用与账号说明](apps.zh.md)、[外部线上生活](online-life.zh.md)和 `packages/` 下的 README。 |

### 内置应用的设置

内置应用有 `drawing`、`gallery`、`web-reader`、`web-search` 和 `workspace` 五个，其中 `gallery`、`web-reader`、`workspace` 默认开启。各应用的功能见[内置应用](apps.zh.md#内置预装应用)。

| 配置项 | 默认值 | 作用 |
| --- | --- | --- |
| `apps.drawing.enabled` | 没有条目时关闭 | 开启[图像生成](usage.zh.md#图像生成-appsdrawing)。 |
| `apps.drawing.tokenEnv` | `MODEL_API_KEY` | 图像接口的凭据。 |
| `apps.drawing.settings.baseUrl` | `https://api.openai.com/v1` | 兼容 OpenAI 的图像接口。 |
| `apps.drawing.settings.model` | 占位值 | 图像模型，开启画图前要填。 |
| `apps.drawing.settings.timeoutMs` | `300000` | 单次画图请求超时。 |
| `apps.drawing.settings.dir` | `data/drawings` | 图片保存目录。 |
| `apps.drawing.settings.apiKeyEnv` | 不设置 | 没写 `tokenEnv` 时使用。 |
| `apps.gallery` | 开启 | 布尔值或对象。 |
| `apps.gallery.settings.dir` | `apps.drawing.settings.dir`，否则 `data/drawings` | 作品库目录。 |
| `apps.web-reader.enabled` | 开启 | 开关 `read_webpage`。 |
| `apps.web-reader.settings.timeoutMs` | `15000` | 单次网页请求超时。 |
| `apps.web-reader.settings.maxBytes` | `2000000` | 最多读取的响应大小。 |
| `apps.web-search.enabled` | 没有条目时关闭 | 开启 `search_web`。 |
| `apps.web-search.tokenEnv` | `<服务商>_API_KEY`，如 `DEEPSEEK_API_KEY` | 搜索密钥。 |
| `apps.web-search.settings.provider` | `"deepseek"` | `deepseek`、`searxng`、`tavily`、`bocha` 或 `brave`。 |
| `apps.web-search.settings.searchUrl` | `https://api.deepseek.com/v1/tools/search` | DeepSeek 搜索接口。 |
| `apps.web-search.settings.baseUrl` | `http://127.0.0.1:8080` | SearXNG 地址。 |
| `apps.web-search.settings.maxResults` | `8` | 每次搜索的结果数，1–20。 |
| `apps.web-search.settings.language` | `""` | SearXNG 和 Brave 的默认语言，如 `zh-CN`。 |
| `apps.web-search.settings.timeoutMs` | `15000` | 1–120000。 |
| `apps.web-search.settings.maxBytes` | `2000000` | 最多读取的响应大小。 |
| `apps.web-search.settings.requestGapMs` | `1000` | 两次请求的最短间隔，0–60000。 |
| `apps.web-search.settings.requestsPerDay` | `200` | 按 UTC 日计算的每日上限，1–5000。 |
| `apps.web-search.settings.cooldownMs` | `900000` | 遇到 HTTP 403、412、429 后暂停多久，1000–86400000。 |
| `apps.web-search.settings.searchKeyEnv` | 不设置 | 没写 `tokenEnv` 时使用。 |
| `apps.workspace` | 开启 | 布尔值或对象。 |
| `apps.workspace.settings.maxFileBytes` | `131072` | 单个工作区文件上限。 |
| `apps.workspace.settings.maxFiles` | `500` | 文件数上限。 |
| `apps.workspace.settings.maxTotalBytes` | `20971520` | 总大小上限。 |

## `policies`

规则怎么匹配见[会话策略](usage.zh.md#会话策略-policies)。

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `policies.conversations` | `{}` | 匹配模式 → `normal`、`addressed-only` 或 `observe-only`，写成字符串或 `{ "mode": … }` | 数字生命怎样参与各个会话。 |
| `policies.ignoredActors` | `[]` | 人物标识，如 `telegram:user:123` | 这些账号的消息会保存，但不唤起思考。 |

## `model`

主模型。`review.model` 和 `compaction.model` 用同样的配置项，各自是一份完整配置，不从 `model` 继承任何字段。服务商、登录和[自定义端点](usage.zh.md#自定义端点)见[模型](usage.zh.md#模型)。

主模型和复盘模型必须支持看图。内置目录中的模型（不写 `api`）可以用 `baseUrl`、`input`、`compat`、`headers`、`thinkingLevelMap`、`samplingParams` 覆盖或补充目录里的值；写 `contextWindow`、`maxTokens`、`reasoning` 会报错。

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `model.provider` | `"openai"` | 非空字符串 | 模型目录里的服务商名；自定义端点可以自己起名。 |
| `model.id` | 必填 | 模型 ID | 要调用的模型。 |
| `model.apiKeyEnv` | `"MODEL_API_KEY"` | 凭据名 | API 密钥名，或账号登录保留名：`OPENAI_CHATGPT_OAUTH` 用于 [ChatGPT](usage.zh.md#使用-chatgpt-登录)，`DEEPSEEK_PLATFORM_OAUTH` 用于 [DeepSeek](usage.zh.md#使用-deepseek-登录)，`GITHUB_COPILOT_OAUTH`、`XAI_OAUTH`、`KIMI_CODE_OAUTH` 用于[设备码登录](usage.zh.md#github-copilotgrok-和-kimi-code)，仅限对应服务商的内置模型。`QIUYUE_LOCAL_NO_AUTH` 表示不用密钥，只能用于自定义 `openai-completions` 端点。 |
| `model.api` | 不设置（用内置目录） | `openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`、`google-interactions` | 自定义模型的接口协议。设置后必须同时填 `baseUrl`、`input`、`contextWindow`、`maxTokens`。 |
| `model.baseUrl` | 取自目录 | HTTP/HTTPS 地址，不带账号密码、查询参数和片段 | 接口地址。 |
| `model.baseModel` | 不设置 | 目录中的 `id` 或 `provider/id` | 和 `api` 一起用，指定从哪个目录模型继承元数据。 |
| `model.input` | 取自目录 | 列表，必含 `text`，可加 `image`、`audio`、`video`、`pdf` | 模型能接收的内容。`audio`、`video`、`pdf` 只在 [Gemini 原生接口](usage.zh.md#音频视频与文档)上可用。 |
| `model.contextWindow` | 取自目录 | 正整数，仅配合 `api` | 上下文窗口（tokens）。 |
| `model.maxTokens` | 取自目录 | 不超过 `contextWindow` 的正整数，仅配合 `api` | 最大输出。 |
| `model.reasoning` | 自定义模型为 `false` | 布尔值，仅配合 `api` | 模型能否思考。 |
| `model.thinkingLevel` | `"off"` | `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` | 每轮行动前的思考强度。`off` 以外的档位需要推理模型。 |
| `model.thinkingLevelMap` | 取自目录 | 档位 → 服务商的取值，不支持写 `null` | 改写各档位实际发送的值。 |
| `model.thinkingBudgets` | 不设置 | `minimal`、`low`、`medium`、`high` → 正整数 | 按 token 预算控制思考的服务商用。 |
| `model.compat` | 取自目录 | 所选接口支持的选项组成的对象 | 协议兼容开关。 |
| `model.headers` | 不设置 | 请求头名 → 字符串，不能放认证请求头 | 额外请求头。 |
| `model.samplingParams` | 不设置 | 对象，如 `{ "temperature": 0.7 }`；ChatGPT 登录时不能用 | 采样参数。 |
| `model.cacheRetention` | `"short"` | `none`、`short`、`long` | 提示缓存保留时长。 |
| `model.maxRetries` | `2` | 0–10 | 服务商临时错误的重试次数。 |
| `model.maxRetryDelayMs` | `60000` | 0–600000 | 重试最长等多久。 |
| `model.deferredTools` | `"auto"` | `auto`、`always`、`in-place-only`、`never` | 不常用的工具[按需加载](usage.zh.md#按需加载工具)。 |
| `model.mergeConsecutiveUsers` | 按模型判断 | 布尔值 | 为要求角色交替的接口合并连续的用户消息。 |

## `review`

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `review` | 不设置 | 对象 | [记忆复盘](usage.zh.md#继承与压缩)的设置。 |
| `review.model` | 主模型 | [模型配置](#model) | 单独的复盘模型。 |
| `review.limits.contextTokens` | `limits.contextTokens` | 正整数 | 复盘使用的上下文窗口。 |
| `review.limits.outputReserveTokens` | `limits.outputReserveTokens` | 正整数 | 复盘的输出预留。 |

## `compaction`

参见[继承与压缩](usage.zh.md#继承与压缩)。

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `compaction.strategy` | `"auto"` | `auto`、`summary` | `summary` 始终生成文本摘要，不用服务商的原生压缩。 |
| `compaction.model` | 被压缩的那个模型 | [模型配置](#model) | 单独的摘要模型。 |
| `compaction.contextTokens` | 所属模型的上下文窗口 | 正整数 | 摘要调用使用的上下文窗口。 |
| `compaction.keepRecentTokens` | `12000` | 正整数 | 原样保留的最近上下文。 |
| `compaction.summaryMaxTokens` | `2048` | 正整数 | 摘要长度上限。没有单独的复盘或压缩预算时，不能超过 `limits.outputReserveTokens`。 |
| `compaction.retries` | `1` | 0–3 | 摘要失败后再试几次。 |
| `compaction.idleRatio` | `0.85` | 大于 0，最大 1 | 上下文超过输入预算的这个比例后，趁空闲压缩。 |
| `compaction.idleAfterMs` | `30000` | 正整数 | 安静多久后开始后台工作。 |

## `life`

参见[自主生活](usage.zh.md#自主生活-life)。

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `life.enabled` | `true` | 布尔值 | 新数据库的初始开关。之后用 `life on`、`life off`。 |
| `life.allowFiction` | `true` | 布尔值 | 允许虚构日常。 |
| `life.calendarMarkers` | `"default"` | `default`、`cn`、`international`、`none` | 每天首次生活唤醒时的节日提示。 |
| `life.minWakeMs` | `60000` | 正整数 | 安排活动时最短要隔多久。 |
| `life.freeTime.enabled` | `true` | 布尔值 | 聊天安静时提供空闲时间。 |
| `life.freeTime.quietMinMs` | `600000` | 正整数，不超过 `quietMaxMs` | 安静多久起可能给空闲时间（下限）。 |
| `life.freeTime.quietMaxMs` | `1200000` | 正整数 | 安静时长的上限。 |
| `life.freeTime.gapMs` | `3600000` | 正整数 | 与其他生活唤醒的最短间隔。 |
| `life.freeTime.perDay` | `8` | 正整数 | 24 小时内最多几次空闲唤醒。 |

## `limits`

达到上限后会怎样，见[限额](usage.zh.md#限额-limits)。

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `limits.batchSize` | `20` | 正整数 | 每次观察的事件数。 |
| `limits.debounceMs` | `1200` | 0 或更大 | 静默多久后开始思考。 |
| `limits.maxDelayMs` | `4000` | 正整数 | 开始思考前最长等待。 |
| `limits.groupDebounceMs` | 同 `debounceMs` | 0 或更大 | 没点名数字生命的群聊所用的静默时间。 |
| `limits.groupMaxDelayMs` | 同 `maxDelayMs` | 正整数 | 这类群聊的最长等待。 |
| `limits.ambientDelayMs` | `120000` | 正整数 | “正在输入”之类的次要事件等多久才单独观察。 |
| `limits.maxPreemptions` | `2` | 0 或更大 | 发给它的新消息最多连续打断几次，`0` 关闭打断。 |
| `limits.tickMs` | `500` | 正整数 | 调度间隔。 |
| `limits.modelCallsPerDay` | `null` | 正整数或 `null` | 每日模型调用次数，含复盘和压缩。 |
| `limits.actionsPerHour` | `null` | 正整数或 `null` | 每小时对外行动次数。 |
| `limits.runTimeoutMs` | `null` | 正整数或 `null` | 一次思考或复盘的总时限。 |
| `limits.modelIdleTimeoutMs` | `120000` | 正整数或 `null` | 模型调用最长多久收不到数据。 |
| `limits.toolTimeoutMs` | `300000` | 正整数或 `null` | 单次应用工具调用时限。 |
| `limits.maxTurnsPerRun` | `16` | 正整数或 `null` | 每次思考或复盘的模型轮数。 |
| `limits.maxImages` | `4` | 正整数 | 每次观察的图片数。 |
| `limits.maxMedia` | `4` | 0 或更大 | 支持音频的模型随观察直接收到的语音条数。`0` 表示都等需要时再播放。 |
| `limits.maxMediaBytes` | `12000000` | 正整数 | 一次最多接收的音频、视频或文档大小。 |
| `limits.maxMediaSeconds` | `300` | 正整数 | 一次最多接收的音视频时长。 |
| `limits.maxVideoStills` | `16` | 0 或更大 | 模型不收视频时，每段视频给它看几张静帧。 |
| `limits.contextTokens` | `262144` | 正整数 | 使用的上下文窗口，不超过模型本身的窗口。 |
| `limits.outputReserveTokens` | `32768` | 正整数 | 留给回复的 tokens。 |
| `limits.contextSafetyTokens` | `2048` | 正整数 | 安全余量，和输出预留之和要小于 `contextTokens`。 |

## `memory`

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `memory.retentionDays` | `90` | 正整数 | 原始记录保留天数。过期的追踪、调用记录、工作上下文、已结束的计划和没被引用的事件会删除；长期记忆和它引用的事件保留。 |
| `memory.recallLimit` | `8` | 正整数 | 一次 `recall` 搜索返回的条数。 |
| `memory.recentEvents` | `30` | 正整数 | 快照里带的最近事件数。 |
| `memory.reflectionEveryEvents` | `100` | 正整数 | 处理多少事件后触发记忆复盘。 |
| `memory.reflectionMaxHours` | `24` | 0 或更大 | 有未读聊天时最长隔多久复盘一次，`0` 关闭按时间触发。 |
| `memory.experienceChars` | `600` | 正整数 | 单条经历的字数上限。 |
| `memory.revisitBatch` | `4` | 0 或更大 | 每批[回看](usage.zh.md#查阅记忆与回看旧经历)几条旧经历，`0` 关闭回看。 |

### `memory.fading`

修改方法和对已有记忆的影响见[调整记忆曲线](usage.zh.md#调整记忆曲线memoryfading)。所有值都必须是有限数字；半衰期以天为单位，可填小数。

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `memory.fading.lowHalfLifeDays` | `2` | 大于 0 | 重要度 1–3 的半衰期。 |
| `memory.fading.normalHalfLifeDays` | `14` | 不小于低档 | 重要度 4–6 的半衰期。 |
| `memory.fading.highHalfLifeDays` | `90` | 不小于普通档 | 重要度 7–8 的半衰期。 |
| `memory.fading.veryHighHalfLifeDays` | `365` | 不小于高档 | 重要度 9–10 的半衰期。 |
| `memory.fading.understandingMultiplier` | `2` | 1 或更大 | 长期理解和人物印象的半衰期倍数。习惯和持续有效的人际边界不会淡忘。 |
| `memory.fading.maxHalfLifeDays` | `3650` | 不小于最高档 × 倍数 | 半衰期上限。 |
| `memory.fading.useWeight` | `0.2` | 0–1 | 主动查阅后引用时，半衰期最多增长的比例。`0` 关闭。 |
| `memory.fading.confirmationWeight` | `0.5` | 0–1 | 独立新证据确认时的增长比例，同上。 |
| `memory.fading.reinforcementGapHours` | `1` | 0 或更大 | 两次强化的最短间隔（小时）。填 `0` 时，每条记忆在一轮思考内仍最多强化一次。 |
| `memory.fading.fullThreshold` | `0.65` | 大于 `summaryThreshold`，最大 1 | 清晰度达到它时想起全文。 |
| `memory.fading.summaryThreshold` | `0.3` | 大于 `cueThreshold` | 清晰度达到它时想起大意。 |
| `memory.fading.cueThreshold` | `0.08` | 大于 0 | 清晰度低于它时不会自然想起。 |
| `memory.fading.weakenFactor` | `0.2` | 大于 0，小于 1 | 每次手动淡化后保留的强度比例。 |
| `memory.fading.recallWeightFloor` | `0.2` | 0–1 | 自然回忆排序的最低权重。调高后，淡忘对排序的影响变小。 |
| `memory.fading.deliberateWeight` | `0.05` | 0–1 | 清晰度在主动搜索排序中的权重。调高后优先展示熟悉的记忆。 |

## `development`

习惯、惯例、印象和读取聊天记录的预算。

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `development.entryChars` | `200` | 正整数 | 单条字数上限。 |
| `development.scopeChars` | `2000` | 正整数 | 每类、每个范围的总字数。 |
| `development.personChars` | `600` | 正整数 | 每个人随思考提供全文的印象字数。 |
| `development.people` | `8` | 正整数 | 一次思考最多带上几个人的印象。 |
| `development.recordLines` | `200` | 正整数 | 读一次聊天记录默认返回的行数。 |

## `embedding`

按语义回忆。配置步骤和阈值标定见[语义记忆](usage.zh.md#语义记忆-embedding)。这里不能使用模型账号登录。

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `embedding.enabled` | `false` | 布尔值 | 开启语义回忆。 |
| `embedding.baseUrl` | `""` | HTTP/HTTPS 地址，开启时必填 | 提供 `/embeddings` 的兼容 OpenAI 接口。 |
| `embedding.model` | `""` | 开启时必填 | 向量模型。 |
| `embedding.apiKeyEnv` | 开启时为 `"MODEL_API_KEY"` | 凭据名 | API 密钥。 |
| `embedding.dimensions` | 模型默认 | 正整数 | 指定向量维度，改动后重建索引。 |
| `embedding.indexBatchSize` | `10` | 1–64 | 索引新消息和活跃记忆时每批最多的文本条数。 |
| `embedding.threshold` | `0.65` | 0 到 1 之间 | 自然想起所需的相似度。 |
| `embedding.searchThreshold` | `0.55` | 0 到 1 之间 | 主动搜索所需的相似度。 |
| `embedding.limit` | `3` | 1–20 | 一次自然想起的记忆条数。 |
| `embedding.timeoutMs` | `15000` | 正整数 | 请求超时。 |
| `embedding.selfNames` | `[]` | 名字列表 | 大家怎么称呼这个数字生命。 |

### `embedding.rerank`

用聊天模型对自然回忆做第二遍筛选。

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `embedding.rerank.enabled` | `false` | 布尔值 | 开启。 |
| `embedding.rerank.baseUrl` | 同 `embedding.baseUrl` | HTTP/HTTPS 地址 | 聊天接口。 |
| `embedding.rerank.model` | `""` | 开启时必填 | 聊天模型。 |
| `embedding.rerank.apiKeyEnv` | 同 `embedding` 的凭据 | 凭据名 | API 密钥。 |
| `embedding.rerank.timeoutMs` | `2000` | 正整数 | 筛选超时，超时后用向量回忆的结果。 |
| `embedding.rerank.candidates` | `18` | 4–40 | 交给模型挑选的记忆条数。 |
| `embedding.rerank.temperature` | `0` | 0–2 | 采样温度。 |
| `embedding.rerank.maxTokens` | `200` | 正整数 | 筛选的输出上限。 |
| `embedding.rerank.descriptionMaxTokens` | `1800` | 正整数 | 一批描述的输出上限。 |
| `embedding.rerank.descriptionTimeoutMs` | 5 × `timeoutMs` 和 15000 中较大者 | 正整数 | 一批描述的超时。 |
| `embedding.rerank.disableThinking` | `true` | 布尔值 | 要求模型不思考。 |
| `embedding.rerank.thinkingFormat` | 按接口地址选择 | `enable_thinking`、`thinking` | 用哪个字段关闭思考。 |
| `embedding.rerank.allowed_openai_params` | 不设置 | 参数名列表 | 随请求发给需要它的网关。 |
| `embedding.rerank.generateDescriptions` | `true` | 布尔值 | 在后台补写缺失的记忆描述。 |

### `embedding.searchRerank`

给主动搜索的结果重新排序。这一组不从 `embedding` 继承任何字段。

| 配置项 | 默认值 | 取值 | 作用 |
| --- | --- | --- | --- |
| `embedding.searchRerank.enabled` | `false` | 布尔值 | 开启。 |
| `embedding.searchRerank.api` | `"flat"` | `flat`、`nested`（也接受别名 `standard`、`dashscope`） | 请求格式。 |
| `embedding.searchRerank.url` | `""` | 完整的 HTTP/HTTPS 地址，开启时必填 | 重排接口。 |
| `embedding.searchRerank.model` | `""` | 开启时必填 | 重排模型。 |
| `embedding.searchRerank.apiKeyEnv` | `""` | 凭据名，开启时必填 | API 密钥。 |
| `embedding.searchRerank.timeoutMs` | `2000` | 正整数 | 超时后保留本地排序。 |
