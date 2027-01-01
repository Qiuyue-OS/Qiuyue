# Online life

[Back to README](../README.md) · [简体中文](online-life.zh.md)

Six optional apps give the digital life things to find, read, watch, listen to and share: Bilibili (`bilibili`), Xiaohongshu (`xiaohongshu`), RSS (`rss`), YouTube (`youtube`), Music & Lyrics (`music`) and Custom Voice TTS (`voice-tts`). When to browse, what to remember and what to share are its own decisions. There is no separate AI session per platform, and no timer forces it to browse. Web search and web page reading are [built-in apps](apps.md#built-in-pre-installed-apps).

Start with [enabling the apps](#enabling-life--media-apps), then the section for each platform. What the apps have in common is described once: [records](#tools-and-continuity), [likes and favorites](#likes-and-favorites), [sharing](#sharing) and [request limits](#requests-rate-limits-and-failure-boundaries).

## Enabling Life & Media Apps

None of the six runs until you install its package and add an instance. [Apps](apps.md#installable-app-packages-packages) covers packages, instances, permissions and reloading for all apps.

1. Install the packages. The desktop app and the Docker image offer them under **Apps → App marketplace**. From a source checkout, run:

   ```sh
   npm run app:install -- rss youtube
   # Any of: bilibili xiaohongshu rss youtube music voice-tts. Add --dir <path> for a custom appsDirectory.
   ```

2. Add an instance with **Apps → Apps & accounts → Add instance**, or under `apps` in `config.json` as the sections below show. The examples use the instance IDs `bili_main`, `xhs_main`, `rss_main`, `yt_main`, `music_main` and `voice_main`.
3. Click **Hot-reload**, or run `npm start -- apps reload all --config config.json`.

Each app can have several instances, each with its own credential name (`tokenEnv`), history, data folder (`data/apps/<instanceId>/`) and permissions. Tools are named `<instanceId>__<op>`, such as `bili_main__read`, even when there is only one instance. `tools.allow` and `tools.deny` take the bare operation name (`"deny": ["like"]`), and **Permissions** in the WebUI edits the same lists.

Browsing on its own in quiet stretches also needs autonomous life (`life.enabled`, on by default). Enabling an app does not turn it back on if you switched it off. Reading a link from a chat does not depend on it.

Disabling an instance removes its tools and activities and keeps its history. To uninstall a package:

1. Delete every instance that uses it and reload. A disabled instance counts too: the daemon does not start while `config.json` names a missing app.
2. Click **Uninstall** in the marketplace, or run `npm start -- apps remove <id> --config config.json`.

Experience records, stored state and `data/apps/<instanceId>/` remain, and a reinstall under the same instance ID uses them again.

## Bilibili (`bilibili`)

Operations: `browse`, `following`, `read`, `history`, `keep`, `like` and `share`.

Public videos can be browsed and read without logging in. The followed-creator feed, many subtitle tracks, likes and favorites need a login cookie. Save it as the credential `BILIBILI_COOKIE` (**Models & keys → Credentials**, or `credentials.json`), then hot-reload. The value is an ordinary cookie string:

```text
SESSDATA=<value>; bili_jct=<value>
```

`following` needs `SESSDATA`. Likes and favorites need both. Only Bilibili's login and device cookies are sent, and only to its API.

The instance's `tokenEnv` holds the credential name, never the cookie. When `tokenEnv` is empty or `BILIBILI_COOKIE`, `settings.cookieEnv` can supply the name instead.

`accountId` is optional. It is the UID of the account the cookie belongs to, the number in `space.bilibili.com/<UID>`. If you set it and it differs from the cookie's account, likes and favorites are refused. Two enabled instances cannot have the same UID. A second account gets its own instance and credential name:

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

Reading:

- `read` accepts a BV or av ID, a video URL (`?p=2` picks a part) or a `b23.tv` short link to a video.
- `browse` without a query lists popular videos, which are not personal recommendations. With a query it searches videos and leaves out courses and other non-video cards.
- `following` lists recent videos from followed creators. Pass the returned `nextOffset` as `offset` for older ones.
- Each `read` returns one part: its description, up to 80 subtitle lines (about 10,000 characters) and up to 8 top comments. It saves the position in the subtitles, not a playback time. Once a part's subtitles are finished, the next read moves to the next part. Finishing one part does not mean the whole video has been read. `restart: true` starts over.
- Missing subtitles, subtitles that need a login and failed requests are stated in the result. A part without readable subtitles is never marked finished; pick another with `?p=`.

Favorites go to your folder named "默认收藏夹" (the default favorites folder), or to the folder whose ID you set in `settings.favoriteFolderId`. If there is no single matching folder, `keep` fails and changes nothing. Removing a favorite takes the video out of that folder only.

## Xiaohongshu (`xiaohongshu`)

Operations: `browse`, `read`, `history`, `keep`, `like` and `share`.

Deploy [xpzouying/xiaohongshu-mcp](https://github.com/xpzouying/xiaohongshu-mcp) separately and sign in to it. The app calls its HTTP API; the model is not given the service's MCP tools. The browser login stays in that service, and the digital life never receives its cookies.

Set `settings.baseUrl` to the service (default `http://127.0.0.1:18060`). If the service requires `AUTH_TOKEN`, save the same value as the credential `XIAOHONGSHU_TOKEN`, or name another credential in `tokenEnv`. When `tokenEnv` is empty or the default, `settings.tokenEnv` can supply the name instead.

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

Reading:

- `browse` returns one batch of recommendations or search results, up to 10 notes. There is no next page; search again for others.
- Opening a note needs its access token (`xsec_token`). `browse` saves it privately, so the model passes only the note ID to `read`. `read` and `share` also accept a full note URL with `xsec_token`, or an `xhslink.com` short link. Short links are followed for at most 4 hops, only to Xiaohongshu hosts, without the service token or cookies. If a token has expired, find the note again; the app does not retry.
- `read` returns the text, a few comments and the note's pictures in one result, so a model sees text and pictures together. It attaches at most `limits.maxImages` pictures (default 4, never more than 20), 5 MB each and 12 MB in total. `imageDelivery` lists what was `attached`, `failed` and `omitted`. The last two have not been seen; `view_event_image` can fetch them by `sourceId`.
- A video note also returns its length and the platform's subtitles where it has them (Chinese preferred, about 10,000 characters at most). The video itself is [watched on request](#watching-video). Live Photo motion and sound are not perceived.

## RSS and YouTube

Neither needs an account, key or cookie. This example follows [arXiv](https://info.arxiv.org/help/rss.html) and [Google for Developers](https://www.youtube.com/channel/UC_x5XG1OV2P6uZZ5FSM9Ttw):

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

### RSS subscriptions

Operations: `feeds`, `browse`, `read`, `history`, `keep` and `share`.

- `feeds` defaults to `[]`. Add up to 50 public HTTP(S) URLs, each with a unique ID of 1–48 letters (A–Z or a–z), digits, hyphens or underscores; `title` and `tag` are optional. RSS joins free-time activities once there is a feed. `rss_main__feeds` shows the last fetch time and error of each subscription.
- `browse` checks all feeds, or filters by `feed_id`, `tag` and `query`. It parses up to 50 items per feed (RSS 2.0, Atom 1.0 or [JSON Feed 1.0/1.1](https://www.jsonfeed.org/version/1.1/)) and returns previews of the 50 newest matches.
- `read` takes a discovered `id` or a public article `url`. It prefers the full text in the feed. If the feed has only a summary shorter than 400 characters, it tries the article page. When only a summary is available, `summaryOnly` and `warnings` say so. A page holds up to 9,000 characters: call again to continue, pass `offset` to jump or `restart: true` to start over. Up to 12 image URLs are listed; open one with `view_event_image` and the `sourceId`.
- `maxFeedBytes` and `maxArticleBytes` default to 2,000,000 bytes each.

### YouTube channels and captions

Operations: `browse`, `read`, `history`, `keep` and `share`.

- `channels` defaults to `[]`. Add up to 50 channel IDs (`UC` followed by 22 letters, digits, hyphens or underscores), each with an optional title. `browse` reads each channel's public Atom feed. With a `query` it uses [Data API search](https://developers.google.com/youtube/v3/docs/search/list), which needs a key.
- `read` takes an 11-character video `id`, or an HTTPS `url` of a watch page (including mobile), a Short or `youtu.be`. It returns public metadata, the description, chapters when present and timestamped captions, up to 80 lines or 10,000 characters per call. Call again to continue, or pass `restart: true`.
- `preferredCaptionLangs` takes up to eight language codes and defaults to the list in the example. Among the listed languages, a manual track beats an auto-generated one.
- If captions are unavailable, the result says so and the transcript stays incomplete. If the watch page requires sign-in, the app tries public oEmbed metadata. A description reused from an earlier browse result is marked `descriptionSource: "cached-preview"`.
- For search and up to eight [public comments](https://developers.google.com/youtube/v3/docs/commentThreads/list) per read, save a YouTube Data API v3 key as `YOUTUBE_API_KEY` (**Models & keys → Credentials**, or the daemon's environment) and reload. To use another credential name, set the instance's `tokenEnv`, or else `settings.apiKeyEnv`; the app looks up that one name only. `comments: false` skips comments, and a comment error leaves the rest of the result intact.
- Reading shows no frames and plays no sound; `view_event_image` shows the cover. Watching is off by default: install `yt-dlp` and `ffmpeg` on the daemon's `PATH`, set `enableYtDlp: true` and reload. See [Watching video](#watching-video).

## Music & Lyrics (`music`)

Operations: `search`, `read`, `history`, `keep` and `share`. No account or key is needed.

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

`country` is the iTunes catalog to search (default `CN`). `maxResults` defaults to 8 and goes up to 20.

- `search` finds songs or artists through the iTunes Search API. `read` takes an `id`, or a `title` with an optional `artist`, and adds plain and synced lyrics from LRCLIB.
- `settings.customApiBaseUrl` points at a service you host, such as NeteaseCloudMusicApi (loopback allowed, redirects not followed), and enables `source: "netease"` search and lyrics. If it needs a Bearer token, save it as `MUSIC_API_TOKEN`, or name another credential in `tokenEnv` or `settings.apiKeyEnv`.
- A reading keeps the 30-second preview as `audio 0`. A model that takes audio can hear it with `view_event_media(id: sourceId, index: 0)`; other models are told they cannot, and nothing is downloaded. From NetEase the audio may be a whole song or a trial clip, and the result says which. Reading lyrics or hearing a preview is not hearing the song. `view_event_image` shows the cover.

## Custom Voice TTS (`voice-tts`)

Operations: `speak`, `library` and `send`. The app calls `<baseUrl>/audio/speech` on an OpenAI-compatible service, such as OpenAI TTS or a Fish Speech, GPT-SoVITS or CosyVoice gateway.

Once the instance exists, set up the model under **Models & keys → Models** and the daily limit under **Configuration → App settings** ([WebUI management](apps.md#webui-management)). Or edit `config.json`:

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

These three values are the defaults. `format` is `mp3` (default), `ogg` or `wav`, and `speed` ranges from 0.25 to 4 (default 1). Save the key as the credential `VOICE_TTS_API_KEY`, or name another in `tokenEnv` or `settings.apiKeyEnv`. A gateway without authentication needs none.

Only public addresses are allowed by default. For a gateway on this machine or your LAN, set `"allowLocalBaseUrl": true`. Link-local and cloud metadata addresses are always refused, and redirects are not followed.

- `speak` takes up to 2,000 characters, returns `voice:<uuid>` at once and synthesizes in the background. The clip is saved in the instance's data folder, and an observation says that it is ready or why it failed. A synthesis cut off by a restart is reported on the next start.
- A model that takes audio can listen with `view_event_media` before deciding whether to send the clip.
- `library` searches up to 500 saved clips by keyword or voice and shows where each was sent. For `send`, see [Sharing](#sharing).

## Watching video

A Bilibili, Xiaohongshu or YouTube reading carries its video as media index `0`. Reading does not play it: the digital life calls `view_event_media` with the reading's `sourceId` to see and hear it. Stream addresses expire, so the app fetches one at that moment.

- **Bilibili** requests the HTML5 stream, a single 360p MP4 with picture and sound, from Bilibili's video CDN without your cookie.
- **Xiaohongshu** reads the note again with the saved token and takes the smallest MP4 that has an audio track. If the token is gone, find the note again with `browse`.
- **YouTube** needs `enableYtDlp: true`. It runs `yt-dlp` without a shell on the video's watch URL and accepts only an HTTPS stream on a `googlevideo.com` subdomain.

A video over `limits.maxMediaSeconds` or `limits.maxMediaBytes` is watched in segments cut by `ffmpeg`. Each segment's label gives the `from` value that continues, and the digital life may stop after any segment; the apps save no watch position. Without `ffmpeg` on the daemon's `PATH`, only videos within both limits can be watched, and a model without video input gets no still frames. Video costs roughly 100 tokens a second, about 30,000 for a five-minute segment. [Audio, video, and documents](usage.md#audio-video-and-documents) covers the limits and the still frames shown to a model without video input.

## Tools and continuity

- Browsing, searching and reading are saved as experience records, each with a `sourceId`. A preview does not count as having read the item.
- Each instance stores its history, reading positions and last confirmed like and favorite states, so they survive reloads and restarts.
- `history` lists local records, up to 200 recent items and 100 saved ones per instance. It is a way back to things, not new evidence about the outside world. Dropping an old entry changes nothing on the platform. RSS and YouTube also drop an entry, bookmark included, once the experience record behind it is deleted.
- To keep something in mind, the digital life calls `remember` and cites the `sourceId`. For an interest that spans days it uses `update_pursuit`. The apps do not invent preferences or turn every browse into a pursuit. Cited records follow the usual memory retention.
- In free time the digital life sees the platform activities and when each was last done. A memory review can read local history, the RSS subscription list and the voice library, but cannot browse.

In the WebUI, open an app under **Apps → Quick launch** to search its history or library. For RSS and YouTube, type `is:saved`, alone or with keywords, to list only bookmarks.

## Likes and favorites

| App | `keep` | `like` |
| --- | --- | --- |
| Bilibili | adds the video to your favorites folder or removes it | likes or unlikes on your account |
| Xiaohongshu | favorites or unfavorites on your account | likes or unlikes on your account |
| RSS, YouTube, Music | bookmarks locally; nothing is sent to the platform | none |

`keep` takes `id`, `saved` (`true` or `false`) and an optional `note`, which stays local. `like` takes `id` and `liked`. The item must have been found or read first. On Bilibili and Xiaohongshu these are real actions on your account, and what they do to your recommendations is up to the platform. A like does not favorite an item or mark it as read, and the `savedOnly` filter looks at favorites only.

On Bilibili and Xiaohongshu:

- Every write is recorded in the action ledger and counts toward the hourly action budget.
- Bilibili likes and favorites and Xiaohongshu likes check the current state first, skip the write if it already matches, and check again afterwards. Xiaohongshu favorites rely on the service's confirmation.
- Local state changes only after a newly confirmed success. Otherwise the result says `confirmed: false` and `localUpdated: false`; an earlier success receipt does not count, because the state may have changed since.
- A timeout or unclear reply is recorded as `unknown` and not retried. A later identical call checks the current state first where the app can. If it still does not match, the host does not submit the request again while the outcome is unknown.
- `platformFavorite` and `platformLike` hold the last confirmed state and its time. Changes made on your phone or elsewhere are not synced.
- Access tokens, cookies and CSRF tokens never appear in action arguments or receipts.

## Sharing

Reading something never sends it. `share` (`send` for voice clips) is offered only when a chat instance permits `messaging.sendLink` (`messaging.sendVoice` for voice); Local Chat, Discord, Telegram and QQ Bot provide both. Pass the item and `conversation`, a [canonical reference](apps.md#canonical-conversation-and-person-identity) such as `local:default:private:main`. Add `instance` when more than one chat instance matches.

| App | What is sent |
| --- | --- |
| Bilibili | `https://www.bilibili.com/video/<bvid>`, with `?p=` when you pass a part |
| Xiaohongshu | the web share link with its access token |
| RSS | the article title and URL |
| YouTube | the watch link |
| Music | title, artist and link in one message |
| Voice TTS | the saved clip as a voice message, with an optional `caption` |

Anything the digital life wants to say about it goes in a separate message. A conversation set to `observe-only` is refused. Sends are recorded in the shared action ledger; if the outcome is unknown, check `inspect_actions` before sending again ([ADR-0008](adr/0008-preserve-unknown-action-outcomes.md)). The apps cannot comment, reply or publish on the platforms themselves.

A Xiaohongshu share link has the form `discovery/item/<ID>?source=webshare&xhsshare=pc_web&xsec_token=…&xsec_source=…`, so sharing needs the note's token: find or read the note first, or pass its full link. Without the token and `xsec_source`, others get Xiaohongshu's 404 page. The `url` in a reading result has neither and only identifies the note.

Bilibili can send a signed QQ mini-app card instead of the link, but only through a chat instance of platform `qq` that allows `get_mini_app_ark` and `send_group_msg` or `send_private_msg`. No app in this repository does; the official QQ Bot gets the plain link. If the card comes back unsigned or incomplete, the share fails before anything is sent.

## Requests, rate limits, and failure boundaries

Each instance has its own budget. These are the defaults of `settings`:

| App | `requestsPerDay` | Counted | `requestGapMs` | `timeoutMs` | Cooldown after HTTP |
| --- | --- | --- | --- | --- | --- |
| Bilibili | 120 | per UTC day | 1500 | 20000 | 403, 412, 429 (also Bilibili risk-control codes) |
| Xiaohongshu | 120 | per UTC day | 3000 | 60000 | 403, 412, 429 |
| RSS | 120 | rolling 24 hours | 1000 | 15000 | 403, 412, 429 |
| YouTube | 120 | rolling 24 hours | 1500 | 20000 | 429 |
| Music | 200 | per UTC day | 1000 | 20000 | 403, 412, 429 |
| Voice TTS | 60 syntheses | per UTC day | none | 60000 | none |

A cooldown lasts `cooldownMs` (default 900000, 15 minutes), and nothing is retried automatically. Budgets and cooldowns survive reloads. One read may take several requests. Traffic from `yt-dlp` and `ffmpeg` is not counted. A reload with invalid settings keeps the running version ([hot reload](apps.md#hot-reload-lifecycle)).

- A `read` that fails creates no record and moves no reading position. A picture that fails to load leaves the text in place. When subtitles or comments fail, what was read is saved and the result says what is missing.
- RSS and YouTube requests go only to public addresses, checked at every hop, with at most four redirects.
- Bilibili cookies go only to Bilibili's API, never to short-link, subtitle or video hosts. The Xiaohongshu service token goes only to `baseUrl`, the music token only to `customApiBaseUrl` and the voice key only to its `baseUrl`, without following redirects.

## Persona and system prompt

The built-in system instructions state only general rules: do not re-fetch pictures that arrived with the text, an image URL is not a viewed image, subtitles are not watched video, and account changes need a confirmed receipt. Tool names, parameters and limits come from each app.

`persona.md` stays local and is not committed to Git. Online-life preferences in a persona might look like this:

- **Browsing Bilibili and Xiaohongshu:** Search for songs, drawing tutorials, or show discussions that catch your interest, or browse casually and skip anything dull—choose for yourself rather than browsing just to have something to report.
- **Saving and continuing:** Favorite items worth revisiting on your account and pick them back up from reading history; unfavorite when interest fades, without trying to curate an algorithmic feed.
- **Likes:** Like what genuinely appeals to you and unlike if your mind changes, without treating likes as a quota.
- **Sharing finds:** Share something only when it genuinely fits a friend or a recent group topic—send the link or card on its own line, add a short remark separately if you want, and never forward feeds mechanically.

## References

External APIs: the [Aurabot Bilibili client](https://github.com/aureth-labs/dsh-aurabot-qq/blob/main/src/bili/api.js) and the [xiaohongshu-mcp HTTP API](https://github.com/xpzouying/xiaohongshu-mcp/blob/main/docs/API.md). Design decisions are listed in the [ADR index](adr/README.md).
