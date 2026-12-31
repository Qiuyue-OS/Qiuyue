# 外部线上生活

[返回 README](../README.zh.md) · [English](online-life.md)

B 站（`bilibili`）、小红书（`xiaohongshu`）、RSS（`rss`）、YouTube（`youtube`）、音乐与歌词（`music`）以及自定义语音合成（`voice-tts`）是秋月 OS 提供的官方**生活与媒体应用（Life & Media Apps）**，与 5 个内置系统应用（`web-reader`、`web-search`、`drawing`、`gallery`、`workspace`）共同运行在 OS 应用层（[ADR-0034](adr/0034-digital-life-operating-system-architecture.md)）。这六个应用遵循统一的 **App SDK v3**（`apiVersion: 3`），提供发现、阅读、本地记录、媒体感知、声明式只读 WebUI 视图，以及通过标准 `messaging.*` 能力协议（`messaging.sendLink` / `messaging.sendVoice`，支持 `local-chat`、`discord`、`telegram` 与 `qq-bot`）的按需分享；空闲时是否使用、记住什么、是否与别人分享，仍由单一主思考过程自主决定。没有独立的平台 AI 会话或强制浏览定时器。

## 安装与启用

官方生活与媒体应用源码均位于 `packages/` 下（`bilibili`、`xiaohongshu`、`rss`、`youtube`、`music`、`voice-tts`），全部声明 `multiInstance: true`、`reload: "hot"` 且默认关闭（`defaultEnabled: false`）。多后端联网搜索属于内置系统应用 `src/apps/web-search/`，聊天平台应用（`local-chat`、`discord`、`telegram`、`qq-bot`）同样位于 `packages/` 下，配置与权限见[应用与账号说明](apps.zh.md)。这些外部应用包未安装并启用时不会出现在工具或生活活动中。

推荐使用统一安装命令按需安装到 `appsDirectory`（默认是 `config.json` 旁的 `apps/`）：

```sh
npm run app:install -- bilibili xiaohongshu rss youtube music voice-tts
# 或仅安装需要的包（自定义 appsDirectory 时附加 --dir <路径>）：
npm run app:install -- rss youtube
```

如需手动构建并复制，也可直接运行 `npm run build:apps`：

```sh
npm run build:apps -- bilibili xiaohongshu rss youtube music voice-tts
mkdir -p apps/bilibili apps/xiaohongshu apps/rss apps/youtube apps/music apps/voice-tts
cp -R output/apps/bilibili/. apps/bilibili/
cp -R output/apps/xiaohongshu/. apps/xiaohongshu/
cp -R output/apps/rss/. apps/rss/
cp -R output/apps/youtube/. apps/youtube/
cp -R output/apps/music/. apps/music/
cp -R output/apps/voice-tts/. apps/voice-tts/
```

产物位于 `output/apps/<id>/`，每个目录包含 `index.mjs`、`app.json` 与 `catalog.json`，不依赖源码目录或其他应用。从旧版配置升级的用户请先按[停机迁移说明](apps.zh.md#offline-migration)执行 `apps migrate` 并重编主程序与外部应用。此后安装或更新这些应用包只需重新运行 `npm run app:install -- <id>`（或替换 `apps/<id>/`）并热重载，不必改动或重编译主程序。

在管理网页的「应用 → 应用与账号」点击 **「+ 添加实例」**，选择 **B 站**、**小红书**、**RSS**、**YouTube**、**音乐与歌词** 或 **自定义语音合成**，填写实例 ID（如 `bili_main`、`bili_alt`、`xhs_main`、`rss_main`、`yt_main`、`music_main`、`voice_main`）、所需的凭据名与设置，保存后点击对应实例的「热重载」即可。也可以直接在 `config.json` 的 `apps` 中配置（同一平台支持同时配置多个独立账号或端点实例）：

```json
{
  "appsDirectory": "apps",
  "appsDataDirectory": "data/apps",
  "apps": {
    "bili_main": {
      "app": "bilibili",
      "accountId": "2334455",
      "tokenEnv": "BILIBILI_COOKIE",
      "tools": { "allow": "*", "deny": [] },
      "settings": { "requestsPerDay": 120 }
    },
    "bili_alt": {
      "app": "bilibili",
      "enabled": false,
      "accountId": "9988776",
      "tokenEnv": "BILIBILI_ALT_COOKIE",
      "tools": { "allow": "*", "deny": ["like"] },
      "settings": { "requestsPerDay": 60 }
    },
    "xhs_main": {
      "app": "xiaohongshu",
      "enabled": false,
      "tokenEnv": "XIAOHONGSHU_TOKEN",
      "settings": { "baseUrl": "http://127.0.0.1:18060" }
    }
  }
}
```

```sh
npm run dev -- apps reload bili_main --config config.json
npm run dev -- apps reload xhs_main --config config.json
# 或一次性热重载所有可热重载的实例
npm run dev -- apps reload all --config config.json
```

所有 `multiInstance: true` 应用的工具都严格使用 **`<instanceId>__<op>`** 命名空间（即使只配置了一个实例也不省略前缀），以便后续新增同平台第二个账号时不会重命名已有工具或触发意外的上下文重置。各实例之间隔离各自的 `tokenEnv`、SQLite 存储（`app:<instanceId>:*`）、数据目录（`data/apps/<instanceId>/`）以及 `tools.allow` / `tools.deny` 操作权限。

这些外部应用默认关闭、分别控制，不依赖内置 `web-reader` 或 `web-search` 的开关。关闭后工具和生活选项一起撤下，原有阅读历史保留。数字生命在空闲时自己去逛还要有自主生活模式（默认开启）；如果关掉了，启用外部应用不会把它重新打开。聊天中遇到链接仍可按当前情境决定是否阅读。

管理页与离线 `validate` 直接读取各应用的静态 `app.json` 与 `catalog.json`（不执行外部代码，[ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)），无需启动实例即可展示名称、说明、设置表单、接口权限勾选表与凭据名称。请求超时、请求间隔、每日请求上限和限流后的冷却时间都属于实例 `settings`；校验在加载候选实例时进行，失败保留正在运行的版本。设置与凭据可通过 `apps reload` 热重载生效；工具声明、活动指令或 `contextVersion` 变化时才更新工作上下文。

卸载时先将对应实例设为 `enabled: false`（或从 `config.apps` 移除）并热重载，再移走 `apps/<id>/` 并执行一次 `apps reload all`。其他应用、聊天账号与记忆系统继续工作。原有经历、SQLite 实例存储与 `data/apps/<instanceId>/` 不会随卸载删除，之后以相同实例 ID 重装仍可续读。

### RSS 与 YouTube

按上方命令安装 `rss` 和 `youtube`，或在桌面端选择预置的离线包。将需要的实例合并到 `config.json` 的 `apps` 中并重载。以下示例订阅了 [arXiv](https://info.arxiv.org/help/rss.html) 和 [Google for Developers](https://www.youtube.com/channel/UC_x5XG1OV2P6uZZ5FSM9Ttw)，无需密钥或 Cookie。

```json
{
  "apps": {
    "rss_main": {
      "app": "rss",
      "settings": {
        "feeds": [
          { "id": "arxiv_ai", "title": "arXiv AI", "url": "https://rss.arxiv.org/rss/cs.AI", "tag": "research" }
        ]
      }
    },
    "yt_main": {
      "app": "youtube",
      "settings": {
        "channels": [
          { "id": "UC_x5XG1OV2P6uZZ5FSM9Ttw", "title": "Google for Developers" }
        ],
        "preferredCaptionLangs": ["en", "zh-Hans", "zh-Hant", "ja"],
        "apiKeyEnv": "YOUTUBE_API_KEY",
        "enableYtDlp": false
      }
    }
  }
}
```

#### RSS 订阅

- `feeds` 默认为 `[]`，可配置最多 50 个公开 HTTP(S) 地址。每个订阅源需要唯一 ID，由 1 至 48 个英文字母、数字、连字符或下划线组成。`title` 和 `tag` 可选。添加订阅源后，RSS 才会出现在空闲活动提示中。`rss_main__feeds` 列出各源的最近拉取时间和错误。
- `rss_main__browse` 默认检查所有订阅源，可用 `feed_id`、`tag` 和关键词 `query` 筛选。每个 RSS 2.0、Atom 1.0 或 [JSON Feed 1.0/1.1](https://www.jsonfeed.org/version/1.1/) 源最多解析 50 条，浏览结果只包含预览。
- 给 `rss_main__read` 传入已发现的 `id` 或公开文章 `url`，优先读取源内完整正文。如果只有不足 400 字的摘要，应用会尝试提取原网页正文。如果只能读到摘要，`summaryOnly` 和 `warnings` 会明确说明。每页最多约 9,000 字，再次调用可续读，也可用 `offset` 指定位置或传 `restart: true` 从头读。阅读结果最多包含 12 个图片地址，可用 `sourceId` 和其中一个地址调用 `view_event_image` 查看。

#### YouTube 频道与字幕

- `channels` 默认为 `[]`，最多添加 50 个频道 ID，格式为 `UC` 后接 22 个英文字母、数字、连字符或下划线，可选填标题。`yt_main__browse` 读取各频道的公开 Atom 源 `https://www.youtube.com/feeds/videos.xml?channel_id=<id>`。传入 `query` 时改用 [Data API 搜索](https://developers.google.com/youtube/v3/docs/search/list)，需要密钥。
- `yt_main__read` 接受 11 位视频 `id` 或 YouTube 观看页（含移动版）、Shorts、`youtu.be` 的 `url`，读取公开元数据、简介、可用章节和带时间戳的字幕。优先选择人工字幕。`preferredCaptionLangs` 最多接受 8 个语言代码，默认值见示例。每次最多读 80 行或约 10,000 字，再次调用续读，传 `restart: true` 可重读。没有可用字幕时会给出警告，字幕进度保持未完成。观看页要求登录时，应用会尝试获取公开的 oEmbed 元数据。如沿用缓存的简介预览，`descriptionSource` 会标为 `cached-preview`。
- 如需搜索或每次阅读时获取最多 8 条[公开热评](https://developers.google.com/youtube/v3/docs/commentThreads/list)，将 YouTube Data API v3 密钥存入「模型与密钥」或守护进程的环境变量，然后重载实例。`apiKeyEnv` 只填写凭据名。传 `comments: false` 可跳过评论。评论获取失败不影响其余阅读结果。
- YouTube 1.0.2 的搜索和评论先使用实例顶层 `tokenEnv`，省略时读 `settings.apiKeyEnv`（默认 `YOUTUBE_API_KEY`）。旧包只读后者，升级前请核对已保存的顶层名称。指定的密钥缺失时不会尝试其他密钥，浏览公开频道无需密钥。
- 阅读文字无法看到视频画面或听到声音。可用 `view_event_image` 查看封面。视频播放默认关闭。如需分段观看，请自行安装 `yt-dlp` 和 `ffmpeg` 并确保守护进程的 `PATH` 能找到它们，设置 `enableYtDlp: true` 后重载。详见[观看视频](#观看视频)。

#### 本地记录、分享与请求限制

两个应用都可用 `keep` 传入 `id`、`saved: true` 或 `false` 和可选的 `note` 管理本地收藏。每个实例最多保留 200 条普通记录和 100 条收藏。`history` 和只读的 `view` 命令支持 `query` 搜索与 `savedOnly: true` 筛选。WebUI 卡片视图的搜索框可单独输入 `is:saved`，也可与关键词组合。

有聊天实例放行 `messaging.sendLink` 时才会提供 `share`。传入 `id` 和规范会话地址 `conversation`（如 `local:default:private:main`），可用 `instance` 选择发送账号。RSS 单独发送包含标题和文章链接的消息，YouTube 单独发送规范视频链接。宿主会拦截发往 `observe-only` 会话的请求，已派发动作记入共享账本。结果未知时先通过 `inspect_actions` 核实，再考虑是否重发。

宿主逐跳检查 HTTP 请求的公网地址，最多允许 4 次重定向。RSS 的 `maxFeedBytes` 与 `maxArticleBytes` 各默认限制为 2,000,000 字节。`timeoutMs` / `requestGapMs` 在 RSS 中默认为 15,000 / 1,000，在 YouTube 中默认为 20,000 / 1,500。每个实例默认每滚动 24 小时最多请求 120 次（`requestsPerDay`），遇到 HTTP 429 后冷却 900,000 毫秒（`cooldownMs`），重载不会清零。外部播放工具的网络请求独立于上述应用 HTTP 请求。

### B 站（`bilibili`）

默认实例名示例为 `bili_main`（多账号可再加 `bili_alt` 等），操作工具名为 `bili_main__browse`、`bili_main__following`、`bili_main__read`、`bili_main__history`、`bili_main__keep`、`bili_main__like`、`bili_main__share`（`bili_alt` 对应 `bili_alt__like` 等）。

公开内容可先尝试匿名读取（`accountId` 可留空）。需要登录的内容（例如部分字幕）要在实例顶层设置 `tokenEnv`（默认 `BILIBILI_COOKIE`，亦可由 `settings.cookieEnv` 回退），并在管理页「模型与凭据」或 `credentials.json` 中填入 Cookie 值，然后执行 `apps reload bili_main`。原生点赞和收藏也需要登录，Cookie 必须包含 `SESSDATA` 和 `bili_jct`。如同时配置多个 B 站账号，请为各实例设置不同的 `accountId` 与 `tokenEnv`（例如 `BILIBILI_COOKIE` 与 `BILIBILI_ALT_COOKIE`），宿主会保证全局 `bilibili:<accountId>` 唯一。`tokenEnv` 只填凭据名称，Cookie 值保存在凭据文件或环境变量中，不写入普通配置。

支持 BV/av 号、完整视频链接（包括 `?p=2`）和直接跳到视频的 `b23.tv` 短链。`bili_main__browse` 空查询浏览热门视频（不宣称是个性化推荐），带查询时搜索视频并过滤课程等非视频卡片。`bili_main__following` 在配置已登录凭据（含 `SESSDATA`）后可查看关注 UP 主的视频动态（`/x/polymer/web-dynamic/v1/feed/all?type=video`），支持 `offset` 游标翻页并写入本地发现缓存；未登录时会直接提示配置凭据。

每次读取一个分 P 的简介、最多 80 行/约一万字字幕，以及最多 8 条热评。保存的是**字幕阅读位置**，不模拟播放时长。字幕读到该 P 末尾后，下次从下一 P 开始。读取本身不播放视频；数字生命想看时，用返回的 `sourceId` 调 `view_event_media`，亲自看画面、听声音（见下文[观看视频](#观看视频)）。可以用 `restart: true` 从头阅读，或通过链接中的 `p` 选择分 P。字幕不可用、登录缺失或读取失败会明确返回，不视为看完；某一 P 的字幕读完也不表示看过视频的所有部分。

收藏默认使用唯一名为「默认收藏夹」的自建收藏夹，也可以在实例设置的 `favoriteFolderId` 中指定自己的收藏夹 ID。无法明确找到目标时会报错，避免误操作其他收藏夹。取消收藏只从这个收藏夹移除；在其他收藏夹中的收藏不变。

### 小红书（`xiaohongshu`）

默认实例名示例为 `xhs_main`，操作工具名为 `xhs_main__browse`、`xhs_main__read`、`xhs_main__history`、`xhs_main__keep`、`xhs_main__like`、`xhs_main__share`。

先按 [xpzouying/xiaohongshu-mcp 的说明](https://github.com/xpzouying/xiaohongshu-mcp) 部署并登录服务。这里使用其 HTTP 接口，不要求给模型直接开放 MCP 工具。`settings.baseUrl` 指向服务地址；服务配置了 `AUTH_TOKEN` 时，在实例顶层设置 `tokenEnv`（默认 `XIAOHONGSHU_TOKEN`，亦可由 `settings.tokenEnv` 回退）并把相同的值存入凭据库。浏览器登录态由小红书服务维护，数字生命进程不接收其 Cookie。

读取推荐或搜索结果后，应用会私下保留打开笔记所需的 `xsecToken`。模型只需将返回的笔记 ID 交给 `xhs_main__read`。也可读取带 `xsec_token` 的完整笔记链接，以及 `xhslink.com` 短链：解析短链时严格限制允许的小红书公开域名与最多 4 跳重定向，绝不转发服务鉴权令牌或 Cookie，解析出目标笔记 ID、`xsec_token` 和 `xsec_source` 后直接进入 `xhs_main__read` 或 `xhs_main__share` 并像 `xhs_main__browse` 一样私下缓存。过期的访问参数不会反复自动重试，应重新搜索以取得新结果。

一次 `xhs_main__read` 返回正文、少量评论和实际图片附件，模型在下一轮直接同时看到图文，无需先看地址再调用看图工具。图片通过统一 SDK v3 的 `call.attachImages` 交给宿主加载，平台应用只提供来自本次阅读来源的 URL。宿主沿用公共图片地址检查，并限制数量（`limits.maxImages`，每次工具调用最多 20 张）、单图 5 MB 和总计 12 MB；图片附件不把 Base64 写入经历记录。

返回的 `imageDelivery.attached`、`failed`、`omitted` 分别说明真正附上的图片、加载失败和因限制未加载的图片。图片失败仍保留正文，未送达的图片不能当作已经看过；必要时仍可用 `view_event_image` 按 `sourceId` 补看。视频笔记另外返回时长和平台自动生成的字幕（优先中文，最多约一万字），字幕取不到时在 `warnings` 中说明，正文照常保存；视频本身用 `view_event_media` 观看。Live Photo 的动态和声音暂不感知。当前服务只返回一批推荐/搜索结果，应用不伪造下一页。

### 观看视频

B 站、小红书和 YouTube 的阅读结果都把视频记为该来源的第 0 个媒体（通过 `ctx.media` 注册）。数字生命调用 `view_event_media`（`id` 为阅读结果的 `sourceId`）时，应用才向平台要当前的播放地址，因为地址会过期：

- YouTube 需开启 `enableYtDlp: true`。应用用规范观看链接直接调用 `yt-dlp`，不经过 Shell，仅接受 `googlevideo.com` 子域名的 HTTPS 视频流地址。
- B 站请求 `playurl` 的 HTML5 版本（`qn=16`、`fnval=1`、`platform=html5`），得到一个同时含画面和声音的 360p H.264/AAC MP4，通常每分钟 1.5–3 MB。只接受 B 站自己的视频 CDN，Cookie 不会发给 CDN。
- 小红书用浏览时私下保存的访问令牌重新读取笔记详情，从带音轨的 MP4 中选最小的一个（通常是 HEVC，约 0.9 Mbit/s，H.264 版本要大 2–3 倍）；无音轨的 `fmp4` 不选。令牌不在时需要先用 `xhs_main__browse` 重新找到这条笔记。

宿主决定怎么取：视频在 `limits.maxMediaSeconds` 和 `limits.maxMediaBytes` 以内就整段下载；更长或更大的分段观看，每段在这两个上限内，由 `ffmpeg` 按字节范围直接从地址剪出，不重新编码。每段的说明写明起止时间和下一段的 `from`，例如 `Video 0 from event …, 10:00 to 15:00 of 33:31; from=900 continues`，看到哪里、要不要继续由数字生命自己决定。观看进度不另存，结束思考后折叠的说明里仍留有这些时间。常驻进程的 `PATH` 里需要有 `ffmpeg`；没有时，只有能整段放下的视频可以看，较长的会说明原因。一段视频按播放时长计费，约每秒 100 token，默认 5 分钟一段约 3 万 token。思考所用模型不收视频时（例如复盘用的纯图像模型），同一段改为最多 `limits.maxVideoStills` 张静帧（默认 16，相隔至少 3 秒，长边不超过 768 像素，且不超过 `limits.contextTokens` 的四分之一），注明没有动态和声音。这个上限与 `limits.maxImages` 无关，后者只管一次观察附带的图片数。

### 音乐与歌词（`music`）

可选外部应用 `packages/music/`（1.0.0，默认关闭，支持多实例，默认实例名示例为 `music_main`）面向音乐探索、歌词阅读与歌曲试听，不要求任何账号或密钥即可使用，工具名为 `music_main__search`、`music_main__read`、`music_main__history`、`music_main__keep`、`music_main__share`：

- **公开检索与歌词**：默认使用 iTunes Search API（`itunes.apple.com`）搜索歌曲与歌手，并通过开源公共歌词库 LRCLIB（`lrclib.net`）读取纯文本与带时间戳的歌词；如运营者在实例设置中填写 `customApiBaseUrl`（如自托管 NetEaseCloudMusicApi，不跟随重定向），也支持按 `source: "netease"` 检索和读取网易云歌词与链接，可选通过实例 `tokenEnv`（或 `settings.apiKeyEnv`，默认 `MUSIC_API_TOKEN`）附带 Bearer 鉴权。
- **30 秒音频试听（[ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)）**：`music_main__read` 将歌曲元数据、歌词、封面地址与可用试听信息记为带 `sourceId` 的阅读经历，并通过 `ctx.media` 将 30 秒试听音频暴露为 `audio 0`。支持音频输入的模型可调用 `view_event_media(id: sourceId, index: 0)` 亲自试听 30 秒片段（不支持音频的模型会直接说明且不下载音频）；音频试听地址严格限制在白名单域名并经宿主 `publicFetch` 拉取。提示与返回结构明确区分「看歌词 / 听 30 秒试听」与「听完整首歌」。封面图可通过 `view_event_image` 查看。
- **本地记录与跨平台分享**：`music_main__history`（复盘可读）和 `music_main__keep` 仅维护该实例本地的听歌与收藏缓存（最多 200 条普通记录 + 100 条本地收藏，不修改外部音乐账号）。当存在放行发消息权限的 Discord、Telegram 或 QQ 实例时，应用通过 `call.apps.*` 提供 `music_main__share`，以单条独立消息发送歌曲名、歌手和规范链接（支持 `channel_id`、`chat_id`、`group_id` 或 `user_id`），遵守 [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md) 未知结果语义。

### 内置多后端联网搜索（`web-search`）与网页正文提取

- **内置联网搜索（`src/apps/web-search/`，单例 `web-search`，工具名 `search_web`）**：内置预装且支持热重载，可在 `settings.provider` 中切换五种后端：
  - `deepseek`（默认）：经 `publicFetch` 请求 `settings.searchUrl`（默认 `https://api.deepseek.com/v1/tools/search`），支持自定义 `count` 并返回站点名与发布日期（默认凭据 `DEEPSEEK_API_KEY`）。
  - `searxng`：调用运营者自托管的 SearXNG JSON API（`<baseUrl>/search?format=json`，支持本机或内网地址，不跟随重定向，可选 `SEARXNG_API_KEY` Bearer 鉴权，支持分类、时间范围、语言与分页）。
  - `tavily`、`bocha`、`brave`：固定请求各自官方 HTTPS 接口，支持时效过滤（Tavily 还支持 `news` 分类，Brave 支持语言映射），默认凭据名依次为 `TAVILY_API_KEY`、`BOCHA_API_KEY`、`BRAVE_API_KEY`（可由顶层 `tokenEnv` 或 `settings.searchKeyEnv` 覆盖）。
  - 内置请求间隔（`requestGapMs`）、UTC 每日预算（`requestsPerDay`，默认 `200`）、403/412/429 冷却（`cooldownMs`，默认 15 分钟）与 `call.record('search', ...)` 经历溯源。
- **内置网页阅读（`web-reader` / `read_webpage`）**：继续通过 `publicFetch` 执行完整 SSRF 与重定向防护，使用 `@mozilla/readability` + `linkedom` + `turndown` 提取网页正文为干净 Markdown，返回 `{ url, title, byline?, siteName?, excerpt?, text, images, totalChars, offset, truncated, nextOffset }`，支持 `offset` 分页续读长文，保留 `text/plain` 与 `application/json` 文本直读，并将正文中的去重公开图片地址写入经历载荷，使 `view_event_image(id, url)` 可直接查看网页配图。每页最多返回提取后正文的 12,000 个 UTF-16 代码单元。从 0 开始，把返回的 `nextOffset` 作为下一次的 `offset`，直到返回 null。为保持 Unicode 字符完整，某页可能提前一个代码单元结束。每次调用都会重新抓取网页，偏移量以当次内容为准。

### 自定义语音合成与语音库（`voice-tts`）

可选外部应用 `packages/voice-tts/`（1.0.0，默认关闭，支持多实例，默认实例名示例为 `voice_main`，工具名为 `voice_main__speak`、`voice_main__library`、`voice_main__send`）通过 OpenAI 兼容 `/audio/speech` 接口（如 OpenAI TTS、Fish Speech、GPT-SoVITS 或 CosyVoice 网关）提供异步自定义语音合成与本地语音库：

- **端点与安全**：配置 `baseUrl`、`model`、`voice`、`format`（`mp3` / `ogg` / `wav`）、`speed` 与实例 `tokenEnv`（或 `settings.apiKeyEnv`，默认 `VOICE_TTS_API_KEY`，无需鉴权的本地网关可留空凭据值）。`allowLocalBaseUrl` 默认 `false`（仅允许公网 IP 防止 SSRF）；对接本机或局域网自建网关时显式开启。内置 UTC 每日合成上限（`requestsPerDay`，默认 60）与音频魔数校验。
- **异步合成与先听再发**：`voice_main__speak` 立即返回 `voice:<uuid>` 并在后台调用 TTS 接口，完成后以 `ready` 观察事件返回并将音频持久保存在该实例专属目录 `data/apps/<instanceId>/` 中。应用通过 `ctx.media` 将合成片段暴露给宿主，支持音频输入的模型可先用 `view_event_media` 试听效果，再自行决定是否发送或仅留存本地。
- **语音库与跨平台发送**：`voice_main__library`（只读、复盘可读）按关键词或音色检索最多 500 条本地语音片段及其发送历史；`voice_main__send` 通过统一 `call.apps.*` 查找可用的 Discord、Telegram 或 QQ 实例，将已保存的 `voice:<uuid>` 发到指定 Discord 频道（`channel_id`）、Telegram 聊天（`chat_id`，含话题 `message_thread_id` 与说明 `caption`）或 QQ 群/好友（`group_id` / `user_id`），遵循统一动作账本与 [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md) 未知结果语义。

## 工具与连续性

六个外部应用均声明了静态 `catalog.json` 并在运行时使用简洁的 bare 操作名，由宿主按 `<instanceId>__<op>` 统一加上实例前缀（例如 `bili_main__browse`、`bili_alt__like`、`xhs_main__read`、`music_main__search`、`voice_main__speak`）。每个实例的 `tools.allow` / `tools.deny` 使用 bare 操作名（如在 `bili_alt` 上设置 `"deny": ["like"]`），可在 WebUI 统一的「接口权限」面板中直接勾选。

B 站与小红书核心操作如下（只要存在放行发消息权限的 Discord、Telegram 或 QQ 实例即提供 `share`）：

| Bare 操作 | 示例工具名 | 行为 |
| --- | --- | --- |
| `browse` | `bili_main__browse` / `xhs_main__browse` | 发现内容；可指定自己的查询词。预览不算已经阅读正文 |
| `following` | `bili_main__following` | B 站查看已关注 UP 主的视频动态（需登录 Cookie，支持 `offset` 翻页） |
| `read` | `bili_main__read` / `xhs_main__read` | 读取内容并生成带 `sourceId` 的真实经历，更新阅读位置 |
| `history` | `bili_main__history` / `xhs_main__history` | 查看本地阅读缓存或 `savedOnly: true` 的收藏缓存，包含原阅读来源及进度；不是平台完整收藏列表 |
| `keep` | `bili_main__keep` / `xhs_main__keep` | 用 ID 在已登录的平台账号上收藏（`saved: true`）或取消收藏（`saved: false`）；备注只保存在本地 |
| `like` | `bili_main__like` / `xhs_main__like` | 用已发现或阅读的 ID 在平台账号上点赞（`liked: true`）或取消点赞（`liked: false`）；先查询远端状态，状态已符合时不重复提交 |
| `share` | `bili_main__share` | 通过 `call.apps.*` 将 B 站视频作为独立规范链接发送到 Discord、Telegram 或 QQ（若目标 QQ 实例放行了 `get_mini_app_ark`，则优先签发小程序 `json` 卡片） |
| `share` | `xhs_main__share` | 通过 `call.apps.*` 把小红书笔记的分享链接单独作为一条消息发到 Discord、Telegram 或 QQ，链接带上浏览时私下保存的访问令牌；整体记录为单条带对话归属的动作 |

此外，`music` 暴露 `search`、`read`、`history`、`keep`、`share`（如 `music_main__search`）；`voice-tts` 暴露 `speak`、`library`、`send`（如 `voice_main__speak`）。

发现与阅读使用现有经历记录。阅读位置、上次确认的点赞／收藏状态和意图通过 `ctx.storage` 保存在同一 SQLite 的实例专属命名空间 `app:<instanceId>:*` 中，跨重载、重启保留（从旧版迁移时 `apps migrate` 会自动将原有 `plugin:*` 键搬迁到对应实例下）。历史缓存最多 200 条普通记录和 100 条收藏记录；超出时淘汰较旧缓存，不会取消平台点赞或收藏。`platformFavorite` 和 `platformLike` 分别表示上次确认的收藏、点赞状态与时间；在手机等其他客户端的改动不会自动同步到本地列表。收藏筛选只使用 `platformFavorite.saved`，点赞不会自动收藏，也不表示已阅读。`*_history`（如 `bili_main__history`）是导航数据，个人备注不是新的外部证据；记录中的原始 `sourceId` 仍遵循系统的经历保留策略。

例如先从 `bili_main__browse` / `xhs_main__browse` 获取 ID，再调用 `bili_main__like({"id":"<BV号>","liked":true})` 或 `xhs_main__like({"id":"<笔记ID>","liked":true})`；取消时将 `liked` 设为 `false`。多账号并存时，各实例互相独立，例如 `bili_alt__like` 操作的是副号凭据对应的账号，且可由 `bili_alt` 自身的 `tools.deny` 单独限制。

有意义的内容由数字生命通过 `remember` 记住，并引用真实阅读来源；跨天想继续做的事使用已有 `update_pursuit`。应用不自动生成偏好，也不把每次浏览都变成长期追求。生活唤醒会看到平台活动及最近实际浏览时间。记忆复盘只能查看平台历史，不能自行刷平台。

跨平台分享继续遵循对象与社交情境，浏览成功不会自动发消息。标准的 `messaging.sendLink` 能力支持已放行的本地聊天、Discord、Telegram 和 QQ Bot 实例，可用 `instance` 选择发送账号。发送到 Discord、Telegram 或未放行 `get_mini_app_ark` 的 QQ 实例时，`bili_main__share` 会发送独立的规范链接 `https://www.bilibili.com/video/<bvid>`；若目标 QQ 实例放行了 `get_mini_app_ark`，则优先以 B 站小程序卡片形式转发（要求返回正式版 `verType=3` 与 `webURL` 对应的签名 `config.token` 与 `meta.detail_1.qqdocurl`；若未签名或缺少字段，`share` 会在发送前通过 `ActionNotDispatchedError` 拒绝并记录为确定失败，避免发出无法打开的卡片）。`xhs_main__share` 发送网页版「复制链接」得到的分享链接（`discovery/item/<ID>?source=webshare&xhsshare=pc_web&xsec_token=…&xsec_source=pc_share`）。阅读结果里的 `url` 不带访问令牌，别人打开只会落到小红书的 404 页面（桌面网页显示「当前笔记暂时无法浏览」），只用来标识笔记；只带令牌、不带 `xsec_source` 的链接也打不开。两个分享工具都只发链接或卡片本身，数字生命想说的话由它另发一条消息，和群里的人分享链接时一样。原生点赞和收藏按数字生命自己的兴趣选择，会向平台反馈账号行为；具体推荐权重及后续推流由平台决定。当前没有评论、回复或发布工具，也不模拟视频播放时长。

## 人设与系统提示词

系统提示词只约定通用的感知与动作规则：图文已一起返回时不重复看图，图片地址不等于看过图片，字幕不等于看过视频，账号操作以确认的回执为准。平台工具名、参数和限制由各应用的工具说明与活动指令自动注入。

`persona.md` 是 Git 忽略的运营者本机配置。可以把下面的线上生活建议放入自己的人设；它们表达兴趣和选择，不要求定时刷平台或汇报：

- 刷 B 站和小红书：可以搜搜最近感兴趣的歌、画画教程、番剧讨论，也可以随便逛逛，遇到没意思的就划过去。今天想看什么由你自己决定，不必为了有日常可聊而刷。
- 收藏和续看：遇到真想回看或继续研究的内容，可以收藏到自己的平台账号，之后从阅读历史找回来接着看；不再感兴趣时也可以取消收藏。收藏是表达自己的兴趣，不必每条都收藏，也不用刻意把推荐养成某个样子。
- 点赞：遇到喜欢的内容可以点赞，兴趣改变时也可以取消。点赞会向平台反馈偏好，按自己的实际兴趣选择，不要求每条都点或完成数量指标。
- 分享发现：看到有趣的东西，正好想起某个熟人或群里聊过的话题，可以分享过去。链接单独发一条，想说的话另发一条，或者干脆不说。挑合适的人和时机，不必把刷到的东西逐条转发，也不必每次浏览都向别人汇报。

## 请求与失败

RSS 和 YouTube 使用[上文的滚动配额](#本地记录分享与请求限制)。B 站和小红书默认每个 UTC 自然日各允许 120 次请求，最小间隔分别为 1.5 秒和 3 秒。`music` 与内置 `web-search` 的 UTC 每日预算默认为 200 次，`voice-tts` 默认为 60 次。一次阅读可能需要多个请求。预算与冷却状态保存在实例的 SQLite 存储中，重载不会清零。B 站和小红书遇到 HTTP 403/412/429 或已知 B 站风控代码时会冷却 15 分钟，不自动重复请求。

正文请求失败不会创建成功阅读记录，也不会推进进度；图片单独加载失败不会抹去已读正文。简介可读而字幕或评论失败时，保存实际获得的部分，并明确列出不可用内容。请求有超时、响应体大小限制和取消支持。B 站凭据只发到其固定接口，不发送到短链或字幕 CDN；小红书服务鉴权只发到运营者配置的服务，不跟随重定向。

收藏通过 `call.action` 记录操作凭据，使用宿主统一的动作预算与去重。小红书使用服务的幂等收藏／取消收藏接口；B 站先查目标收藏夹状态，无需改变时直接确认，需要改变时提交原生收藏接口并再次检查状态。仅在确认成功后更新本地缓存。已发出的请求若超时或无法确认，记录为 `unknown`，不假定成功、不盲目重发。访问令牌、Cookie 和 CSRF 不进入动作参数或记录。

点赞也通过 `call.action` 记录并遵循暂停、动作预算与去重。B 站查询 `/x/web-interface/archive/relation`，通过 `/x/web-interface/archive/like` 设置目标状态；小红书从笔记详情读取 `interactInfo.liked`，通过 `/api/v1/feeds/like` 设置目标状态。两个应用都在提交后重新读取确认。丢失回执后再次调用时先查当前状态，已符合目标就只更新本地缓存；仍不符合且存在未知结果时，宿主阻止重复提交。旧成功回执也不能覆盖后来取消的状态。无法确认时返回 `confirmed: false`、`localUpdated: false`，不把请求的目标状态当作成功结果。

## 验证与参考

`test/rss-app.test.ts` 和 `test/youtube-app.test.ts` 用订阅源、网页、字幕、API 响应样本及模拟视频解析器验证实际打包产物，覆盖本地进度、网络限制、图片引用和聊天策略，不连接真实账号。

`test/online-life.test.ts`、`test/music-plugin.test.ts`、`test/voice-tts.test.ts`、`test/web-search-providers.test.ts` 与 `test/app-e2e-multi-instance.test.ts` 覆盖跨重启续读、分 P、非视频搜索卡片、来源、缺失字幕、登录失败、请求预算、冷却、取消、URL 限制、自主生活接入、单次图文返回、原生点赞与收藏及回查、双 B 站账号隔离与独立 `tools.deny` 权限、`call.apps.perform` 跨实例分享、内置多后端 `web-search` 热重载、双 Music 热重载，以及 [ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md) 静态 `app.json` + `catalog.json` 离线发现（零代码执行）。测试直接加载 `packages/build.mjs` 的实际打包产物；接口契约测试使用模拟响应，不代表真实账号端到端点赞已验证，也不验证推荐效果。

平台接口参考：[Aurabot B 站实现](https://github.com/aureth-labs/dsh-aurabot-qq/blob/main/src/bili/api.js)、[xiaohongshu-mcp HTTP 接口](https://github.com/xpzouying/xiaohongshu-mcp/blob/main/docs/API.md)。沿用项目的[统一注意力](adr/0002-single-attention-with-continuous-perception.md)、[经历来源](adr/0005-configurable-life-with-experience-provenance.md)、[跨日追求](adr/0014-pursuits-and-a-life-wake-that-sees-its-own-days.md)、[热重载](adr/0021-reload-scoped-plugins-between-thoughts.md)、[统一应用架构](adr/0031-unify-adapters-and-plugins-as-apps.md)与[秋月 OS 架构](adr/0034-digital-life-operating-system-architecture.md)决定。
