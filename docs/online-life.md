# Online life

[Back to README](../README.md) · [简体中文](online-life.zh.md)

Bilibili (`bilibili`), Xiaohongshu (`xiaohongshu`), RSS (`rss`), YouTube (`youtube`), Music & Lyrics (`music`), and Custom Voice TTS (`voice-tts`) are first-party **Life & Media Apps** on Qiuyue OS, running alongside the 5 pre-installed system apps (`web-reader`, `web-search`, `drawing`, `gallery`, `workspace`) in the OS App Layer ([ADR-0034](adr/0034-digital-life-operating-system-architecture.md)). All six target **App SDK v3** (`apiVersion: 3`), supplying discovery, reading, local history, multimodal perception, declarative read-only WebUI views, and optional chat sharing via standard `messaging.*` capabilities (`messaging.sendLink` / `messaging.sendVoice`, working seamlessly across `local-chat`, `discord`, `telegram`, and `qq-bot`); whether to browse during free time, what to remember, and whether to share something with others remain decisions of the single primary thinking process. There are no separate platform AI sessions or forced browsing timers.

## Enabling Life & Media Apps

Source packages live under `packages/` (`bilibili`, `xiaohongshu`, `rss`, `youtube`, `music`, `voice-tts`). All declare `multiInstance: true`, `reload: "hot"`, and `defaultEnabled: false`. (Chat platform apps `local-chat`, `discord`, `telegram`, and `qq-bot` also live under `packages/`, while multi-provider `web-search` is a pre-installed system app in `src/apps/web-search/`; see [Apps](apps.md).) Installed app packages stay absent from tools and life activities unless installed and enabled.

Install whichever Life & Media Apps you want into `appsDirectory` (default `apps/` beside `config.json`) with one command:

```sh
npm run app:install -- bilibili xiaohongshu rss youtube music voice-tts
# Or install selected packages only (pass --dir <path> for a custom appsDirectory):
npm run app:install -- rss youtube
```

If you prefer a manual build and copy without using the installer:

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

Each bundle in `output/apps/<id>/` contains `index.mjs`, `app.json`, and `catalog.json` with no runtime dependency on `src/` or sibling packages. Existing installations upgrading from legacy configs should run `apps migrate` first ([offline migration](apps.md#offline-migration)) and rebuild both the main project and external apps. Subsequent updates to Life & Media Apps only require re-running `npm run app:install -- <id>` (or replacing `apps/<id>/`) and triggering a hot reload—no daemon recompile or restart is needed.

On the management page under **Apps**, click **+ Add Instance**, choose **Bilibili**, **Xiaohongshu**, **RSS**, **YouTube**, **Music & Lyrics**, or **Voice TTS**, enter an instance ID (such as `bili_main`, `bili_alt`, `xhs_main`, `rss_main`, `yt_main`, `music_main`, or `voice_main`), credential name if needed, and settings, save, and click **Reload**. You can also configure instances directly under `apps` in `config.json` (multiple accounts or endpoints can run side by side):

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
# Or hot-reload every hot-reloadable instance at once:
npm run dev -- apps reload all --config config.json
```

All `multiInstance: true` apps strictly namespace their tools as **`<instanceId>__<op>`** (even when only one instance is configured), so adding a second account later never renames existing tools or triggers an unexpected working-context reset. Each instance isolates its own `tokenEnv`, SQLite storage (`app:<instanceId>:*`), data directory (`data/apps/<instanceId>/`), and `tools.allow` / `tools.deny` permissions.

External apps default to off, are controlled independently of built-in `web-reader` and `web-search`, and retain local reading history when disabled. Spontaneous browsing during quiet stretches also needs autonomous life mode (`life.enabled`, on by default); enabling an external app does not turn it back on if you switched it off. Links encountered in chat can still be read whenever context warrants.

Both the management page and offline `validate` read only static `app.json` and `catalog.json` files without executing external code ([ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)). Request timeouts, minimum request gaps, daily request caps, and rate-limit cooldowns live in each instance's `settings`; candidate validation runs before swap so invalid settings leave the running version untouched. Settings and credentials apply via `apps reload`; working context renews only when tool declarations, activity instructions, or `contextVersion` change.

To uninstall an external app cleanly, set its instances to `enabled: false` (or remove them from `config.apps`) and reload, then remove `apps/<id>/` and run `apps reload all`. Existing experience records, SQLite `app:<instanceId>:*` state, and `data/apps/<instanceId>/` remain intact if you reinstall under the same instance ID later.

### RSS and YouTube

Install `rss` and `youtube` with the command above or select the bundled packages in the desktop app. Merge the instances you want into `config.json` under `apps`, then reload them. This example follows [arXiv](https://info.arxiv.org/help/rss.html) and [Google for Developers](https://www.youtube.com/channel/UC_x5XG1OV2P6uZZ5FSM9Ttw). It works without a key or cookie.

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

#### RSS subscriptions

- `feeds` defaults to `[]`. Configure up to 50 public HTTP(S) URLs with unique IDs of 1–48 letters (A–Z or a–z), digits, hyphens or underscores. `title` and `tag` are optional. RSS appears in free-time activities once you add a feed. `rss_main__feeds` reports the last fetch time and error for each subscription.
- `rss_main__browse` checks all feeds or filters by `feed_id`, `tag` and optional `query`. It parses up to 50 items per RSS 2.0, Atom 1.0 or [JSON Feed 1.0/1.1](https://www.jsonfeed.org/version/1.1/) source. The result contains previews only.
- Pass a discovered `id` or a public article `url` to `rss_main__read`. It prefers embedded full text. For a short summary (under 400 characters) it tries the article page. If only the summary is available, `summaryOnly` and `warnings` say so. Each page contains up to 9,000 characters. Repeat to continue, pass `offset` to seek or use `restart: true` to start over. To inspect a picture, use `view_event_image` with the returned `sourceId` and one of the up to 12 image URLs.

#### YouTube channels and captions

- `channels` defaults to `[]`. Add up to 50 channel IDs (`UC` followed by 22 letters, digits, hyphens or underscores) with optional titles. `yt_main__browse` reads each channel's public Atom feed at `https://www.youtube.com/feeds/videos.xml?channel_id=<id>`. A `query` uses [Data API search](https://developers.google.com/youtube/v3/docs/search/list) and needs a key.
- `yt_main__read` accepts an 11-character video `id` or a `url` from YouTube watch pages (including mobile), Shorts or `youtu.be`. It reads public metadata, description, chapters when present and timestamped subtitles. Manual tracks take priority. `preferredCaptionLangs` accepts up to eight language codes and defaults to the list above. Repeat to continue by up to 80 lines or 10,000 characters, or set `restart: true`. If captions are unavailable the app reports a warning and leaves the transcript incomplete. When a watch page requires sign-in, the app tries public oEmbed metadata. If it reuses a cached description preview, `descriptionSource` is `cached-preview`.
- To enable search and up to eight [public comments](https://developers.google.com/youtube/v3/docs/commentThreads/list) per read, store a YouTube Data API v3 key in **Models & Keys** or the daemon environment and reload the instance. `apiKeyEnv` holds the credential name only. Use `comments: false` to skip comments. A comment error leaves the rest of the reading available.
- YouTube 1.0.2 uses instance `tokenEnv` for search and comments, then `settings.apiKeyEnv` (default `YOUTUBE_API_KEY`) when omitted. Older packages read only the latter. Check any saved override before upgrading. Missing values do not trigger another key lookup. Public channel browsing remains anonymous.
- Reading text does not show frames or play audio. Use `view_event_image` for the cover. Playback is optional and disabled by default. For video segments install `yt-dlp` and `ffmpeg` on the daemon's `PATH`, set `enableYtDlp: true` and reload. These external programs are installed separately. See [Watching video](#watching-video).

#### Local history, sharing and requests

Both readers offer `keep` with `id`, `saved: true` or `false` and an optional `note`. Changes stay local. Each instance retains up to 200 ordinary entries plus 100 bookmarks. Search `history` or the read-only `view` command with `query` and `savedOnly: true`. In the WebUI cards search box, type `is:saved` alone or alongside keywords.

`share` appears when a chat instance permits `messaging.sendLink`. Supply `id` and a canonical `conversation` such as `local:default:private:main`. Use `instance` to choose an account. RSS sends the title and article URL together. YouTube sends the canonical watch link. The host blocks `observe-only` targets and records dispatched actions in the shared ledger. If the outcome is unknown, check `inspect_actions` before considering another send.

The host checks public addresses at every HTTP hop and allows up to four redirects. RSS limits `maxFeedBytes` and `maxArticleBytes` to 2,000,000 bytes each by default. Default `timeoutMs` / `requestGapMs` values are 15,000 / 1,000 for RSS and 20,000 / 1,500 for YouTube. Each instance defaults to 120 requests (`requestsPerDay`) per rolling 24 hours and a 900,000 ms `cooldownMs` after HTTP 429. The host persists these limits across reloads. External playback tools run separately from these HTTP requests.

### Bilibili (`bilibili`)

With example instance ID `bili_main` (add `bili_alt`, etc. for extra accounts), exposed tools are `bili_main__browse`, `bili_main__following`, `bili_main__read`, `bili_main__history`, `bili_main__keep`, `bili_main__like`, and `bili_main__share`.

Public videos can be read anonymously (`accountId` may be omitted). Features requiring login (such as many subtitle tracks, following feeds, native likes, and favorites) use the instance's `tokenEnv` (default `BILIBILI_COOKIE`, with optional fallback `settings.cookieEnv`). Save the cookie string (`SESSDATA` and `bili_jct` required for likes/favorites) in **Models & Keys** or `credentials.json`, then run `apps reload bili_main`. When configuring multiple Bilibili accounts, give each instance a distinct `accountId` and `tokenEnv` (for example `BILIBILI_COOKIE` and `BILIBILI_ALT_COOKIE`); the host enforces global `bilibili:<accountId>` uniqueness. `tokenEnv` always holds a credential name, never the cookie value itself.

`bili_main__read` accepts BV/av IDs, full video URLs (including `?p=2`), and direct `b23.tv` video short links. `bili_main__browse` fetches popular videos when called without a query (without claiming personalized recommendations) or searches videos while filtering non-video course cards. `bili_main__following` (requires login cookie with `SESSDATA`) lists recent video posts from followed creators (`/x/polymer/web-dynamic/v1/feed/all?type=video`) with `offset` cursor pagination.

Each `read` call returns one part's description, up to 80 lines / ~10,000 characters of subtitles, and up to 8 top comments, saving the **subtitle reading offset** rather than simulating playback duration. Finishing a part's subtitles advances the next read to the next part. Reading text does not play video: when the digital life wants to watch frames and hear audio, it calls `view_event_media` with the returned `sourceId` (see [Watching video](#watching-video)). Pass `restart: true` to reread from the start, or `?p=` in a URL to pick a part. Missing subtitles, missing login, or fetch errors are reported explicitly rather than treated as finished.

Favorites default to the unique self-created folder named `"默认收藏夹"` ("Default Favorites"), or a specific folder ID in `settings.favoriteFolderId`. Ambiguous or missing target folders fail cleanly so other folders are never modified; unfavoriting removes the video only from that configured folder.

### Xiaohongshu (`xiaohongshu`)

With example instance ID `xhs_main`, exposed tools are `xhs_main__browse`, `xhs_main__read`, `xhs_main__history`, `xhs_main__keep`, `xhs_main__like`, and `xhs_main__share`.

Deploy and sign in to [xpzouying/xiaohongshu-mcp](https://github.com/xpzouying/xiaohongshu-mcp) separately. This app talks to its HTTP API directly without exposing raw MCP tools to the model. Point `settings.baseUrl` at the service; if the service enables `AUTH_TOKEN`, set `tokenEnv` (default `XIAOHONGSHU_TOKEN`, optional fallback `settings.tokenEnv`) and store the matching secret in credentials. Browser session cookies stay inside the `xiaohongshu-mcp` service and never enter the digital life process.

After `xhs_main__browse` fetches feed or search results, the app privately caches each note's `xsecToken` so the model only passes the note ID to `xhs_main__read`. Full note URLs carrying `xsec_token` and `xhslink.com` short links are also accepted: short-link resolution restricts redirects to public Xiaohongshu hosts (at most 4 hops) without forwarding service auth tokens or cookies, extracts the note ID, `xsec_token`, and `xsec_source`, and caches them privately just like `browse`. Expired tokens are not retried in loops; search again to obtain fresh tokens.

A single `xhs_main__read` returns body text, sampled comments, and actual image attachments together via SDK v3's `call.attachImages`, so vision models see text and images in the next turn without extra view calls. The host enforces public-URL SSRF checks and bounds attachments to `min(limits.maxImages, 20)` images, 5 MB per image, and 12 MB total without writing base64 into experience payloads.

`imageDelivery.attached`, `failed`, and `omitted` report which images were delivered, failed, or skipped due to limits; undelivered images must not be treated as seen, and `view_event_image` remains available by `sourceId`. Video notes also return duration and platform-generated subtitles (preferring Chinese, up to ~10,000 characters, with `warnings` when unavailable), while the video itself is watched on demand via `view_event_media`. Live Photo motion/audio is not perceived, and single-page feed responses do not fabricate pagination.

### Watching video

Bilibili, Xiaohongshu and YouTube register a read item's video as media index `0` via `ctx.media`. Because platform stream URLs expire, the app resolves a fresh playback URL only when the digital life calls `view_event_media` with the reading's `sourceId`:

- **YouTube** requires `enableYtDlp: true`. It runs `yt-dlp` without a shell on a canonical watch URL and accepts only HTTPS stream URLs on subdomains of `googlevideo.com`.
- **Bilibili** requests the HTML5 `playurl` stream (`qn=16`, `fnval=1`, `platform=html5`), yielding a single 360p H.264/AAC MP4 with both video and audio (~1.5–3 MB/min) from verified Bilibili CDN hosts without sending account cookies to the CDN.
- **Xiaohongshu** reloads note details using its privately cached token and picks the smallest MP4 stream carrying an audio track (typically HEVC at ~0.9 Mbit/s, versus 2–3× larger H.264; silent `fmp4` streams are skipped). If the token is no longer cached, find the note again with `xhs_main__browse` first.

The host governs delivery: videos within `limits.maxMediaSeconds` and `limits.maxMediaBytes` download whole; longer or larger videos are range-cut without re-encoding by `ffmpeg` on the daemon's `PATH` into segments within both limits. Each segment's label states its time span and the `from` offset to continue (for example `Video 0 from event …, 10:00 to 15:00 of 33:31; from=900 continues`), leaving the digital life free to stop or keep watching. Without `ffmpeg`, only videos that fit whole can be played. Video input costs roughly 100 tokens per second (~30,000 tokens per 5-minute segment). When a thinking process uses a model without video support (such as a vision-only review model), the host extracts up to `limits.maxVideoStills` still frames per segment (default 16, at least 3 seconds apart, max 768 px on the long side, never more than a quarter of `limits.contextTokens`) and labels them as stills without motion or sound. This limit is separate from `limits.maxImages`, which only bounds the images an observation carries.

### Music & Lyrics (`music`)

Optional external app `packages/music/` (`1.0.0`, `defaultEnabled: false`, `multiInstance: true`, example instance `music_main`) supports music discovery, lyrics reading, and 30-second audio previews with zero required credentials. Tools: `music_main__search`, `music_main__read`, `music_main__history`, `music_main__keep`, and `music_main__share`:

- **Public search & lyrics:** Searches tracks and artists via the public iTunes Search API (`itunes.apple.com`) and fetches plain and synced lyrics from LRCLIB (`lrclib.net`). Setting `customApiBaseUrl` (for example a self-hosted NetEaseCloudMusicApi, no redirects followed) also enables `source: "netease"` search and lyrics, with optional Bearer auth via `tokenEnv` / `settings.apiKeyEnv` (default `MUSIC_API_TOKEN`).
- **30-second audio preview ([ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)):** `music_main__read` records metadata, lyrics, cover URL, and preview availability with a `sourceId`, exposing the 30-second preview clip as `audio 0` via `ctx.media`. Audio-capable models can listen via `view_event_media(id: sourceId, index: 0)` (fetched through `publicFetch` from allowlisted hosts), while prompts and outputs distinguish reading lyrics or hearing a 30-second preview from hearing a full track. Cover art is viewable via `view_event_image`.
- **Local history & cross-platform sharing:** `music_main__history` (review-allowed) and `music_main__keep` maintain per-instance local history (up to 200 recent entries + 100 saved tracks, without mutating external music accounts). When any Discord, Telegram, or QQ instance permits message sending, `music_main__share` sends the song title, artist, and canonical link as one standalone message (`channel_id`, `chat_id`, `group_id`, or `user_id`) under [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md) unknown-outcome semantics.

### Built-in multi-provider Web Search (`web-search`) and webpage extraction

- **Built-in Web Search (`src/apps/web-search/`, singleton `web-search`, tool `search_web`):** Pre-installed and hot-reloadable with five switchable `settings.provider` backends:
  - `deepseek` (default): calls `settings.searchUrl` (default `https://api.deepseek.com/v1/tools/search`) through SSRF-protected `publicFetch` with `count`, site names, and publish dates (default credential `DEEPSEEK_API_KEY`).
  - `searxng`: queries an operator-hosted SearXNG JSON API (`<baseUrl>/search?format=json`, supporting loopback/LAN URLs without following redirects, optional Bearer auth via `SEARXNG_API_KEY`, categories, time ranges, language, and pagination).
  - `tavily`, `bocha`, `brave`: call each provider's fixed official HTTPS endpoint with recency filtering (plus `news` topic for Tavily and language mapping for Brave), defaulting to `TAVILY_API_KEY`, `BOCHA_API_KEY`, or `BRAVE_API_KEY` (overridable via `tokenEnv` or `settings.searchKeyEnv`).
  - Enforces rate limiting (`requestGapMs`), UTC daily request budgets (`requestsPerDay`, default `200`), 403/412/429 cooldowns (`cooldownMs`, default 15 minutes), and `call.record('search', ...)` provenance.
- **Built-in webpage reader (`web-reader` / `read_webpage`):** Fetches public pages via SSRF-protected `publicFetch` and extracts clean Markdown with `@mozilla/readability` + `linkedom` + `turndown`, returning `{ url, title, byline?, siteName?, excerpt?, text, images, totalChars, offset, truncated, nextOffset }` with `offset` pagination, `text/plain` and `application/json` passthrough, and deduplicated public image URLs viewable via `view_event_image(id, url)`. Each page contains at most 12,000 UTF-16 code units of the extracted text. Start at 0, pass the returned `nextOffset` as `offset`, and stop at null. A page may end one unit early to avoid splitting a Unicode character. Each call fetches the page again, so positions refer to the current content.

### Custom Voice TTS (`voice-tts`)

Optional external app `packages/voice-tts/` (`1.0.0`, `defaultEnabled: false`, `multiInstance: true`, example instance `voice_main`, tools `voice_main__speak`, `voice_main__library`, `voice_main__send`) provides asynchronous speech synthesis and a persistent local voice library over OpenAI-compatible `/audio/speech` endpoints (such as OpenAI TTS, Fish Speech, GPT-SoVITS, or CosyVoice gateways):

- **Endpoint & SSRF safety:** Configure `baseUrl`, `model`, `voice`, `format` (`mp3` / `ogg` / `wav`), `speed`, and `tokenEnv` (or `settings.apiKeyEnv`, default `VOICE_TTS_API_KEY`; leave the credential unset for unauthenticated local gateways). `allowLocalBaseUrl` defaults to `false` (public IPs only); enable it explicitly for loopback or LAN TTS servers. Enforces a UTC daily synthesis cap (`requestsPerDay`, default `60`) and audio magic-byte checks.
- **Asynchronous synthesis & listen-before-send:** `voice_main__speak` returns `voice:<uuid>` immediately, synthesizes audio in the background into `data/apps/<instanceId>/`, and publishes a `ready` observation event when done. Audio-capable models can audition the clip via `view_event_media` before deciding whether to send or keep it locally.
- **Voice library & cross-platform sending:** `voice_main__library` (read-only, review-allowed) searches up to 500 local clips and their send history by keyword or voice; `voice_main__send` discovers permitted Discord, Telegram, or QQ instances via `call.apps.*` and sends `voice:<uuid>` to a Discord channel (`channel_id`), Telegram chat (`chat_id`, with optional `message_thread_id` and `caption`), or QQ group/friend (`group_id` / `user_id`) under the shared action ledger and [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md).

## Tools and continuity

All six external apps ship static `catalog.json` files with bare operation names, which the host qualifies as `<instanceId>__<op>` (for example `bili_main__browse`, `bili_alt__like`, `xhs_main__read`, `music_main__search`, `voice_main__speak`). Per-instance `tools.allow` / `tools.deny` rules use bare operation names (such as `"deny": ["like"]` on `bili_alt`) and appear in the unified WebUI **Tool Permissions** panel.

Core Bilibili and Xiaohongshu operations (`share` is available whenever a Discord, Telegram, or QQ instance permits message sending):

| Bare operation | Example tool | Behavior |
| --- | --- | --- |
| `browse` | `bili_main__browse` / `xhs_main__browse` | Discover items with an optional query. Previews do not count as having read the body |
| `following` | `bili_main__following` | List recent video posts from followed Bilibili creators (requires login cookie, supports `offset` pagination) |
| `read` | `bili_main__read` / `xhs_main__read` | Read content, record an actual experience with `sourceId`, and advance local reading progress |
| `history` | `bili_main__history` / `xhs_main__history` | Inspect local reading cache or `savedOnly: true` favorite cache with original `sourceId` and progress (not a full remote account listing) |
| `keep` | `bili_main__keep` / `xhs_main__keep` | Favorite (`saved: true`) or unfavorite (`saved: false`) an item on the logged-in platform account; personal notes stay local |
| `like` | `bili_main__like` / `xhs_main__like` | Like (`liked: true`) or unlike (`liked: false`) a discovered/read item on the platform account after checking remote state |
| `share` | `bili_main__share` | Send a Bilibili video as a standalone canonical link to Discord, Telegram, or QQ via `call.apps.*` (when targeting a QQ instance that permits `get_mini_app_ark`, signs and sends a mini-app `json` card instead) |
| `share` | `xhs_main__share` | Send a Xiaohongshu web-share URL (carrying its cached access token) as a standalone message to Discord, Telegram, or QQ via `call.apps.*` as one composite action |

In addition, `music` exposes `search`, `read`, `history`, `keep`, `share`; `voice-tts` exposes `speak`, `library`, `send`.

Discovery and reading persist standard experience records. Reading offsets and last-confirmed like/favorite state live in SQLite under `app:<instanceId>:*` via `ctx.storage`, surviving reloads and restarts (`apps migrate` automatically moves legacy `plugin:*` keys to the migrated instance). Local history caches keep up to 200 regular entries and 100 favorited entries; evicting old cache entries never unlikes or unfavorites on the remote platform. `platformFavorite` and `platformLike` reflect the last verified remote state and do not poll changes made on other devices. `*_history` is navigation state rather than external social evidence, while cited `sourceId` records follow normal memory retention.

Meaningful finds are saved by the digital life with `remember` citing the reading's `sourceId`, and multi-day interests use `update_pursuit`. Apps never fabricate preferences or turn every browse into a pursuit. Life wakes display available platform activities and when each was last done; memory reviews can inspect local reading history (`*_history`) without browsing live feeds.

Cross-platform sharing respects social context and never sends messages automatically on read. The standard `messaging.sendLink` capability supports permitted local chat, Discord, Telegram and QQ Bot instances. Use `instance` to choose a sending account. On Discord, Telegram, or QQ instances without `get_mini_app_ark`, `bili_main__share` sends the standalone canonical `https://www.bilibili.com/video/<bvid>` link. When targeting a QQ instance that enables `get_mini_app_ark`, `bili_main__share` signs and sends a release mini-app card (`verType=3` and `webURL`, returning signed `config.token` and `meta.detail_1.qqdocurl`); if the server returns an unsigned or incomplete card, `share` throws `ActionNotDispatchedError` before sending so no broken card goes out. `xhs_main__share` sends the canonical web share link (`discovery/item/<ID>?source=webshare&xhsshare=pc_web&xsec_token=…&xsec_source=pc_share`)—bare URLs without `xsec_token` and `xsec_source` return 404 on Xiaohongshu. Both share tools send only the link or card itself; any comment goes in a separate message if the digital life chooses. Commenting, replying, and publishing on external feeds are not exposed.

## Persona and system prompt

Built-in system instructions state only general perception and action invariants: do not re-fetch images already attached with text, an image URL alone is not a viewed image, subtitles are not watched video, and external account mutations require confirmed receipts. Tool names, parameters, and limits come from each app's tool declarations and activity guidance.

`persona.md` stays local and gitignored. Optional online-life preferences in a persona might look like:

- **Browsing Bilibili and Xiaohongshu:** Search for songs, drawing tutorials, or show discussions that catch your interest, or browse casually and skip anything dull—choose for yourself rather than browsing just to have something to report.
- **Saving and continuing:** Favorite items worth revisiting on your account and pick them back up from reading history; unfavorite when interest fades, without trying to curate an algorithmic feed.
- **Likes:** Like what genuinely appeals to you and unlike if your mind changes, without treating likes as a quota.
- **Sharing finds:** Share something only when it genuinely fits a friend or a recent group topic—send the link or card on its own line, add a short remark separately if you want, and never forward feeds mechanically.

## Requests, rate limits, and failure boundaries

RSS and YouTube use the [rolling limits above](#local-history-sharing-and-requests). Bilibili and Xiaohongshu default to 120 requests per UTC day with minimum gaps of 1.5 s and 3 s respectively. The corresponding UTC budgets are 200 for `music` and built-in `web-search`, and 60 for `voice-tts`. Budgets and cooldowns persist in SQLite across hot reloads. On Bilibili and Xiaohongshu, HTTP 403/412/429 responses or known Bilibili risk-control codes trigger a 15-minute cooldown without automatic retries.

Failed content fetches neither create experience records nor advance offsets; failed image attachments leave retrieved body text intact, and missing subtitles or comments are listed explicitly alongside partial content. Bilibili cookies go only to fixed Bilibili API hosts (never short-link or subtitle CDNs), and Xiaohongshu service tokens go only to the configured `baseUrl` without following redirects.

Favorites and likes run through `call.action` under the host's shared action budget and deduplication. Xiaohongshu uses idempotent service endpoints; Bilibili checks current folder/archive relation state first, skips redundant writes, and re-queries after mutation (`archive/relation` + `archive/like`, `xhs` `interactInfo.liked` + `/api/v1/feeds/like`). Local cache state updates only after confirmed success; timeouts or ambiguous responses record as `unknown` without blind retries, and secrets/cookies/CSRF tokens never enter action arguments or receipts.

## Validation and references

`test/rss-app.test.ts` and `test/youtube-app.test.ts` exercise packaged readers with fixture feeds, pages, caption tracks, API responses and a simulated video resolver. They check local progress, network limits, image references and chat policy without contacting live accounts.

`test/online-life.test.ts`, `test/music-plugin.test.ts`, `test/voice-tts.test.ts`, `test/web-search-providers.test.ts`, and `test/app-e2e-multi-instance.test.ts` cover cross-restart reading offsets, multi-part videos, non-video card filtering, provenance, missing subtitles, login failures, daily budgets, cooldowns, cancellation, URL/SSRF guards, life-wake integration, combined text-and-image delivery, verified likes/favorites, dual Bilibili account isolation with independent `tools.deny`, `call.apps.perform` cross-instance sharing, multi-provider built-in `web-search` hot reload, dual Music hot reload, and [ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md) static `app.json` + `catalog.json` discovery against bundled `packages/build.mjs` output.

External API references: [Aurabot Bilibili client](https://github.com/aureth-labs/dsh-aurabot-qq/blob/main/src/bili/api.js) and [xiaohongshu-mcp HTTP API](https://github.com/xpzouying/xiaohongshu-mcp/blob/main/docs/API.md). Architectural foundations: [single attention](adr/0002-single-attention-with-continuous-perception.md), [experience provenance](adr/0005-configurable-life-with-experience-provenance.md), [pursuits across days](adr/0014-pursuits-and-a-life-wake-that-sees-its-own-days.md), [between-thought reload](adr/0021-reload-scoped-plugins-between-thoughts.md), [unified apps](adr/0031-unify-adapters-and-plugins-as-apps.md), and [Qiuyue OS architecture](adr/0034-digital-life-operating-system-architecture.md).
