# 外部线上生活

[返回 README](../README.zh.md) · [English](online-life.md)

六个可选应用让数字生命有东西可找、可读、可看、可听、可分享：B 站（`bilibili`）、小红书（`xiaohongshu`）、RSS（`rss`）、YouTube（`youtube`）、音乐与歌词（`music`）和自定义语音合成（`voice-tts`）。什么时候去逛、记住什么、分享什么，都由它自己决定。各平台没有单独的 AI 会话，也不会定时强制它去刷。联网搜索和网页阅读是[内置应用](apps.zh.md#内置预装应用)。

先看[安装与启用](#安装与启用)，再看各平台的小节。几个应用共同的行为只讲一次：[经历记录](#工具与连续性)、[点赞与收藏](#点赞与收藏)、[分享](#分享)和[请求限额](#请求与失败)。

## 安装与启用

六个应用都要先安装应用包、再添加实例，才会运行。应用包、实例、权限和重载的通用说明见[应用与账号](apps.zh.md#可安装应用包packages)。

1. 安装应用包。桌面端和 Docker 镜像可以直接在**应用 → 应用市场**里安装。源码部署运行：

   ```sh
   npm run app:install -- rss youtube
   # 可选：bilibili xiaohongshu rss youtube music voice-tts。自定义 appsDirectory 时加 --dir <路径>。
   ```

2. 在**应用 → 应用与账号 → 添加实例**中添加实例，或按下面各节的示例写进 `config.json` 的 `apps`。示例用到的实例 ID 是 `bili_main`、`xhs_main`、`rss_main`、`yt_main`、`music_main` 和 `voice_main`。
3. 点击**热重载**，或运行 `npm start -- apps reload all --config config.json`。

每个应用都能开多个实例，各有自己的凭据名（`tokenEnv`）、历史、数据目录（`data/apps/<instanceId>/`）和权限。工具名是 `<instanceId>__<op>`，例如 `bili_main__read`，只有一个实例时也带前缀。`tools.allow` 和 `tools.deny` 里写不带前缀的操作名（如 `"deny": ["like"]`），管理网页的**接口权限**改的是同一份列表。

要让数字生命在空闲时自己去逛，还需要开启自主生活（`life.enabled`，默认开启）。如果你关掉了它，启用应用不会替你打开。阅读聊天里发来的链接与这个开关无关。

停用实例会撤下它的工具和活动，历史保留。卸载应用包分两步：

1. 删除使用它的所有实例并重载。已停用的实例也要删：`config.json` 里还指向一个缺失的应用时，常驻进程起不来。
2. 在应用市场点击**卸载应用包**，或运行 `npm start -- apps remove <id> --config config.json`。

经历记录、应用存储的状态和 `data/apps/<instanceId>/` 都会保留，用相同的实例 ID 重装后继续使用。

## B 站（`bilibili`）

操作：`browse`、`following`、`read`、`history`、`keep`、`like`、`share`。

公开视频不登录也能浏览和阅读。关注动态、许多字幕、点赞和收藏需要登录 Cookie。把它存为凭据 `BILIBILI_COOKIE`（**模型与凭据 → 凭据**，或 `credentials.json`），然后热重载。值就是普通的 Cookie 字符串：

```text
SESSDATA=<值>; bili_jct=<值>
```

`following` 需要 `SESSDATA`；点赞和收藏需要 `SESSDATA` 和 `bili_jct` 都有。只有 B 站的登录和设备类 Cookie 会发出去，而且只发给它的接口。

实例的 `tokenEnv` 填凭据名称，不填 Cookie 本身。`tokenEnv` 留空或为 `BILIBILI_COOKIE` 时，也可以改由 `settings.cookieEnv` 指定名称。

`accountId` 可以不填。要填的话，填 Cookie 所属账号的 UID，也就是 `space.bilibili.com/<UID>` 里的数字；和 Cookie 的账号对不上时，点赞和收藏会被拒绝。两个启用中的实例不能使用同一个 UID。第二个账号单独开一个实例，用另一个凭据名：

```json
{
  "apps": {
    "bili_main": { "app": "bilibili" },
    "bili_alt": {
      "app": "bilibili",
      "tokenEnv": "BILIBILI_ALT_COOKIE",
      "tools": { "deny": ["like"] }
    }
  }
}
```

阅读：

- `read` 接受 BV 号、av 号、视频链接（用 `?p=2` 选分 P），以及指向视频的 `b23.tv` 短链。
- `browse` 不带关键词时列出热门视频，并不是个性化推荐；带关键词时搜索视频，课程等非视频卡片会过滤掉。
- `following` 列出已关注 UP 主的新视频。把返回的 `nextOffset` 作为 `offset` 传入，可以往前翻。
- 每次 `read` 读一个分 P：简介、最多 80 行（约一万字）字幕和最多 8 条热评。保存的是字幕读到哪里，不是播放时间。这一 P 的字幕读完后，下次读下一 P；读完某一 P 不代表整个视频都读过了。`restart: true` 从头再读。
- 没有字幕、字幕需要登录、请求失败，结果里都会写明。读不到字幕的分 P 不会记为读完，要看别的分 P 用 `?p=` 指定。

收藏进你名为「默认收藏夹」的收藏夹，也可以在 `settings.favoriteFolderId` 里指定收藏夹 ID。找不到唯一匹配的收藏夹时，`keep` 报错，什么都不改。取消收藏只从这个收藏夹里移出。

## 小红书（`xiaohongshu`）

操作：`browse`、`read`、`history`、`keep`、`like`、`share`。

另行部署 [xpzouying/xiaohongshu-mcp](https://github.com/xpzouying/xiaohongshu-mcp) 并登录。应用调用它的 HTTP 接口，不会把它的 MCP 工具交给模型。浏览器登录态留在那个服务里，数字生命拿不到 Cookie。

在 `settings.baseUrl` 填服务地址（默认 `http://127.0.0.1:18060`）。服务要求 `AUTH_TOKEN` 时，把同样的值存为凭据 `XIAOHONGSHU_TOKEN`，或在 `tokenEnv` 里指定别的凭据名。`tokenEnv` 留空或为默认值时，也可以改由 `settings.tokenEnv` 指定名称。

```json
{
  "apps": {
    "xhs_main": {
      "app": "xiaohongshu",
      "settings": { "baseUrl": "http://127.0.0.1:18060" }
    }
  }
}
```

阅读：

- `browse` 返回一批推荐或搜索结果，最多 10 条笔记。没有下一页，想看别的就再搜。
- 打开笔记需要访问令牌（`xsec_token`）。`browse` 会私下保存它，模型调用 `read` 时只传笔记 ID。`read` 和 `share` 也接受带 `xsec_token` 的完整笔记链接和 `xhslink.com` 短链。短链最多跳转 4 次，只跳到小红书域名，不带服务令牌和 Cookie。令牌过期时重新找一次这条笔记，应用不会自动重试。
- `read` 一次返回正文、少量评论和笔记图片，模型能同时看到文字和图。最多附带 `limits.maxImages` 张图（默认 4，上限 20），单张 5 MB，合计 12 MB。`imageDelivery` 分别列出附上的（`attached`）、加载失败的（`failed`）和超限略过的（`omitted`）图片。后两类等于没看过，需要时用 `view_event_image` 按 `sourceId` 补看。
- 视频笔记还会返回时长和平台提供的字幕（有的话；优先中文，最多约一万字）。视频本身[需要时再看](#观看视频)。Live Photo 的动态和声音感知不到。

## RSS 与 YouTube

两者都不需要账号、密钥或 Cookie。下面的示例订阅了 [arXiv](https://info.arxiv.org/help/rss.html) 和 [Google for Developers](https://www.youtube.com/channel/UC_x5XG1OV2P6uZZ5FSM9Ttw)：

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

### RSS 订阅

操作：`feeds`、`browse`、`read`、`history`、`keep`、`share`。

- `feeds` 默认为 `[]`。最多添加 50 个公开的 HTTP(S) 地址，每个要有唯一 ID，由 1 至 48 个英文字母、数字、连字符或下划线组成；`title` 和 `tag` 可选。有了订阅源，RSS 才会出现在空闲活动里。`rss_main__feeds` 列出每个源最近一次拉取的时间和错误。
- `browse` 检查全部订阅源，也可以用 `feed_id`、`tag` 和 `query` 筛选。支持 RSS 2.0、Atom 1.0 和 [JSON Feed 1.0/1.1](https://www.jsonfeed.org/version/1.1/)，每个源最多解析 50 条，返回最新的 50 条匹配项，只有预览。
- `read` 接受已发现的 `id` 或公开文章的 `url`。优先用订阅源里的全文；源里只有不足 400 字的摘要时，会尝试读原网页。只能拿到摘要时，`summaryOnly` 和 `warnings` 会说明。每页最多 9,000 字：再次调用接着读，用 `offset` 跳到指定位置，用 `restart: true` 从头读。结果里最多列出 12 个图片地址，用 `view_event_image` 加 `sourceId` 打开。
- `maxFeedBytes` 和 `maxArticleBytes` 默认各为 2,000,000 字节。

### YouTube 频道与字幕

操作：`browse`、`read`、`history`、`keep`、`share`。

- `channels` 默认为 `[]`。最多添加 50 个频道 ID（`UC` 后接 22 个英文字母、数字、连字符或下划线），标题可选。`browse` 读取各频道的公开 Atom 源。带 `query` 时改用 [Data API 搜索](https://developers.google.com/youtube/v3/docs/search/list)，需要密钥。
- `read` 接受 11 位视频 `id`，或观看页（含移动版）、Shorts、`youtu.be` 的 HTTPS `url`。返回公开元数据、简介、章节（如果有）和带时间戳的字幕，每次最多 80 行或 10,000 字。再次调用接着读，`restart: true` 重读。
- `preferredCaptionLangs` 最多填 8 个语言代码，默认就是示例里的列表。在列出的语言里，人工字幕优先于自动生成的字幕。
- 拿不到字幕时结果里会说明，字幕进度记为未读完。观看页要求登录时，应用会尝试公开的 oEmbed 元数据。沿用此前浏览结果里的简介时，会标记 `descriptionSource: "cached-preview"`。
- 要用搜索，以及每次阅读附带最多 8 条[公开热评](https://developers.google.com/youtube/v3/docs/commentThreads/list)，把 YouTube Data API v3 密钥存为 `YOUTUBE_API_KEY`（**模型与凭据 → 凭据**，或常驻进程的环境变量）并重载。想用别的凭据名，设置实例的 `tokenEnv`，没设时看 `settings.apiKeyEnv`；应用只查这一个名称。`comments: false` 跳过评论；评论获取失败不影响其余结果。
- 阅读看不到画面、听不到声音，封面用 `view_event_image` 查看。观看功能默认关闭：在常驻进程的 `PATH` 中装好 `yt-dlp` 和 `ffmpeg`，设置 `enableYtDlp: true` 后重载。见[观看视频](#观看视频)。

## 音乐与歌词（`music`）

操作：`search`、`read`、`history`、`keep`、`share`。不需要账号或密钥。

```json
{
  "apps": {
    "music_main": {
      "app": "music",
      "settings": { "country": "US" }
    }
  }
}
```

`country` 是检索哪个地区的 iTunes 曲库（默认 `CN`）。`maxResults` 默认 8，最多 20。

- `search` 用 iTunes Search API 搜歌曲或歌手。`read` 接受 `id`，或 `title`（`artist` 可选），并从 LRCLIB 取纯文本和带时间轴的歌词。
- `settings.customApiBaseUrl` 指向你自己部署的服务，例如 NeteaseCloudMusicApi（可以用本机地址，不跟随重定向），填了之后可以用 `source: "netease"` 搜索和读歌词。服务需要 Bearer 令牌时存为 `MUSIC_API_TOKEN`，或在 `tokenEnv`、`settings.apiKeyEnv` 里指定别的凭据名。
- 阅读记录里带一段 30 秒试听，编号 `audio 0`。能听音频的模型用 `view_event_media(id: sourceId, index: 0)` 听；不能的模型会被告知，也不会下载音频。网易云来源的音频可能是整首，也可能是试听片段，结果里会注明。看过歌词、听过试听都不算听过整首歌。封面用 `view_event_image` 查看。

## 自定义语音合成与语音库（`voice-tts`）

操作：`speak`、`library`、`send`。应用调用 OpenAI 兼容服务的 `<baseUrl>/audio/speech`，例如 OpenAI TTS，或 Fish Speech、GPT-SoVITS、CosyVoice 网关。

实例建好后，可以在**模型与凭据 → 模型配置**里设置模型，在**运行配置 → 应用设置**里调整每日上限（见[管理网页](apps.zh.md#管理网页webui)）。也可以直接改 `config.json`：

```json
{
  "apps": {
    "voice_main": {
      "app": "voice-tts",
      "settings": {
        "baseUrl": "https://api.openai.com/v1",
        "model": "gpt-4o-mini-tts",
        "voice": "alloy"
      }
    }
  }
}
```

这三个值就是默认值。`format` 可选 `mp3`（默认）、`ogg`、`wav`，`speed` 范围 0.25 到 4（默认 1）。密钥存为凭据 `VOICE_TTS_API_KEY`，或在 `tokenEnv`、`settings.apiKeyEnv` 里指定别的名称；不需要鉴权的网关可以不设。

默认只允许访问公网地址。网关在本机或局域网时，设置 `"allowLocalBaseUrl": true`。链路本地地址和云主机元数据地址一律拒绝，重定向不跟随。

- `speak` 一次最多 2,000 字，立即返回 `voice:<uuid>`，在后台合成。音频存进实例的数据目录，完成或失败都会以一条观察通知数字生命。被重启打断的合成会在下次启动时通知结果。
- 能听音频的模型可以先用 `view_event_media` 试听，再决定发不发。
- `library` 按关键词或音色查最多 500 条本地语音，并显示每条发去过哪里。`send` 见[分享](#分享)。

## 观看视频

B 站、小红书和 YouTube 的阅读记录把视频记为第 0 个媒体。阅读不会播放视频；数字生命想看时，用阅读结果的 `sourceId` 调用 `view_event_media`，才看到画面、听到声音。播放地址会过期，所以应用到这时才去取。

- **B 站**请求 HTML5 版的流，是一个 360p、同时带画面和声音的 MP4，从 B 站的视频 CDN 下载，不带你的 Cookie。
- **小红书**用保存的令牌重新读取笔记，从带音轨的 MP4 里选最小的一个。令牌没了就先用 `browse` 重新找到这条笔记。
- **YouTube** 需要 `enableYtDlp: true`。应用不经过 Shell，直接用观看链接调用 `yt-dlp`，只接受 `googlevideo.com` 子域名上的 HTTPS 视频流。

超过 `limits.maxMediaSeconds` 或 `limits.maxMediaBytes` 的视频由 `ffmpeg` 剪成几段观看。每段的说明里写着接着看要用的 `from`，看完任意一段都可以停下；应用不另外保存观看进度。常驻进程的 `PATH` 里没有 `ffmpeg` 时，只能看两项限额以内的视频，不支持视频的模型也拿不到静帧。视频大约每秒消耗 100 token，五分钟的一段约 3 万。具体限额，以及不支持视频的模型改看静帧的规则，见[音频、视频与文档](usage.zh.md#音频视频与文档)。

## 工具与连续性

- 浏览、搜索和阅读都会存成经历记录，各带一个 `sourceId`。看过预览不算读过。
- 每个实例保存自己的历史、阅读位置，以及上次确认的点赞和收藏状态，重载和重启后仍在。
- `history` 列出本地记录，每个实例最多保留 200 条普通记录和 100 条收藏。它只是方便回头找东西，不是关于外界的新证据。淘汰旧记录不影响平台上的任何内容。RSS 和 YouTube 的某条记录所依据的经历被删除后，对应条目（包括收藏）也会一并删掉。
- 想记住的内容，数字生命用 `remember` 记下并引用 `sourceId`；要跨几天做的事用 `update_pursuit`。应用不会替它编造喜好，也不会把每次浏览都变成长期追求。被引用的记录按通常的记忆保留规则处理。
- 空闲时，数字生命能看到各平台的活动以及每项上次是什么时候做的。记忆复盘可以读本地历史、RSS 订阅列表和语音库，但不能去浏览。

在管理网页里，从**应用 → 快捷打开**进入某个应用，可以搜索它的历史或语音库。RSS 和 YouTube 支持输入 `is:saved`（单独用或加关键词）只看收藏。

## 点赞与收藏

| 应用 | `keep` | `like` |
| --- | --- | --- |
| B 站 | 把视频加入或移出你的收藏夹 | 在你的账号上点赞或取消 |
| 小红书 | 在你的账号上收藏或取消收藏 | 在你的账号上点赞或取消 |
| RSS、YouTube、音乐 | 只在本地加书签，不向平台发送任何内容 | 无 |

`keep` 传 `id`、`saved`（`true` 或 `false`）和可选的 `note`，备注只存在本地。`like` 传 `id` 和 `liked`。对象必须是发现过或读过的。在 B 站和小红书上，这些是你账号上的真实操作，会怎样影响推荐由平台决定。点赞不会顺带收藏，也不代表读过；`savedOnly` 筛选只看收藏。

B 站和小红书还遵循：

- 每次写操作都记入动作账本，并计入每小时的动作预算。
- B 站的点赞、收藏和小红书的点赞会先查当前状态，已经一致就不提交，提交后再查一次确认。小红书收藏以服务返回的确认为准。
- 只有本次确认成功才更新本地状态，否则返回 `confirmed: false`、`localUpdated: false`。以前的成功回执不算数，因为状态之后可能变过。
- 超时或回应含糊的操作记为 `unknown`，不会重试。之后再做同样的调用时，应用能查状态的会先查；状态仍不一致，且结果还是未知时，宿主不会重复提交。
- `platformFavorite` 和 `platformLike` 是上次确认的状态和时间。在手机或别处做的改动不会同步过来。
- 访问令牌、Cookie 和 CSRF 令牌不会出现在动作参数或回执里。

## 分享

读过不会自动发出去。只有当某个聊天实例放行了 `messaging.sendLink`（语音为 `messaging.sendVoice`）时，才有 `share`（语音是 `send`）；本地聊天、Discord、Telegram 和 QQ Bot 两种都支持。调用时指定要分享的对象和 `conversation`，后者是[规范会话标识](apps.zh.md#规范会话与人物标识)，例如 `local:default:private:main`。匹配到多个聊天实例时再加 `instance`。

| 应用 | 发出的内容 |
| --- | --- |
| B 站 | `https://www.bilibili.com/video/<bvid>`，指定了分 P 时带 `?p=` |
| 小红书 | 带访问令牌的网页分享链接 |
| RSS | 文章标题和链接 |
| YouTube | 观看链接 |
| 音乐 | 歌名、歌手和链接合成一条消息 |
| 语音合成 | 以语音消息发出保存的音频，可附 `caption` |

想评论两句就另发一条消息。设为 `observe-only` 的会话会被拒绝。发送记入共享动作账本；结果未知时，先用 `inspect_actions` 核实，再决定要不要重发（[ADR-0008](adr/0008-preserve-unknown-action-outcomes.md)）。这些应用不能在平台上评论、回复或发布内容。

小红书分享链接的格式是 `discovery/item/<ID>?source=webshare&xhsshare=pc_web&xsec_token=…&xsec_source=…`，所以分享前要拿到笔记的令牌：先发现或读过这条笔记，或直接给完整链接。缺令牌或缺 `xsec_source`，别人打开的是小红书的 404 页面。阅读结果里的 `url` 两者都不带，只用来标识笔记。

B 站还能发签名的 QQ 小程序卡片代替链接，但要求聊天实例的平台是 `qq`，并放行 `get_mini_app_ark` 以及 `send_group_msg` 或 `send_private_msg`。本仓库的应用都不提供这些操作，官方 QQ Bot 收到的是普通链接。卡片缺签名或不完整时，分享在发出前就会失败。

## 请求与失败

每个实例单独计额度。下表是 `settings` 的默认值：

| 应用 | `requestsPerDay` | 计数周期 | `requestGapMs` | `timeoutMs` | 触发冷却的 HTTP 状态 |
| --- | --- | --- | --- | --- | --- |
| B 站 | 120 | UTC 自然日 | 1500 | 20000 | 403、412、429（以及 B 站风控代码） |
| 小红书 | 120 | UTC 自然日 | 3000 | 60000 | 403、412、429 |
| RSS | 120 | 滚动 24 小时 | 1000 | 15000 | 403、412、429 |
| YouTube | 120 | 滚动 24 小时 | 1500 | 20000 | 429 |
| 音乐 | 200 | UTC 自然日 | 1000 | 20000 | 403、412、429 |
| 语音合成 | 60 次合成 | UTC 自然日 | 无 | 60000 | 无 |

冷却时长是 `cooldownMs`（默认 900000，即 15 分钟），失败的请求不会自动重试。额度和冷却状态重载后仍保留。读一次内容可能要发好几个请求。`yt-dlp` 和 `ffmpeg` 的流量不计入。重载时设置不合法，会继续运行原来的版本（见[热重载](apps.zh.md#热重载生命周期)）。

- `read` 失败时不生成记录，阅读位置也不动。单张图片加载失败不影响正文。字幕或评论取不到时，读到的部分照常保存，结果里写明缺什么。
- RSS 和 YouTube 只访问公网地址，每一跳都检查，最多重定向 4 次。
- B 站 Cookie 只发给 B 站接口，不发给短链、字幕或视频域名。小红书服务令牌只发给 `baseUrl`，音乐令牌只发给 `customApiBaseUrl`，语音密钥只发给它的 `baseUrl`，都不跟随重定向。

## 人设与系统提示词

内置系统指令只写通用规则：随文字一起到的图不必再取，图片地址不等于看过图片，字幕不等于看过视频，账号操作以确认的回执为准。工具名、参数和限制由各应用自己提供。

`persona.md` 只留在本机，不提交到 Git。人设里的线上生活偏好可以这样写：

- 刷 B 站和小红书：可以搜搜最近感兴趣的歌、画画教程、番剧讨论，也可以随便逛逛，遇到没意思的就划过去。今天想看什么由你自己决定，不必为了有日常可聊而刷。
- 收藏和续看：遇到真想回看或继续研究的内容，可以收藏到自己的平台账号，之后从阅读历史找回来接着看；不再感兴趣时也可以取消收藏。收藏是表达自己的兴趣，不必每条都收藏，也不用刻意把推荐养成某个样子。
- 点赞：遇到喜欢的内容可以点赞，兴趣改变时也可以取消。点赞会向平台反馈偏好，按自己的实际兴趣选择，不要求每条都点或完成数量指标。
- 分享发现：看到有趣的东西，正好想起某个熟人或群里聊过的话题，可以分享过去。链接单独发一条，想说的话另发一条，或者干脆不说。挑合适的人和时机，不必把刷到的东西逐条转发，也不必每次浏览都向别人汇报。

## 参考

外部接口：[Aurabot B 站实现](https://github.com/aureth-labs/dsh-aurabot-qq/blob/main/src/bili/api.js)、[xiaohongshu-mcp HTTP 接口](https://github.com/xpzouying/xiaohongshu-mcp/blob/main/docs/API.md)。设计决定见 [ADR 索引](adr/README.md)。
