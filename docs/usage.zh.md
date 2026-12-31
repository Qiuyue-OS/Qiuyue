# 秋月 OS 系统运维手册

[返回 README](../README.zh.md) · [English](usage.md)

完成 [README](../README.zh.md) 中的首次启动后，使用本运维手册配置与管理**秋月 OS**：内核配置与凭据、多模型路由、记忆与召回、认知调度与会话策略、终端与网页管理、作品库维护以及应用包管理（[ADR-0034](adr/0034-digital-life-operating-system-architecture.md)）。

- [内核设置、凭据与界面语言](#内核设置凭据与界面语言)
- [模型](#模型)
- [记忆、调度与策略](#记忆调度与策略)
- [人设与系统提示词](#人设与系统提示词)
- [终端管理](#终端管理)
- [管理网页](#管理网页)
- [作品库](#作品库)
- [应用与迁移](#应用与迁移)

## 内核设置、凭据与界面语言

`credentials.example.json` 默认以空的 `"credentials": {}` 起步。在管理页或未加密的 `credentials.json` 中填写实际启用功能对应的凭据——例如主模型凭据（`model.apiKeyEnv`，如 `OPENAI_API_KEY`、`MODEL_API_KEY` 或自定义服务商凭据名）、已启用聊天应用的平台凭据（Discord 用 `DISCORD_BOT_TOKEN`，Telegram 用 `TELEGRAM_BOT_TOKEN`，腾讯官方 QQ 机器人用 `QQ_BOT_SECRET`）、启用 `apps["web-search"]` 后所选搜索后端的密钥，以及独立运行管理网页时可选的 `WEBUI_TOKEN`（桌面版由客户端自动生成每次启动的临时会话令牌，无需设置 `WEBUI_TOKEN`）；保留示例中的 `version` 和 `changes`。`credentialsFile` 默认指向配置旁的 `credentials.json`，可设为绝对路径放在仓库外。明文兼容模式在 POSIX 上以 `0600` 权限保护文件。启用加密后请通过管理页编辑。读取顺序为：外部环境变量 → 凭据文件；空的外部变量或文件中的 `null` 会显式停用该凭据，已停用或无引用的凭据文件条目也可在「模型与凭据 → 凭据」页直接移除。模型与 `embedding` 中的 `apiKeyEnv`、各 `apps.<instanceId>` 上的实例 `tokenEnv`，以及应用 Schema 中标记了 `credential: true` 的字段（如 `searchKeyEnv`）都是凭据名称，切勿直接填入密钥值。程序不再读取 `.env`。在 `config.json` 中，可按需设置 `identity.name` 以在 TUI 和 WebUI 中区分显示数字生命个体名称与秋月 OS 平台标识。中文界面设置 `uiLanguage: "zh"`。

秋月 OS 默认在启动时读取所在电脑的系统时区，无法识别时使用 UTC。在「运行配置 → 主体身份与语言」中搜索并选择 IANA 时区可固定 `timeZone`，选择「跟随系统」可移除固定设置。时区用于聊天时间、每日调用预算和生活日历提示。修改这些设置后，重启常驻进程和查看界面。

### 凭据库

在**模型与凭据 → 凭据**中保存 API Key 和 Cookie，页面会显示存储方式。新安装的桌面版由系统账号解锁，便携版首次启动时需设置至少 12 个字符的密码。升级已有桌面配置时，确认迁移后才会加密原文件。命令行和服务器部署保留明文兼容模式，可手动启用凭据库，也可在新装时指定密钥文件。

**迁移前**请停止常驻进程及其他正在写入凭据的程序。每个实例使用独立的凭据目录。已有明文凭据可以先直接导出为带密码的凭据包，再迁移。以下命令在已构建的项目目录执行，按需替换配置路径。

```sh
node dist/cli.js vault status --config config.json
node dist/cli.js vault export --config config.json --out transfer.qvault
node dist/cli.js vault enable --config config.json --provider system
```

创建时选择一种解锁方式。

- `system` 使用 Windows 当前用户的 DPAPI、macOS 钥匙串或 Linux Secret Service。需要原系统账号及已解锁的钥匙串。若系统服务不可用，可在迁移前选择其他方式。
- `password` 启动时提示输入密码。非交互运行时加 `--password-stdin`，从管道逐行读取所需密码。导入或导出时，如需解锁，先输入凭据库密码，再输入凭据包密码。避免将密码写入命令行参数、环境变量或命令历史。
- `file` 从 `QIUYUE_VAULT_KEY_FILE` 指定的绝对路径读取密钥。常驻进程、管理页和 CLI 都要能读取同一把密钥。请把密钥文件放在配置目录及凭据目录之外的私有目录中，**只生成一次**，另行妥善备份。文件内容为 32 个随机字节的 64 位十六进制表示。可在独立私有目录执行 `(umask 077 && set -C && openssl rand -hex 32 > qiuyue-vault.key)`，再将 `QIUYUE_VAULT_KEY_FILE` 设为生成文件的绝对路径。空配置可自动启用，已有凭据需明确执行 `vault enable --provider file`。

**恢复和换机。** 请将 `credentials.vault.json`、主凭据文件（默认 `credentials.json`，含 DeepSeek 授权）及存在时的 `credentials.oauth.json` 放在一起。复制到 Linux 或 macOS 后将文件权限设为仅本人可读写（`chmod 600`）。不要手改密文。若迁移或导入中断，使用原方式再次执行 `vault enable` 即可续接。若文件在中途被修改，先恢复匹配的原件。用 `vault status` 查看是否有待完成的迁移，其中 `unlocked` 只表示本次 CLI 进程的解锁状态。

生命快照不包含凭据库和 `.qvault` 凭据包。换机时，先导出到新文件，在目标位置启用空凭据库，再执行 `node dist/cli.js vault import transfer.qvault --config config.json`。导出包含已保存的登录授权，排除仅由环境变量提供的凭据。刷新令牌可能轮换，使用迁移后的登录前请停用原实例，必要时重新登录。丢失原密钥或密码后，只能用独立凭据包恢复或重新配置。迁移不会擦除旧备份中的明文。旧版程序无法读取加密文件，下面的回退步骤仅适用于明文模式。

### Linux 无人值守启动

使用已构建的项目、已配好模型的实例和可用的 systemd 用户管理器（247 或更高版本）。运行时、配置和密钥都需要在登录前可读。若主目录要在登录后才能解密，请选用桌面登录启动。将同一实例交给 systemd 前，请关闭桌面登录启动项并退出桌面端，停止已有常驻进程和管理页。若原先手写过用户服务，请先停用并移走相关单元，将 `webui.service` 设为 `null`。安装器会保留并避开手动配置的服务。

```sh
node dist/cli.js service install --autostart --config config.json
node dist/cli.js service status --config config.json
```

若已将构建好的命令行工具加入 PATH（例如在构建后执行 `npm link`），第一条命令可简写为 `qiuyue service install --autostart`。安装命令加上 `--dry-run` 可预览服务名和密钥处理方式，不写文件、不启用服务，也不会唤起系统钥匙串。

安装时会按需迁移已有凭据。密码凭据库需要输入原密码，非交互时可使用管道和 `--password-stdin`。系统凭据库请在能解锁原钥匙串的会话中安装。启用开机启动前，先将模型凭据保存在实例中。安装程序不会复制当前终端的环境变量密钥。系统会自动在 `$XDG_CONFIG_HOME/qiuyue-os/vault-keys/<凭据库 ID>/qiuyue-vault.key`（默认位于 `~/.config`）创建私有密钥，或沿用已指定的永久密钥文件。密钥请与实例目录分开保存，凭据另行导出备份。

`--autostart` 将两个用户服务设为开机启动，必要时为当前 Linux 账号开启用户驻留（linger），让用户管理器开机时启动、注销后继续运行。不加此参数会保留原启用状态。若要立即启动，请执行安装结果中 `start` 给出的命令。使用 `journalctl --user -u <管理页服务名>` 查看本次登录提示。`service status` 会检查两个单元是否均已启用、账号是否已开启驻留、服务密钥能否解锁凭据库。更换 Node 路径或移动运行时后，应停止两个服务并重新安装。若启用驻留失败，检查 loginctl 权限后可重新执行安装。卸载前使用 `systemctl --user stop <常驻服务名> <管理页服务名>` 停止两者，再执行 `node dist/cli.js service uninstall --config config.json`。卸载会保留实例数据、密钥和账号级驻留设置。

自定义单元可为两个服务分别设置 `LoadCredential=qiuyue-vault.key:/密钥文件的绝对路径`。秋月会在 `$CREDENTIALS_DIRECTORY` 中读取同名文件。显式指定的 `QIUYUE_VAULT_KEY_FILE` 优先。自动安装的服务会清除该路径覆盖，并独立指定管理页对应的常驻服务，无须修改可迁移的配置文件。

### 切换凭据库解锁方式

停止所有写入进程后，执行 `node dist/cli.js vault switch --provider file --config config.json`，也可选择 `system` 或 `password`。从自动安装的服务切回交互解锁前请先卸载这对服务。切换需要能解锁原凭据库。切换到文件模式时，未指定外部密钥可自动生成独立密钥。旧密钥仍可用于恢复旧副本。若切换已开始写入后中断，使用目标方式执行 `vault enable` 继续。原密钥丢失时需要从备份恢复。

### Docker 密钥存储

新装时，数据与解锁密钥分开持久化。一键安装使用 `qiuyue-data` 和 `qiuyue-vault` 两个卷。Compose 使用 `./docker-data` 和当前项目的 `qiuyue-vault` 卷。两个位置都要保留，保持 Compose 项目名不变，避免执行 `docker compose down -v`。只有离线初始化容器能写密钥卷。请使用包含 `dist/docker-init.js` 的配套镜像，也可从同一版本源码构建。若需自管密钥，请使用[可选 Compose 扩展配置](../docker-compose.vault.yml)，每条 Compose 命令都加上 `-f docker-compose.yml -f docker-compose.vault.yml`，并把 `QIUYUE_VAULT_SECRET_PATH` 设为容器内 UID 1000 可读的宿主机密钥文件绝对路径。

已有明文 Compose 实例请先备份实例和凭据。更新到配套的 Compose 文件和镜像后，在原项目中执行以下命令。

```sh
docker compose stop qiuyue-webui qiuyue-daemon
docker compose run --rm --no-deps qiuyue-init migrate
docker compose up -d
```

一键安装用户请先确认现有容器由该脚本创建，数据已保存到原有命名卷。仅停止并移除旧容器（`docker stop qiuyue && docker rm qiuyue`），保留数据卷，待配套镜像发布后在项目目录执行 `sh website/install.sh zh migrate`。若原来指定了 `QIUYUE_PORT`，请保留原设置。加密实例的密钥卷丢失时需从备份恢复，重复初始化无法找回密钥。

### 凭据文件回退

删除操作在 v1 审计中记为 `action: "disable"` 并附 `removed: true`，保留原名称和时间，不记录值。旧程序可读取，在它下一次写入时可能只保留停用标记。回退前请停止所有写入进程，单独安全保存凭据文件（生命快照排除凭据），不要让两个版本同时写入。

若曾使用写入 `action: "remove"` 的预览版，用当前版本完成一次正常凭据保存就会自动转换。也可以在已构建的当前版本根目录执行以下命令，将最后一个参数替换为实际凭据文件路径。命令只在存在旧格式删除记录时原子重写，保留其余凭据和审计记录。

```sh
node --input-type=module -e "import { Credentials } from './dist/credentials.js'; const c = new Credentials({ file: process.argv[1] }, {}); c.prepareDowngrade(c.revision)" ./credentials.json
```

## 模型

在管理页的**模型与凭据 → 主模型**中，选择 **DeepSeek 登录**、**ChatGPT 登录**或**自定义接口**。选「自定义接口」后，可在「其他在线服务」中选择内置供应商，在「本地模型」中连接本地服务，或在第二行选择「自定义接口」手填地址和接口格式。已有供应商可直接填入。记忆复盘和上下文压缩开启「独立配置」后也使用这套菜单。

### 使用 ChatGPT 登录

运行 `npm run dev -- auth openai login --config config.json`。CLI 先绑定 `127.0.0.1:1455` 再打开浏览器。端口占用时可用 `--port 0` 自动选择空闲端口，或指定其他端口。使用 SSH 或 Docker 时可加 `--no-browser` 并转发回环端口，或在十分钟内将浏览器最终跳转的完整网址粘贴回等待中的终端。请勿分享这两个链接。CLI 与 WebUI 复登保留主机标识和回调路径，每次尝试重新生成 state、nonce 和 PKCE 参数。关闭 CLI 即取消本次尝试。

用 `auth openai status` 列出已保存的注册。默认登录会重新授权当前注册，或针对上次未完成的换码重新发起授权。用 `login --add-account` 新增注册，用 `login --account <accountId>` 选择已保存的注册，相同邮箱也可区分。只有通过 [OpenAI 身份验证](https://developers.openai.com/siwc/token-sharing-open-source/sign-in/) 才切换当前账号。`status=plan_disabled` 表示已登录但无权使用订阅。可主动执行 `login --reconsent` 再次请求同意，或配置自己的 API 密钥。普通登录不会强制重新同意。遇到 `reauth_required` 请重新登录。系统不会自动改用付费 API 密钥。

首次设置时，新登录绑定所选的配置路径。已有配置丢失、符号链接失效或无法确认凭据目录属于本次初装时，请先恢复配置。尚未创建配置时，退出必须用 `--account <accountId>` 明确指定本次初装的注册。首次换码失败会保留已签发的客户端和回调路径。再次登录请发起新的浏览器授权，不要重用授权码。

遇到 `status=reauth_required` 时请先看可选字段 `recovery`。若为 `verification_pending`，可重试 `auth openai login --account <accountId>`，只验证受保护的新凭据，不再发送换票请求。ID 令牌仅在待验期间私密保存。旧授权已停用，验证发现权限降低时，订阅调用仍会禁用。若为 `refresh_unknown`，表示刷新成功响应中断或无法使用。请重新登录，并在 ChatGPT 设置中检查已连接应用。此时退出无法确认未知替代令牌是否已撤销。处于 `revoking` 的注册须先完成退出才能重新授权，非当前账号也一样。

将 `model`、`review.model` 或 `compaction.model` 设为账号可用的 OpenAI 模型。例如，账号目录提供对应型号时可用 `{"provider":"openai","id":"gpt-4.1","apiKeyEnv":"OPENAI_CHATGPT_OAUTH"}`。API 密钥留空。该保留名只允许向 `https://api.openai.com` 发送 `GET /v1/models` 和流式 `POST /v1/responses`。修改模型配置后需重启，登录和令牌刷新在下次请求时生效。

通过管理接口 `POST /api/providers/models` 获取当前账号的[可见模型](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference/)。`models` 按服务端顺序列出 slug，`modelEntries` 提供对应的 `slug` 和 `display_name`。切换注册后重新获取目录。内置目录不能证明账号权限。自定义模型需填写完整能力配置，指定 `api: "openai-responses"` 与 `baseUrl: "https://api.openai.com/v1"`。请移除非空的 `samplingParams`。每次请求强制 `stream=true`、`store=false`，只在收到 `response.completed` 后确认成功。嵌入、两类重排、图片生成与编辑须使用其他名称的独立 API 密钥，或关闭相关功能。

执行 `auth openai logout` 停用当前会话，尝试[远端撤销](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions/)并清除本地令牌。用 `logout --account <accountId>` 可以直接退出指定注册，无需先切换到该账号。保留注册映射和主机标识供复登。若返回 `revocation=unconfirmed`，请在 ChatGPT 设置中断开应用。若退出中断且状态为 `revoking`，请再次执行退出。

凭据目录相同的配置共享仅所有者可读写的 `credentials.oauth.json`。生命快照排除该文件和附属文件。恢复到其他主机后请在当地重新登录。升级前若普通配置或凭据名为 `credentials.oauth.json` 或 `credentials.oauth.json.*`，请先移至独立路径，更新引用并重新生成快照。冲突的旧快照请先用原版本恢复。预览版未验证身份的登录需要重新授权。回退前请逐个注册退出，并将模型切换至独立配置的 API 密钥，旧版无法读取第二版 OAuth 文件。

标记为 `billingMode: "subscription"` 的记录按配置费率或可用的美元目录价估算等值 API 费用。实际额度请查看 [ChatGPT 用量](https://chatgpt.com/settings/usage)。`quotaUntil` 表示服务方建议的重试时间，`backoffUntil` 表示服务方未提供时间时的本地等待期限，`rateLimitUntil` 表示独立的短时限流。`retryAt` 取各等待期限的最晚值，也涵盖已过期且尚未到刷新窗口的令牌。时间均为 Unix 毫秒。建议重试时间不能用于推断整个套餐的重置时间。一次 HTTP 401 重试仍只计一个逻辑调用，失败流也可能报告用量。估算优先使用配置价格，美元缺价时只匹配实际 OpenAI 型号，不借用能力模板价格。未知估值为 null，不做币种换算。估值不代表实际扣款。

`model.thinkingLevel` 设置推理模型每轮思考的强度：`off`（默认）、`minimal`、`low`、`medium`、`high`、`xhigh` 或 `max`。自定义模型还需将 `model.reasoning` 设为 `true`。若当前模型不支持所选档位，系统会依据 Pi 的模型元数据自动钳制到最接近的可用档位，并在 `validate` 与管理页中给出提示。Pi 内置目录模型也支持分层覆盖（`baseUrl`、`compat`、`headers`、`thinkingLevelMap`、`thinkingBudgets`、`samplingParams`、`cacheRetention`、`maxRetries`、`maxRetryDelayMs`、`deferredTools`、`mergeConsecutiveUsers`）。

`model` 负责日常思考与行动。可选的 `review.model` 和 `compaction.model` 接受同样的完整模型配置，包括自定义端点能力、凭据名称和思考强度。`model` 与 `review.model` 须支持图片输入；`compaction.model` 支持纯文本模型（上下文中的图片会在发送摘要请求时自动降级为占位说明）。三者共享同一人格、长期记忆和持续状态。

在「模型与凭据 → 主模型 → 高级设置」中调整采样参数。记忆复盘默认跟随主模型，在「记忆复盘」中勾选「独立配置」后可以单独调整。例如，日常对话的 `model.samplingParams.temperature` 可以设为 `0.7`，复盘的 `review.model.samplingParams.temperature` 可以设为 `0.2`，让复盘输出更稳定。清空字段即可恢复模型默认值，填 `0` 会明确传入零。

OpenAI 兼容的 Chat Completions 和 Responses 接口还可设置 `top_p`。Chat Completions 另支持频率惩罚（`frequency_penalty`）和存在惩罚（`presence_penalty`）。建议每次先调一项，保存前发送测试请求。部分模型限制采样参数，Anthropic Messages 开启扩展思考时会省略温度。通过 ChatGPT 或 DeepSeek 账号登录时，管理页不提供采样设置。

在首次引导与内置供应商目录选择中，默认视觉模型严格按嵌入的 Pi 模型目录实际存在的条目选取，不会虚构目录中不存在的模型 ID：`google` 默认选用 `gemini-helium`，聚合渠道（`openrouter`、`vercel-ai-gateway`）默认选用 `deepseek/deepseek-v4.1-flash`（`opencode` 为 `deepseek-v4.1-flash`），而 `deepseek` 官方直连在目录支持视觉版 `deepseek-v4.1-flash` 时优先选用，否则保留可用的直连视觉回落模型 `deepseek-flash`。

### 自定义端点

自定义端点支持 `openai-completions`、`openai-responses`、`anthropic-messages`、Gemini 原生的 `google-generative-ai`，以及 Gemini Interactions API（`google-interactions`）。自定义端点会按 `model.baseModel`、精确 `model.id`、去除供应商前缀的 ID 或最长目录 ID 前缀自动继承 Pi 内置目录中的**模型固有元数据**（如 `thinkingLevelMap`、图片缩放限制，以及 `forceAdaptiveThinking`、`thinkingFormat`、`requiresReasoningContentOnAssistantMessages` 等模型固有 `compat`），同时不会把依赖网关行为的选项（如对话中增量工具声明或严格模式）泄漏到未知网关。`config.json` 中显式填写的字段始终优先。

管理页为供应商及主思考、复盘、压缩三项模型分配提供 **Gemini (native)** 与 **Gemini (Interactions)** 选项，支持模型列表、连接测试与自动能力探测。可以运行 `npm run dev -- models probe [main|review|compaction] --config config.json` 或在管理页「模型」点击 **探测能力**，一次性检测基础连通、关闭思考压缩、连续用户消息、图像理解、多轮工具调用回放、严格 Schema 及对话中增量工具声明，并可一键应用建议的 `compat` 与参数。

切换模型前后，还可以运行 `npm run dev -- models eval [main|review] --config config.json`（支持 `--case <id1,id2>` 筛选或 `--cases <cases.json>` 自定义用例集），在完全隔离的内存数据库与模拟适配器下离线评测行为回归（不产生真实外发消息或数据库写入）：`main` 套件覆盖群聊沉默克制、直呼回应、接梗玩闹而不泄露看图解说腔、单条消息风格、记忆来源卫生、ADR-0008 未知结果查证、ADR-0023 按需加载工具以及 ADR-0003 运行控制边界；`review` 套件覆盖外部证据约束、不因单次调侃臆造个人习惯、来源卫生与停用被证伪条目。

使用 Pi 内置的 Gemini 模型时，供应商填 `google`，从 `npm run dev -- models google` 选择模型 ID，无需填写 `api`。Gemini 原生自定义端点的完整模型配置示例如下，请将 ID 和 token 上限替换为实际模型的值：

```json
{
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

`google-interactions` 使用同样的配置，只需把 `api` 改为 `"google-interactions"`；接口地址同样写到 API 版本为止，请求发往 `<baseUrl>/interactions`。更换 `model` 或修改 `api` 后，重启时会平滑交接现有工作上下文——自动清理跨模型签名（切入要求 `thoughtSignature` 的 Gemini 3+/4+ 模型时还会将历史未签名工具调用展平为便携记录），重置 token 锚点，并在新模型窗口更小时自动压缩。

### 音频、视频与文档

模型能直接听音频、看视频或读 PDF 时，在 `input` 中声明：在 `"text"`、`"image"` 之外加上 `"audio"`、`"video"` 或 `"pdf"`（[ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)）。这些媒体只通过 `google-generative-ai`、`google-vertex` 和 `google-interactions` 发送，其他 API 上这样配置会被拒绝。Pi 的内置目录给所有模型都只标了 text 和 image，因此内置 Gemini 模型也可以填写 `input`，它会替换目录中的列表。只声明在自己的线路上验证过的能力，因为网关可能丢掉模型本身支持的内容。不具备该能力的模型（包括独立的复盘或压缩模型）会在媒体的位置读到一行文字，例如 `(12s audio omitted: model does not support audio)`。

已接入聊天应用的语音消息会随观察一起送给支持音频的模型直接听。视频、音频文件和 PDF 在消息行里带编号（如 `[video 0]`、`[file paper.pdf, document 0]`），由数字生命通过 `view_event_media` 按需观看、收听或阅读（PDF 需在 `input` 中声明 `"pdf"`）。以文件形式发送的图片会像普通图片一样被看到，超过 5 MB 的改为通过 `view_event_image` 按需查看；动图 GIF 与动态 WebP 会自动采样为多帧拼图，让视觉模型看到动态过程。会占用超过 `limits.contextTokens` 四分之一的文档会被拒绝；模型不支持的音频或文档不会拉取，历史上下文只保存查看提示。为支持重启恢复，当前检查点可在请求字节上限内暂存尚未折叠的近期图片。

内核层面的媒体传输限额对所有应用统一生效：`limits.maxMedia`（默认 `4`）控制一次观察自动附带的语音条数（设为 `0` 则全部改为按需播放）；超过 `limits.maxMediaBytes`（默认 `12000000`）或长于 `limits.maxMediaSeconds`（默认 `300`）的媒体不会整段拉取。例外是应用提供流地址的视频（如 B 站、小红书），会在两项上限内分段观看：每段注明起止时间，`view_event_media` 带上 `from` 即可续看。分段由常驻进程 `PATH` 中的 `ffmpeg` 无重编码剪切；缺少 `ffmpeg` 时，仅能观看整段放得下的视频。如果当前思考模型不支持视频（例如使用纯图像模型的复盘），系统改为提取静帧：最多 `limits.maxVideoStills` 张（默认 `16`，设为 `0` 不提供），相隔至少 3 秒且不超过 `limits.contextTokens` 的四分之一，并注明无动态与声音。

各聊天平台专属的媒体感知钩子、附件阅读工具、链接刷新规则及所需原生权限（例如 Telegram 的 `getFile`、Discord CDN 附件处理，或 QQ 官方机器人的富媒体 `file_data` 与 SILK 语音规则）详见对应聊天应用包指南：[`packages/discord/README.zh.md`](../packages/discord/README.zh.md)、[`packages/telegram/README.zh.md`](../packages/telegram/README.zh.md) 与 [`packages/qq-bot/README.zh.md`](../packages/qq-bot/README.zh.md)。

### 按需加载工具

所有可解析的模型默认按需加载低频原生工具（`model.deferredTools: "auto"`）：低频工具仅在指令中按名称与简介列出，模型通过 `find_tools` 请求后再声明（[ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)）。操作者的允许和拒绝规则不变。每次查找只加载下一次请求放得下的声明。工具较多时，可参阅[输入预算与按需加载](apps.zh.md#输入预算与按需加载)。在 `compat` 声明支持对话中增量工具的路由（`supportsMidConvoSystemMessages` 配合对应 API 开关）或 `google-interactions` 上，Pi 会在对话中原地追加工具定义而不破坏前缀缓存；在其他路由上则按需刷新顶层工具列表。可将 `model.deferredTools` 设为 `"in-place-only"` 或 `"never"` 来调整策略。所有声明的工具 Schema 都会自动做跨供应商清洗；瞬时 429/5xx 错误会自动重试（`maxRetries`，默认 `2`），同时启用持久会话缓存亲和（`cacheRetention`，默认 `"short"`）、确定性图片缩放，以及上下文溢出的有界自动压缩恢复。

在管理页「凭据」或未加密的 `credentials.json` 中保存 `GEMINI_API_KEY`。原生适配器使用 `x-goog-api-key` 鉴权，调用 `models/{id}:streamGenerateContent`；`baseUrl` 必须包含 API 版本路径（通常为 `/v1beta`），也可包含网关的路径前缀。Gemini 的 `compat` 请留空，Pi 会将 `thinkingLevel` 映射为模型原生的思考等级或 token 预算。模型列表按原生格式翻页，并排除明确只支持 embedding 等其他方法的模型。参见 Google 的 [API 参考](https://ai.google.dev/api)和[模型列表参考](https://aistudio.google.com/api-reference/models/list-models)。原生支持适用于思考、复盘和压缩；`embedding` 与 `apps.drawing` 仍使用各自文档说明的 OpenAI 兼容接口。

### 继承与压缩

主会话默认使用 `compaction.strategy: "auto"`。使用 ChatGPT 订阅的 `openai/gpt-6.3-astra` 且未单独指定压缩模型时，秋月通过 Responses 的 `compaction_trigger` 压缩旧历史，保留近期对话，并在下一次请求中重新声明工具。其他通道、记忆复盘和独立压缩模型使用文本摘要。可在管理页「模型 → 上下文压缩」选择「文本摘要」（`"summary"`）关闭原生压缩。

原生压缩项保存在本地工作上下文中。更换模型、接口、订阅注册或改用 API Key 后，秋月会用当前配置的摘要模型读取本地归档，按需分段生成文本摘要。切换到其他服务前，请考虑这些历史内容会发给新配置的模型。服务端明确拒绝压缩项时，秋月会在重建后重试一次当前决策。超时、限流和服务端临时故障会保留原上下文。重建计入调用限额。

如果摘要模型明确拒绝旧历史，空闲整理会保留原检查点。主思考需要替换这段历史时，秋月会使用简短说明和归档引用，并从近期事件预览中排除这段历史覆盖的事件。其他近期事件仍然可见，原始记录和长期记忆仍按各自的保留规则管理。

归档中用于回退的记录会保留到工作上下文被替换或清除。记录将到保留期限，或多轮压缩累积的历史过长时，秋月会提前整理成文本摘要，以控制重建成本。管理记忆时会刷新当前状态，保留归档。可在 `context_compacted` 记录中查看实际使用的 `strategy` 和回退原因 `fallback`。

不设置 `review.model` 时，复盘跟随主模型。不设置 `compaction.model` 时，各自使用所属上下文的模型生成摘要；显式设置后，主思考与复盘都由该模型压缩，且可使用纯文本模型。删除 override 表示跟随，空模型对象或 `null` 无效。独立配置不会与其他模型逐字段合并，请求失败也不会自动切换模型。跟随模式下的摘要请求不主动开启额外推理；独立压缩模型使用自己的 `thinkingLevel`，默认 off。

复盘可独立设置 `review.limits.contextTokens` 和 `review.limits.outputReserveTokens`，未设置的字段跟随 `limits`。`compaction.contextTokens` 限制摘要请求窗口，默认跟随所属上下文的窗口配置，并受摘要模型实际窗口限制；`compaction.summaryMaxTokens` 限制包含来源引用的摘要长度。即使摘要模型窗口更大，结果仍必须放得回原上下文。校验命令会列出模型分配、缺少的凭据和不足的预算。输出预留包含推理量；Anthropic 按预算推理需要超过 1,024 tokens 的输出空间。

主思考上下文超过输入预算的 `compaction.idleRatio`（默认 85%），空闲满 `compaction.idleAfterMs`（默认 30 秒），且没有待处理的唤醒事件时，会在后台压缩。新消息可以继续使用现有上下文回复；摘要在请求边界或思考结束后，仅替换启动时选定的旧历史，保留当前尾部、新增对话和最新运行状态。只有超过完整输入预算时才等待已有摘要；没有可用摘要时，才在前台压缩。暂停、管理员调整记忆和上下文重置会使后台任务失效，应用重载维护会等待它结束。

压缩后的快照在预算内按时间顺序补回近期事件，跳过仍在观察或开场对话中展示的内容。即使发生超窗重试或重启，首次看到替换快照或开场对话的那轮思考也会记录来源，后续思考不会自动继承整段缓存。查阅聊天记录会把实际返回的条目计入当轮来源。裁掉新的自动召回候选会保留先前主动查阅的来源，便于后续复盘。

管理页的「模型」支持三种用途、继承开关、预算、连接测试与能力探测。修改通常在重启后生效。因访问失败而等待时，修正主模型或密钥即可自动重试，详见下文。修改模型配置会平滑交接现有主工作上下文，只有修改指令、账号或工具集时才会新建工作上下文，记忆和持续状态始终保留。「状态总览 → 模型用量」分别展示最近 24 小时主思考、复盘及两者压缩的用量。所有尝试共用每日调用上限，每次重试只计一次。缺少的用量和旧记录的用途标为未知，SDK 中的零费用不代表免费。

## 记忆、调度与策略

### 记忆如何淡忘

普通经历的初始半衰期默认为 14 天。琐事淡忘得更快，重要时刻和长期印象则更持久。有时秋月只会想起大意或一条线索。具体的提示可以唤起一条原本沉寂的记忆，主动查阅仍能看到完整内容。自动展示不会强化记忆。主动查阅后在新记忆中引用，或得到新的独立经历印证，都能让记忆更持久。

选择「淡化」可降低自然想起的机会。「停用」让记忆退出日常使用，「恢复」可重新启用已停用的条目。「修正」会创建新版本。历史、原消息、承诺、画作和应用文件仍按各自规则保留，秋月也可能重新认识同一件事。新版已移除 `memory forget` 命令。旧版执行该命令仍可能永久删除数据。

### 调整记忆曲线（`memory.fading`）

打开「运行配置 → 高级调优 → 记忆曲线」，或在 `config.json` 中只填写要调整的参数。例如，在已有的 `memory` 对象内加入 `"fading": { "normalHalfLifeDays": 30 }`，即可把普通经历的初始半衰期调到 30 天。省略的参数沿用默认值。保存后重启常驻进程生效，记忆详情和离线回放按已保存的配置计算。

| `memory.fading` 下的参数 | 默认值 | 作用 |
| --- | --- | --- |
| `lowHalfLifeDays`、`normalHalfLifeDays`、`highHalfLifeDays`、`veryHighHalfLifeDays` | 2、14、90、365 | 依次对应重要度 1–3、4–6、7–8、9–10。天数为正数，可填小数。高一档的半衰期不能更短。 |
| `understandingMultiplier` | 2 | 长期理解与普通人物印象的初始半衰期倍数，至少为 1。习惯和持续有效的人际边界不会随时间淡忘。 |
| `maxHalfLifeDays` | 3650 | 半衰期上限，至少为最长初始半衰期与上述倍数的乘积。 |
| `useWeight`、`confirmationWeight` | 0.2、0.5 | 主动查阅后引用、独立新证据确认时，半衰期最多增长的比例。各取 0–1，填 0 关闭对应强化。 |
| `reinforcementGapHours` | 1 | 两次强化的最短间隔，单位为小时。填 0 时，每条记忆在一轮思考内仍最多强化一次。 |
| `cueThreshold`、`summaryThreshold`、`fullThreshold` | 0.08、0.30、0.65 | 自然想起时提供线索、大意和全文的最低强度。三个值须严格递增，均大于 0 且不超过 1。 |
| `weakenFactor` | 0.2 | 每次手动淡化时保留的当前强度比例，大于 0 且小于 1。 |
| `recallWeightFloor`、`deliberateWeight` | 0.2、0.05 | 均取 0–1。前者越高，淡忘对自然回忆排序的影响越小。后者越高，主动检索时越优先展示熟悉的记忆。 |

初始半衰期的调整适用于尚未强化的记忆。已强化的记忆保留积累的半衰期，计算时受当前上限约束。强化权重和手动淡化比例只影响后续操作。修改曲线不会改写历史记录，也不会改变原始记录保留期限。

### 语义记忆 (`embedding`)

在「模型与凭据 → 向量检索」中配置 Embedding、自动回忆精排和主动检索重排。两种重排可以分别开启，都需要启用 Embedding。保存后可点击「测试已保存配置」，用两条虚构记忆检查所选重排服务能否返回有效结果。测试不读取真实记忆，也不执行后台摘要。重启常驻进程后，日常检索才会使用新设置。

- 仅在模型支持指定输出维度时填写 `embedding.dimensions`。留空使用模型默认维度。修改或清空会在下次启用时重建向量索引，请先用「测试」核对返回的维度。
- `embedding.indexBatchSize` 控制日常消息和活跃记忆索引每批最多发送的文本数，范围 1～64，默认 10。它不改变历史检索的批次上限。
- 自动精排的 `embedding.rerank.temperature` 默认为 0，范围 0～2，后台摘要共用这一设置。`maxTokens` 限制精排输出，默认 200。`descriptionMaxTokens` 限制每批摘要输出，默认 1800。`descriptionTimeoutMs` 默认取精排超时的 5 倍与 15000 毫秒中的较大值。向量生成和专用重排接口不发送温度。

日常运行只常驻活跃记忆的向量。更换嵌入模型会清除不兼容的向量并重建活跃索引。显式调用 `recall` 并指定 `historical: true` 搜索时，系统还会检索缓存的历史版本，并可能从新到旧向已配置的嵌入服务发送缺少向量的历史正文，每次最多 4 批，每批最多 10 行。历史较多时，完整的语义覆盖需要多次查询。没有向量的历史版本仍可按文字搜索。健康诊断只统计活跃索引任务。

如需让数字生命按大家正在聊的内容想起记忆，将 `enabled` 设为 `true`，并把 `baseUrl` 和 `model` 指向兼容 OpenAI 的 embeddings 接口。自动回忆结合了语义相似度、淡忘加权、当前会话/参与者上下文增强与 45 秒短连发聚合。请按嵌入模型分别校准自动回忆的 `threshold` 和主动检索的 `searchThreshold`。表情推荐参数在对应应用的设置中配置，旧版应用仍可读取已有的全局覆盖值。在 `selfNames` 中列出别人对数字生命的称呼，避免一条消息因为提到它就匹配上所有提到它的记忆。不启用时，思考不会自动想起记忆，而主动调用 `recall` 仍支持基于 `Intl.Segmenter` 的中文与分词检索。

将 `embedding.rerank.enabled` 设为 `true` 可对自动回忆的候选记忆做二次精排：填写 `model`（若使用与向量接口不同的兼容 OpenAI 聊天接口，可同时指定 `baseUrl` 与 `apiKeyEnv`，否则默认继承 `embedding`）。所有聊天精排模型共用同一份记忆挑选提示词。`disableThinking` 为 `true`（默认）时，请求默认发送 `enable_thinking: false`（`api.deepseek.com` 默认发送 `thinking: { "type": "disabled" }`）；如果所用网关需要另一种字段，可将 `thinkingFormat` 显式设为 `"thinking"` 或 `"enable_thinking"`。精排会向该接口发送近期聊天上下文和候选记忆片段；开启 `generateDescriptions` 后，后台还会向同一接口发送缺少摘要的记忆正文以补写摘要。

设置 `embedding.rerank.timeoutMs` 时，先看 `recall_reranked` 记录中成功请求的耗时 `latencyMs`（包括 `selected: 0`），再看 `stage` 为 `rerank` 的 `recall_error` 记录里超时是否频繁。超时后会改用向量检索结果。

如果接口要求显式指定可透传的请求字段，可将 `embedding.rerank.allowed_openai_params` 设为参数名数组。例如，使用 `thinkingFormat: "thinking"` 和 `disableThinking: true` 时，可将数组设为 `["thinking"]`。自动回忆精排和后台摘要请求都会携带该列表。省略配置或设为 `[]` 时，请求中不发送该字段。

要给**主动回忆**加重排，开启 `embedding.enabled` 后在配置中添加 `embedding.searchRerank`：设置 `enabled: true`、完整接口地址 `url`（例如 `https://rerank.example/v1/rerank`）、`model` 以及显式凭据名 `apiKeyEnv`（不会从 `embedding` 继承），然后重启常驻进程。`api` 默认为 `"flat"`（扁平格式），请求的 `query`、`documents` 和响应的 `results` 都在顶层。`"nested"`（嵌套格式）将查询和文档放在 `input` 下，选项放在 `parameters` 下，从 `output.results` 读取结果。旧配置中的 `"standard"` 和 `"dashscope"` 分别对应 `"flat"` 和 `"nested"`，无需修改。用 `recall` 按文本检索且至少命中两条时，会将查询词、当地日期和最多 `memory.recallLimit` 条融合检索结果（含日期、类型、人物、标题、可选摘要和最多 600 字正文片段）发往该接口，重排只调整顺序。请求失败、结果异常或超时（`timeoutMs` 默认 `2000` 毫秒）时沿用本地顺序，不影响向量检索。`search_reranked` 日志记录候选数、耗时和首条结果是否变化。按 ID 或范围读取会跳过重排；自动回忆和后台摘要仍由 `embedding.rerank` 独立控制。即使已有向量缓存，命令行 `replay` 也会调用已开启的重排服务。

记忆复盘在累计达到 `memory.reflectionEveryEvents` 条实质性已处理事件（排除环境/连接类事件），或距上次复盘超过 `memory.reflectionMaxHours`（默认 `24` 小时）且存在未读实质聊天记录时触发，并对每个会话采用有界的 7 天回看窗口，避免暂停期间静默漏掉复盘范围。 复盘时，TA 会回顾值得记住的人和事、可能的误解和未兑现的承诺，自行判断是否调整相处方式。

### 查阅记忆与回看旧经历

`recall` 先读 `id`，再按 `ids` 的顺序查阅，每次合计最多 16 个不同 ID。重复项和缺失项会跳过，全部缺失时报错。指定 ID 时优先按 ID 查阅，包括历史版本。未指定 ID 时先看 `scope`，再看 `query`。`subjects` 和 `historical` 仅用于搜索。

通常返回数组。输入空间不足时，分页结果包含 `memories` 与 `remainingIds`，剩余 ID 可分成更小的批次。如果某条记忆的 `nextOffset` 非空，单独传入该条的 `id`，将 `nextOffset` 作为 `offset` 继续查阅，单位为 Unicode 码点。同批并行查阅共享可用空间。模型实际看到结果并作出决定后，才会记录查阅来源和次数。裁剪后的预览只关联实际展示的片段。复访时仍需按 ID 读完该条记忆。查阅聊天记录失败后，应重试对应的会话。读到另一会话的记录不会清除原先的错误。

`memory.revisitBatch` 控制一批回看的旧经历数量（默认 4，设为 0 则停用）。大批次可分多次调用。复盘中断或回看有未读项时，任务保留，等待十分钟后再尝试。已完成的写入仍然有效。

### 图像生成 (`apps.drawing`)

如需让数字生命通过 `imagen` 生成或基于参考图修改、再创作图片（包括写实照片、插画、表情包和示意图，支持可选 `aspect_ratio` / `size`、最多 5 张作品库或聊天/动态事件里的参考图，以及可选透明背景），将 `apps.drawing.enabled` 设为 `true`，把 `apps.drawing.settings.baseUrl` 和 `apps.drawing.settings.model` 指向兼容 OpenAI 的 `/images/generations` 与 `/images/edits` 接口，凭据名称由 `apps.drawing.tokenEnv` 指定（默认 `MODEL_API_KEY`）。生成一张图要半分钟以上，完成后会作为一条观察回到数字生命那里；请求超过 `settings.timeoutMs` 即放弃。生成的图片保存在 `settings.dir`（默认是配置文件旁的 `data/drawings`，由 `apps.gallery` 自动继承），由作品库长期保存，不随聊天记忆过期清理。`drawing` 支持热重载，修改后执行 `apps reload drawing` 即可生效。生成次数不设上限，请自行留意接口额度。

### 自主生活 (`life`)

在 **管理 → 运行总览** 中开关自主生活，也可以用 `life on` 或 `life off`。新资料库默认开启。**运行配置 → 自主生活** 可设置是否允许虚构日常、是否在聊天安静时提供空闲时间，以及每天最多提供几次（默认 8 次）。程序会安排间隔，旧配置中的自定义间隔继续生效。`life.enabled` 只决定新资料库的初始状态。

TA 每天第一次因自主生活醒来时，会看到日期、星期、节日提示和未来 48 小时内到期的承诺，可以粗略安排两三件事。最近几天的计划有助于察觉机械重复。何时写日记由 TA 自己决定。虚构内容在经历或随笔上标记，旧的「虚构」记忆仍可查看和筛选。

TA 可以用 `schedule_activity` 的 `rest: true` 暂缓空闲唤醒和未点名群聊，也可以通过 `watch` 指定人物、会话或关键词，匹配时提前醒来并读到休息期间的群聊记录（[ADR-0016](adr/0016-hold-group-chat-while-resting.md)）。

在群聊、频道或话题里被 @、引用回复、戳一戳或触发 `watch` 后，TA 可以继续听大家聊，不用每句都点名。想继续睡时，TA 可以单独调用 `resume_rest`，也可以在发晚安的同时调用。每个会话分别计时，TA 连续五分钟没有参与，该会话的普通消息就会重新积压。原定起床时间和 `watch` 条件保持不变。想提前起床时，TA 可以用 `finish_activity` 结束休息计划。

`life.calendarMarkers` 控制当天第一次生活唤醒的节日提示，不随界面语言变化。`default` 和 `cn` 包含国际节日和中国节日，`international` 只保留国际节日，`none` 关闭节日提示。日期和星期仍按 `timeZone` 提供。

### 限额 (`limits`)

示例配置不限制每日调用次数、每小时行动次数和整轮思考的时长。下表各项可填正整数，或填 `null` 关闭该项限制。旧配置中省略的字段沿用默认值，包括每轮最多调用模型 16 次。

| 键 | 启用后 |
| --- | --- |
| `modelCallsPerDay` | 当天（按所选时区或系统时区的自然日 0 点起算）模型调用达到该次数后停止思考，压缩与记忆复盘的调用也计入；事件照常接收并等待。 |
| `actionsPerHour` | 一小时内超出的对外行动会被拒绝，并告知数字生命。 |
| `runTimeoutMs` | 超过设定的毫秒数就停止当前调用。已完成的步骤和行动回执会保留，只有尚未处理的消息会留到下次。复盘会保留阅读进度和已保存的记忆。 |
| `modelIdleTimeoutMs` | 主模型、复盘和压缩模型（含订阅渠道）默认最多等 `120000` 毫秒（2 分钟）。从等待首个数据开始，每收到一段数据就重新计时。本地模型开始输出较慢时可调大。 |
| `toolTimeoutMs` | 每次调用应用工具默认最多等 `300000` 毫秒（5 分钟），包括调用其他应用的时间。超时后可继续思考。已发出但未确认的行动会暂记为结果未知，收到明确回执或人工核实后更新。重试前请先核实。后台绘图不受影响。 |
| `maxTurnsPerRun` | 每轮思考或复盘分别计数，前台压缩和重试也占用次数。思考的最后一步如果还有空间，会提醒数字生命想回复就现在发。最后一批工具会执行完毕，行动回执会保留。只有还需要继续却用完了次数，才会记录为达到上限。 |

如果模型一直没有发来数据，单次调用连同服务重试和等待时间，最多只等一个超时周期（默认 2 分钟）。因无数据超时后，`maxRetries` 和 `compaction.retries` 都不会再次重试。只要持续收到数据，这一项就不限制整段回答的时长。较短的 `runTimeoutMs` 或服务自身的超时限制可能提前结束等待。

`debounceMs`（默认 1200）和 `maxDelayMs`（默认 4000）控制聊天安静多久后才开始思考（0 表示立即开始）。可选的 `groupDebounceMs` 和 `groupMaxDelayMs` 省略时默认沿用 `debounceMs` / `maxDelayMs`；设大一些（如 `8000` / `20000`）可合并未点名的普通群聊，同时保持私聊与直接点名快速响应。`maxPreemptions`（默认 2）是连续几次允许新的、直接对数字生命说的消息让它重新决定，0 表示关闭。

### 如何看健康诊断

`health` 命令和网页「诊断与评测」共用一套判定。查看总评 `status` 和按严重程度排序的 `issues`。只有 `bad` 会令 `ok` 为 `false`。在线时以常驻进程为准，离线检查只反映数据库中可确认的情况。

- **异常**（`bad`）包括无法访问数据库、连续两次遇到 SQLite 错误而无法保存记忆、主模型不可用、必需应用失败，以及可唤醒的事件等待至少 5 分钟且期间没有新的调度。配置的最长合并等待时间更长时按较长时间检查。休息暂存的群聊不计入停滞，私聊、点名和匹配唤醒条件的消息仍会计入。暂停、等待重试或额度恢复时不报队列停滞。
- **提醒**（`warn`）包括自动重试、每日额度用完、非必需应用失败、已搁置消息，以及生效记忆的索引被拒或一小时内重复失败。同一范围一小时内多次写入超限也会提醒，写入成功或腾出空间后解除。
- **正常**（`ok`）时仍可查看待处理事件、未确认行动、容量、零回忆经历和历史错误。单凭这些数量不会触发提醒。

### 思考停下来时

运行 `status` 或 `tasks`，查看 `health`。等待期间仍会接收消息。如果会自动恢复，`resumesAt` 会给出恢复时间（Unix 毫秒时间戳）。

- **模型不可用**（`model_unavailable`）时，请检查密钥、权限、接口地址和模型名称，或重新登录订阅账号。访问失败后，在当前配置中修正主模型或生效的密钥，系统会自动重试。环境变量优先于文件中的密钥。配置没变时，可用 `resume` 再试一次。
- **稍后重试**（`retrying`）时，系统会等到服务商指定的时间。没有指定时间时，先等约 30 秒，之后每次加倍，最长等 15 分钟。用 `resume` 可以提前结束本地等待，订阅账号仍需等到冷却期结束。
- **今日次数已用完**（`budget_exhausted`）时，系统会在 `timeZone` 所设时区的次日零点恢复。

如果服务商拒绝了消息、思考超时或失败原因不明，系统会把这批消息逐条重试。单独重试仍失败的消息会被搁置，其他对话可以继续。`health.quarantined` 显示已搁置的消息数量，思考恢复正常后仍可查看。重启会保留这些消息。可以让消息重新排队，也可以跳过，跳过的消息不会算作已读。

如果不同消息单独重试时接连失败，请检查模型或网关。`resume` 会结束本地等待，继续处理队列。重启、换密钥或恢复运行都会保留已搁置的消息。需要重试时，可在「诊断与评测」里选择消息，或执行 `events retry <ID>`。如果换用新的工作上下文解决了拒绝问题，系统会自动重试上一条受影响的消息。详见 [ADR-0038](adr/0038-recover-attention-and-quarantine-failing-events.md)。

### 会话策略 (`policies`)

可选的 `policies` 允许运营者按会话粒度限制思考与外发动作，同时完整保留感知（[ADR-0011](adr/0011-perceive-all-snowluma-push-events.md)、[ADR-0030](adr/0030-conversation-action-policies-and-ignored-actors.md)）：

- `policies.conversations` 将规范会话标识、四段通配符（如 `qq:123:group:*`）、会话类型（`group`、`private`、`channel`、`thread`）或 `*` 映射为 `"normal"`、`"addressed-only"` 或 `"observe-only"`（按精确度优先匹配）。受限会话的事件照常感知与存储；未点名消息不会唤醒思考，而 `observe-only` 会话中的外发社交动作会被清晰拦截，不修改核心人格。
- `policies.ignoredActors` 列出规范人物标识（如刷屏机器人 `"qq:user:2854196310"`），其消息按环境事件静默留存，不触发思考。

## 人设与系统提示词

在 `persona.md` 中描述数字生命的身份、世界观、性格和初始偏好。示例人设（[中文](../persona.example.zh.md) · [English](../persona.example.md)）提供可逐段删改的完整角色，以及常见表达和相处习惯的写法。这些是可发展的初始倾向，不是所有人物都必须遵守的表达模板；平台活动和使用说明由各应用提供，不必写进人设。

在 **人格与提示词 → 行为偏好** 中描述你希望 TA 怎样参与聊天。保存后，偏好会写入 `systemPolicyFile` 指向的文件，取代[默认行为偏好](../src/prompts/kernel/policy.default.md)。[内核协议](../src/prompts/kernel/protocol.md)仍随程序更新。手动配置时请使用独立的非空 UTF-8 文件，放在应用数据目录之外，与人设、凭据、数据库及完整模板分开。

旧配置的 `systemPromptFile` 继续优先生效，网页只读展示完整模板。选择「停用完整模板」后，会恢复已有的行为偏好或默认偏好，原文件保留在磁盘上。两个文件都配置时须保持可读。如果手动维护完整模板，请保留 `{{persona}}` 和独占一行的 `<!-- current-context -->`。保存后重启常驻进程生效。内置提示词变更会开启新的工作上下文，已有长期记忆保留。

更换凭据路径后，旧凭据仍是私有文件。不要把它用作人设、策略或完整模板。程序会拒绝包含 v1 凭据结构的文档，即使文件已改名或另有链接。

## 终端管理

构建后，使用 `npm start -- <命令> --config config.json` 执行以下命令：

| 命令 | 用途 |
| --- | --- |
| `validate` | 离线检查配置、应用（`settings`、`accountIdPattern`、`tools`、`provides`/`requires`、`permissions`、`views`）、模型与凭据 |
| `apps install <来源...>` | 离线安装应用包（官方包 ID、本地目录、`.tgz`/`.tar.gz` 压缩包或 Git 地址，写入 `.qiuyue-apps.lock.json`） |
| `apps upgrade [ID\|all]` / `apps remove <ID>` | 按记录来源升级已安装包，或卸载包代码（完整保留 `data/apps/` 与 SQLite 历史） |
| `apps packages` | 查看已安装应用包（含 SHA-256 完整性校验）与官方可安装包列表 |
| `apps list` / `apps status` / `apps jobs` | 查看已配置/运行中的应用实例、待应用修改、诊断信息及运行中/定时的后台应用任务 |
| `apps reload [ID\|all]` | 在思考间隙热重载可热重载的应用实例，无需重启常驻进程 |
| `apps migrate [--dry-run]` | 停机一次性将旧版 `adapters`/`plugins`/`extensions` 配置迁移为统一 `apps` 格式 |
| `status` / `logs` / `health` | 查看持续状态、实时/历史运行记录（含 `embodiment` 状态项）或运行、记忆与应用健康诊断 |
| `actions unknown` / `actions show <ID>` | 查看未确认行动列表或单条回执。CLI 和 WebUI 健康报告只返回数量（`unknownActions.count`）。单凭回执缺失不会将实例标为异常。 |
| `actions resolve <ID> --status <success\|failed>` | 记录已核实的结果，不会重发。命令行还可以附上原因码和备注。无法确认时保留原状即可。 |
| `events quarantined` | 查看已搁置的消息和脱敏预览 |
| `events retry <ID>` / `events dismiss <ID>` | 重新处理或跳过一条已搁置的消息 |
| `tasks [list]` / `tasks cancel <thought\|review\|compaction>` | 查看当前内核任务、事件队列、休息/唤醒状态与后台应用任务，或取消正在运行的内核任务 |
| `backup [--out <目录>] [--keep <N>]` | 创建 Life Snapshot v2 在线热备份（SQLite `VACUUM INTO`、作品库、WAL 安全的按实例 `appsDataDirectory`、配置、提示词与静态 `installedApps` 清单，严格排除凭据文件） |
| `backup inspect <目录>` | 离线检查并校验生命快照（支持 `v1` 与 `v2`）且不修改磁盘 |
| `restore <目录> [--dry-run] [--yes]` | 离线预览（`--dry-run` 或省略 `--yes`）或执行（`--yes`）带租约检查的生命快照恢复（目标存在时先做安全备份、清理 `-wal`/`-shm`、复核 `PRAGMA integrity_check`、提示缺失应用包，且绝不触碰凭据文件） |
| `pause` / `resume` | 暂停或恢复数字生命 |
| `life on` / `life off` | 开启或关闭自主生活 |
| `memory search <查询>` | 搜索记忆和个人笔记 |
| `memory show <ID>` | 查看记忆及其来源 |
| `memory weaken <ID> [ID...]` | 降低自然想起的机会，保留主动查阅能力 |
| `memory retire <ID> [ID...]` | 停用当前记忆，保留历史和来源 |
| `memory restore <ID> [ID...]` | 恢复主动停用且未被修订取代的记忆 |
| `memory correct <ID> <内容>` | 修正当前记忆并保留旧版本 |
| `person link\|unlink\|list` | 查看或调整同一个人的账号关联 |

执行 `npm start -- help` 可查看全部命令，包括记忆管理命令。修改核心配置或需重启类应用（`qq-bot`、`telegram`、`discord`）后需重启常驻进程。

### 跨账号认人

数字生命可根据对话线索，用 `link_person` 自主关联两个实际参与过互动的账号，认错时用 `unlink_person` 纠正。仅在消息里提到昵称或账号 ID 不算见过该账号。关联后，印象和记忆检索立即互通。同一个人出现在群里，也不代表可以公开私聊内容。

在「记忆 → 人物与印象」打开人物详情，可查看直接关联和传递关联。也可运行 `npm start -- person list` 查看账号对和分组。认错时，点击「解除关联」，或把列出的两个标识填入 `npm start -- person unlink <refA> <refB>`。如果还有其他路径连通两个账号，它们仍共享印象。最后一条路径断开后，各账号恢复独立，原有记忆不变。

### 生命快照备份与离线恢复

`backup` 会生成便携、可校验的 **Life Snapshot v2** 目录，包含 `manifest.json`、`life.sqlite`（`VACUUM INTO`）、`config.json`、`personaFile`、`systemPromptFile`、`systemPolicyFile`、`drawings/`、按实例备份的 `apps-data/`（对其中的 SQLite 如 `stickers.sqlite` 同样采用 WAL 安全备份），以及静态扫描的 `installedApps` 清单。

热备份会排除运行配置和磁盘配置中指定的凭据文件。如果配置在备份过程中改变，请重新备份。模型认证信息应通过 `apiKeyEnv` 引用。配置校验和备份会拒绝 `Authorization`、`X-Api-Key`、`Cookie` 等常用敏感请求头。不要把密钥写入自定义请求头、其他配置字段或应用数据。请将快照作为私有数据保管。

恢复期间，启动和离线写入会因数据库锁被拒绝。等恢复结束后再重试。若进程异常退出后留下 `<数据库路径>.restore.lock`，请先核对锁文件中的进程信息及数据库状态，确认没有活动操作后再清理遗留锁。

```bash
npm start -- backup --keep 5 --config config.json
npm start -- backup inspect data/backups/<快照目录> --config config.json
# 先停止常驻进程，预览恢复计划后再追加 --yes 执行：
npm start -- restore data/backups/<快照目录> --dry-run --config config.json
npm start -- restore data/backups/<快照目录> --yes --config config.json
```

`restore` 在写入磁盘前会校验快照的 `PRAGMA integrity_check` 并拒绝在常驻进程持有 SQLite 租约时执行；若目标已有配置或数据库，会先自动创建恢复前安全备份，替换 `life.sqlite` 前清理陈旧 `-wal`/`-shm` 伴生文件，恢复后复核数据库完整性，列出恢复后配置引用但尚未安装的应用包，且**绝不**覆盖或删除 `credentialsFile`。同时向后兼容 `v1` 与 `v2` 快照清单。

若设置了独立策略，快照及恢复前安全备份会保存 `system-policy/<文件名>`，并在清单中记录 `policySha256`。跨系统迁移时，建议在配置目录内使用正斜杠（`/`）相对路径；快照中无歧义的便携 Windows 反斜杠相对路径会在恢复时规范化，跨机绝对路径、越界路径或有歧义路径则直接拒绝且不修改磁盘。检查会拒绝策略缺失、摘要不匹配或目标冲突的快照。旧快照若只保存了策略路径，请在原环境找回对应版本的策略文件，使用新版重新备份。没有策略配置的旧快照继续适用。回退到不支持此清单项的旧程序前，请保留旧程序可读的备份及单独的策略文件。

配置写了 `systemPromptFile`，快照就必须包含对应的完整模板，即使同时设置了独立策略。热备份、检查、预演和恢复都会核对文件名和必需的模板标记。如果旧快照漏掉了模板，请先在来源端找回原文件，再重新备份。

在「运行总览」中停机，等停止任务结束后，进入「维护 → 备份与恢复」预演并确认恢复。列表检查、预演与确认由独立本地进程执行，每次恢复前都会重新校验。恢复后管理页重新连接到快照指定的数据库和控制端点，实时订阅也会重连。若提示需重开，请退出并重新启动管理页进程或桌面应用。若结果未确认，先检查磁盘状态和 `pre-restore-*` 安全备份，再决定是否重试。

命令行和管理页在预演、确认时都会检查目标控制地址。若地址已被占用，先核对所属配置。若当前策略或模板已丢失、为空，或同一路径在新旧配置中分别用作策略与完整模板，请先补全文件或改用独立路径，再重新预演，以便安全回退。

升级时请同时更新常驻进程和管理端。每次连接和重连都会核对配置与数据库路径。若旧进程无法确认归属，请用原来的服务管理方式停止它，再启动同版本进程。

`socket` 的绝对路径按 UTF-8 计算，Linux 最多 107 字节，macOS 最多 103 字节。如果配置目录很深，请在自己的私有目录中选一个更短的绝对路径。Windows 命名管道不受影响。

在管理页修改 `database` 或 `socket` 前，请先停机，等停止任务结束，保存新路径后再启动。管理页会切换读取的数据库和实时连接，启动前再次核对路径。若地址或数据库被占用，请先确认归属。无法安全切换时，请重新打开管理页进程。

### 具身状态遥测

内核会通过监控事件流输出规范化、去重后的生命周期阶段事件（`idle`、`thinking`、`acting`、`resting`、`paused`、`reviewing`，条目类型 `kind: "embodiment"`、`id: "embodiment:state"`），可通过 `npm start -- logs --follow --config config.json` 订阅，并在 WebUI 总览页展示为实时**状态（Phase）**徽章，同时可供外部具身或浮层客户端消费而无需轮询数据库。

### 回放记忆

`replay` 回放过去的时刻，看当时的思考能看到哪些记忆：用的是那一刻持有的记忆，和思考现在运行的代码。它只读数据库，可以在常驻进程运行时执行；只对样本里的消息做 embedding，并把这些向量存到 `<样本文件>.vectors.json`。

```bash
npm start -- replay data/eval/cases.json --config config.json
```

样本文件是一个 JSON 数组，和私有数据放在一起。每个样本有 `id`；`triggers`，那次思考看到的事件 ID；`gold`，写下了这一刻所需内容的记忆 ID（任一版本均可）。当时没有任何记忆写下它时，`gold` 留空。`query` 是主动回忆时会用的查询，`did` 是数字生命当时实际的表现（`used`、`missed`、`wrong`），`where` 和 `note` 供标注者自己使用。把一条记忆写进 `gold` 前先读它：引用了某条事件不等于写下了那里发生的事。

每个样本的结果是 `supplied`（作为个人发展随思考提供）、`recalled`（自己想起）、`listed`（标题随思考列出，读一次即可）、`findable`（只有主动回忆能找到）、`missed`（持有但两者都够不着）或 `unrecorded`（没有记下）。报告只含 ID、计数、相似度和名次，不含记忆或消息的内容。

### 实时界面

```bash
npm start -- tui --config config.json
```

退出实时界面不会停止常驻进程。

实时界面默认以交流为主：收到的消息和数字生命的对外行动在一轮结束后仍然可见，工具过程与模型输出按需展开。模型输出标明“未发送到聊天”，消息行动分别显示已发送、等待远端回执、失败或结果未知。长正文默认预览八行，可展开全文。顶部显示连接与暂停状态，底部显示当前步骤耗时和上下文用量；配色适应终端的浅色、深色背景。新收到但尚未进入模型的事件放在待纳入区域。超过两分钟没有新输出会提示“等待较久”，这不代表已经确认卡住。

用 `Alt↑↓` 选择记录、`Tab` 展开详情，或用 `/details` 查看完整记录和流式进度；`/filter errors` 查看失败和结果未知的记录，`/filter all` 清除筛选。输入 `/` 浏览管理命令，用 `↑↓` 选择、`Tab` 补全，再按回车执行；`Esc` 关闭候选列表并保留输入。`/status` 查看调用与行动统计，`Esc` 关闭状态或帮助。

## 管理网页

```bash
npm start -- webui --config config.json
```

用网页完成同样的管理：实时状态、具身阶段遥测与时间线；内核任务监控（`GET /api/tasks`、`POST /api/tasks/cancel`）、应用运行健康与 Life Snapshot v2 热备份；暂停与自主生活开关；配置（含 `identity.name`、限额与会话策略）；统一应用/账号（8 种 OS 分类、能力/权限徽章、声明式只读应用视图、`local-chat` 社交桥接与全平台接口权限）；记忆/日记/人物（含跨平台人物关联）；人格文件与数字生命自己的发展；系统提示词；模型供应商与费用/用量分析；离线评测与记忆回放；以及单独存储的凭据。它独立于常驻进程运行，永不执行外部应用代码（[ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)），常驻进程重启时网页不断开；配置需要迁移或修复时也能打开网页处理。

- **访问：** 监听 `webui.host`:`webui.port`（默认 `127.0.0.1:8848`）；从其他机器访问请用 SSH 隧道，例如 `ssh -L 8848:127.0.0.1:8848 <服务器>`。将 `webui.tokenEnv` 指定的凭据值（默认名称 `WEBUI_TOKEN`）粘贴到登录框；凭据名称本身不是令牌。如果未配置令牌，每次启动会在终端或服务日志中打印临时令牌，将它粘贴到登录框即可。URL 查询参数中的令牌不再用于登录。
- **此刻**把生活记录、最近对话、接下来的安排和持续在做的事放在一起。「最近动态」展示最近四条自主动态，「全部动态」可以按类型筛选。选择「今天」或「昨天」可直接翻阅当天最新六条生活记录，点「按日回看」打开完整记录。安排按资料库配置的时区分日，标出承诺和已进入队列的事项。此浏览器按当前资料库记录最新可见动态的时间，标出上次看到的位置。切换页面时，私聊草稿只留在当前标签页内存中。顶栏还可打开**对话**、**生活记录**、**作品**和**记忆**。从对话中点联系人的头像，可直接查看**记忆 → 人物与印象**。普通聊天消息属于社交请求，暂停和恢复思考请用**管理 → 运行总览**（[ADR-0003](adr/0003-separate-runtime-control-from-social-requests.md)）。
- **记忆 → 习惯与惯例**分别列出数字生命养成的习惯和观察到的共同做法。选择一个会话，可同时查看全局和该会话的条目。展开条目后，点「查看当时的生活记录」回看形成或修订的经过。人物印象在「人物与印象」中，已停用的条目可在「全部记忆 → 历史」中恢复。
- **应用**默认显示「快捷打开」，可直接访问运行中的应用视图。切换到「应用与账号」添加实例、配置账号或设置权限。在「应用市场」浏览、安装、更新和卸载应用包。
- **管理 → 运行总览**提供服务控制、自主生活开关、异常提示、用量和备份入口。查看实时诊断和历史事件请打开「日志与追踪」。
- **管理**含「模型与凭据」「人格与提示词」和「运行配置」。在主模型旁可直接设置或更换密钥。配置项支持按名称和字段名搜索。时长可选毫秒、秒、分钟或小时，保存为毫秒。原始 JSON 修改先应用到草稿，再检查并保存。文件版本冲突时可保留草稿核对，或放弃后加载最新配置。
- **维护 → 用量与费用**提供按配置时区统计的今日用量、24 小时、7 天和 30 天趋势及计费单价（`data/webui/pricing.json`）。在「备份与恢复」中可创建 Life Snapshot v2 在线热备份、查看应用数据与安装清单，或离线恢复快照。
- **诊断与评测**可查看应用健康、内核任务和未确认行动，取消进行中的思考、复盘或压缩。评测历史和回放草稿分别保存在 `data/webui/eval-history.json` 和 `data/webui/replay-drafts.json`。
- 在**诊断与评测 → 行为评测**中，先选主思考或记忆复盘用例，再点「选择模型与配置」，就能从已保存的供应商、ChatGPT 订阅或 DeepSeek 账号另选模型并调整思考强度。切换用例时会保留选择，点击「恢复默认」或离开评测页后重置。评测使用模拟对话，会实际调用所选模型，不会改写日常运行配置。
- 右上角**外观**提供暖柿、月夜、暮紫、晴岚、秋枫五套主题、六组强调色和自定义 HEX 颜色，支持浅色、深色和跟随系统。偏好保存在浏览器中，立即生效。小屏通过顶栏切页，进入管理后可打开左上角菜单，主要标签页支持刷新和后退。「管理」和「维护」可以收起，浏览器会记住你的选择。当前页面所在的分组会自动展开。
- **保存：** 每次保存都按常驻进程的方式校验配置；如果文件在网页读取后被其他地方改过，会拒绝保存；配置、人格和提示词的历史版本保存在 `data/webui/history`。凭据不保存旧值，只在凭据文件中记录最近 100 次变更的名称、时间和操作。支持热重载的应用可在「应用 → 应用与账号」点击「热重载」使设置生效，需重启类应用（`qq-bot`、`telegram`、`discord`）和核心设置仍在重启常驻进程后生效。网页显示实际运行版本、待应用修改和重载结果。保存前请查看对工作上下文的影响。
- **行为偏好**支持预览最终提示词，预览会屏蔽已知密钥。首次保存通常会在配置旁创建 `system-policy.md`，已有同名文件时会另取文件名。恢复默认偏好会保留原文件。
- **重启：** 把 `webui.service` 设为常驻进程的 systemd 用户服务名（例如 `qiuyue-digital-life.service`），就能在网页上启动、停止和重启它。重启可以等到没有思考和记忆整理在进行时再执行。
- 在**运行总览 → 日志与追踪**中点**查看原始日志**，可查看最近 300 行日志和 80 条追踪记录，敏感字段已脱敏。桌面端会把常驻进程的输出写入数据库旁的 `runtime.log`。自行启动时可运行 `npm start -- run --config config.json >> data/runtime.log 2>&1`，或在服务单元中做同样的重定向。即使日志文件为空，仍可查看数据库中的追踪记录。
- **凭据：** 网页会自动发现核心模型、embedding、WebUI 与所有已配置应用实例声明的凭据（`tokenEnv`、`traits.account.defaultTokenEnv` 以及 Schema 中的 `credential: true` 字段），展示掩码和来源；外部环境提供的凭据只读，新值只写入 `credentialsFile`。连接测试按与常驻进程相同的优先级读取最新文件；可热重载应用的凭据可通过重载对应实例生效，需重启类应用与核心模块的凭据仍需重启常驻进程，修改网页登录令牌还需重启管理网页。
- **供应商：** 网页把供应商端点保存在 `data/webui/providers.json`；选用某个供应商时，会把它的地址、API 和密钥变量复制到当前选择的主思考、复盘、压缩模型，或 `embedding`、`apps.drawing`。常驻进程只读 `config.json`。

### 私聊

在**对话**里打开置顶的本地私聊。默认私聊使用第一个已启用的本地对话实例及其默认发言人。托盘的**迷你聊天**和已配对浏览器也使用这个身份，可以翻看最近 200 条可见消息、发送文字和图片、查看画作和播放语音。暂停时可以留言，离线时只能查看保留的记录。

- 在主窗口右上角的**桌面陪伴与提醒**或浏览器的**消息提醒**中开启**私信提醒**。只提醒默认私聊中的新消息，隐藏姓名和正文。关闭页面后需要重新开启。
- **作品 → 共同作品**展示最近确认分享到默认私聊的画作。打开作品即可查看来历，包括明确引用的原图、旧作和对话片段。最多展示 24 件作品，每件最多 12 个片段。缺失或无法核实的来源会略过。
- 在**生活记录 → 近七天**回顾近期活动、查看离开期间的摘要或生成分享卡。

#### 连接自己的另一个浏览器

已配对的浏览器可以查看默认私聊和共同作品，并以你的身份发言。只连接自己的可信设备。

1. 打开**应用 → 应用与账号**，在默认的本地对话卡片上点**浏览器配对**，输入设备名称并生成一次性连接码。新码会替换旧码，5 分钟有效。
2. 在未登录管理工作台的独立浏览器环境中打开 `/chat`，粘贴连接码。服务默认只监听本机。另一台设备需先建立安全隧道，再使用隧道对应的地址。请勿把工作台直接暴露到公网。
3. 在私聊窗口右上角点断开按钮，或回到**浏览器配对**撤销授权。最多同时连接 8 个浏览器，授权最长 24 小时。重启管理服务或恢复快照会清除授权。默认私聊或身份切换后需要重新连接。单独登录管理页会在该浏览器授予管理权限。

#### 配置群聊参与

在**应用 → 应用与账号**中，点击聊天账号所在行的**群聊参与**，即可查看该账号的会话。要查看所有账号的会话或在接入账号前设置策略，点击**应用**页右上角的**群聊参与**。也可从**运行配置 → 会话策略与过滤**进入。

选择最近的群、频道或话题，也可以填入应用提供的标准会话标识。右侧示例不会发到平台。选择参与方式并检查变更，确认后才保存。按页面提示让策略生效，再按平台流程加入群聊。三种方式都会接收并保存消息，模型处理可能涉及外部服务。被点名时才唤醒仍允许主动发言，若要完全阻止发言，应选择只看。详见[会话策略](#会话策略-policies)。

### 模型计费单价

在「用量与费用 → 计费单价」中，点「自动补齐单价」可补齐当前时间范围内缺价的模型，也可以为单个模型点「获取单价」。网页优先读取已配置供应商 `/models` 列表中的 OpenRouter `pricing` 或 LiteLLM `model_info` 单价。没有可用报价时，网页会匿名下载 [OpenRouter 目录](https://openrouter.ai/docs/guides/overview/models)，在本地匹配模型 ID。

美元基础价可能与实际账单不同。报价未单列缓存读或缓存写单价时，对应项默认填 0，可手动修改。替换已有单价前会请你确认。核对每百万 tokens 的价格后，点「保存单价」更新本地估算。其他币种需手动填写。

## 作品库

顶栏的「作品」展示自己生成的图片，支持搜索、日期/来源/标签筛选、收藏、归档、下载和删除。生成成功即保存原图和创作信息，不依赖发送成功；关闭 `apps.drawing` 后仍可使用旧作。`gallery` 是默认开启、可单独热重载的内置单例应用，默认继承 `apps.drawing.settings.dir`（缺省为 `data/drawings`，亦可在 `apps.gallery.settings.dir` 显式覆写）。模型使用 `search_drawings` 查找、`view_drawing` 看图、`update_drawing` 整理（含 `reference: true` 标记可复用的设定图或风格参考锚点），再把永久引用 `drawing:<uuid>` 交给任意支持图片或媒体附件的已安装应用工具（如聊天附件、动态分享或表情收藏）。提示词与实际画面描述分开记录，语义检索复用 embedding，接口不可用时回退关键词。

图库条目以目录记录为准。启动时恢复已跟踪的中断生成任务和未完成的删除操作，不再导入旧事件或未登记的图片文件；已有目录记录和原图继续可用。归档可恢复；删除会永久清除图片、缩略图和搜索索引，并在历史中保留已删除状态。服务停止时仍可浏览和下载，修改需要服务和 `gallery` 应用运行。`apps.gallery: false` 停用图库工具和索引，不删除作品。新增内置代码需要重新构建并重启一次，之后可用 `apps reload gallery` 应用开关与设置变更。

### 旧版清理任务

升级会保留既有删除标记，继续处理旧版已确认的文件清理任务。可用 `npm start -- health` 检查待清理项。启动或重载持有数据的应用以完成清理。若图库文件被移动或替换，先恢复原件并核对目录权限，再重启或离线运行 `npm start -- status` 重试。旧任务完成前，涉及这些数据的新备份及恢复前安全备份仍受保护。记忆操作不会产生新的清理任务。

## 应用与迁移

所有预装系统应用与已安装应用包均由 `config.json` 的四个顶层字段统一管理：`appsDirectory`（默认 `"apps"`）、`appsDataDirectory`（默认 `"data/apps"`）、`appReloadTimeoutMs`（默认 `120000`）与 `apps`。

- **预装系统单例应用（`src/apps/`，5 个）：** `drawing`、`gallery`、`web-reader`、`web-search` 与 `workspace`（[ADR-0033](adr/0033-move-all-chat-apps-to-packages.md)、[ADR-0034](adr/0034-digital-life-operating-system-architecture.md)）。
- **可安装应用包（`packages/`，11 个官方包）：** 聊天平台（`local-chat`、`discord`、`telegram`、`qq-bot`）、生活/媒体应用（`bilibili`、`xiaohongshu`、`rss`、`youtube`、`music`、`voice-tts`）与受控 MCP 桥接（`mcp-bridge`），可通过 `apps install|upgrade|remove|packages` 或 `npm run app:install -- <id...>` 管理（可用 `--list` 查看全部包，自定义目录加 `--dir <路径>`）。
- **应用包指南：** 接入配置、权限与媒体详情见 [`packages/local-chat/README.zh.md`](../packages/local-chat/README.zh.md)、[`packages/discord/README.zh.md`](../packages/discord/README.zh.md)、[`packages/telegram/README.zh.md`](../packages/telegram/README.zh.md)、[`packages/qq-bot/README.zh.md`](../packages/qq-bot/README.zh.md) 与 [`packages/mcp-bridge/README.zh.md`](../packages/mcp-bridge/README.zh.md)（所有官方应用包均为 MIT 许可且零外部运行时依赖；第三方应用如独立仓库 `qiuyue-app-snowluma` 通过 `apps install` 从外部安装，见 [ADR-0035](adr/0035-remove-snowluma-and-add-official-qq-bot.md) 与 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)）。
- **离线迁移：** 使用旧版 `adapters`、`plugins`、`extensions`、`web`、`drawing` 或 `snowluma` 顶层键的安装，需先停止常驻进程和管理网页，使用 `npm run app:install -- <id...>` 安装旧配置引用到的官方聊天平台应用（`discord`、`telegram`；若含旧 `snowluma` 配置，请先构建独立 `qiuyue-app-snowluma` 并通过 `apps install` 安装其 `dist/`），用 `npm run dev -- apps migrate --dry-run --config config.json` 预览后执行 `npm run dev -- apps migrate --config config.json`（自动生成 `0600` 备份并完整保留 SQLite 历史），再启动新版。

完整配置、工具命名、权限、App SDK v3 开发与[停机迁移说明](apps.zh.md#offline-migration)见[应用与账号说明](apps.zh.md)；B 站、小红书、RSS、YouTube、音乐与歌词、语音合成以及内置多后端联网搜索的详细说明见[外部线上生活](online-life.zh.md)。
