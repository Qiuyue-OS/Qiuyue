# Qiuyue OS System Operations Manual

[Back to README](../README.md) · [简体中文](usage.zh.md)

After the first-start steps in the [README](../README.md), use this manual to configure and administer **Qiuyue OS** ([ADR-0034](adr/0034-digital-life-operating-system-architecture.md)). Every `config.json` key is listed in the [configuration reference](configuration.md). To upgrade or roll back, see [Upgrading](upgrading.md).

- [Models](#models)
  - [Sign in with ChatGPT](#sign-in-with-chatgpt) · [Sign in with DeepSeek](#sign-in-with-deepseek) · [GitHub Copilot, Grok and Kimi Code](#github-copilot-grok-and-kimi-code) · [Custom endpoints](#custom-endpoints)
  - [Audio, video, and documents](#audio-video-and-documents) · [Tools loaded on demand](#tools-loaded-on-demand)
  - [Inheritance and compaction](#inheritance-and-compaction) · [Image generation](#image-generation-appsdrawing)
- [Memory](#memory)
  - [Raw record retention](#raw-record-retention) · [How memories fade](#how-memories-fade) · [Tuning the curve](#tuning-the-curve-memoryfading)
  - [Semantic memory](#semantic-memory-embedding) · [Reading and revisiting memories](#reading-memories-and-revisiting-older-entries)
  - [Recognizing someone across accounts](#recognizing-someone-across-accounts) · [Replaying memory](#replaying-memory)
- [Autonomous life and limits](#autonomous-life-and-limits)
  - [Autonomous life](#autonomous-life-life) · [Limits](#limits-limits) · [Conversation policies](#conversation-policies-policies)
- [Persona and system prompt](#persona-and-system-prompt)
  - [Starter templates and character cards](#starter-templates-and-character-cards)
- [Apps](#apps)
- [Terminal management](#terminal-management)
  - [Running commands under Docker](#running-commands-under-docker) · [Live view](#live-view)
- [Management page](#management-page)
  - [Features that need a local connection](#features-that-need-a-local-connection) · [Connecting bot accounts](#connecting-bot-accounts)
  - [Private chat](#private-chat) · [Model pricing](#model-pricing) · [Gallery](#gallery)
- [Diagnostics and troubleshooting](#diagnostics-and-troubleshooting)
  - [Troubleshooting](#troubleshooting) · [Reading health diagnostics](#reading-health-diagnostics) · [When thinking stops](#when-thinking-stops)
- [Life Snapshot backup and offline restore](#life-snapshot-backup-and-offline-restore)
- [Kernel settings, credentials, and interface language](#kernel-settings-credentials-and-interface-language)
  - [Credential vault](#credential-vault) · [Unattended Linux startup](#unattended-linux-startup) · [Docker key storage](#docker-key-storage)
  - [Database and socket paths](#database-and-socket-paths)

## Models

Under **Models & keys → Primary**, sign in with DeepSeek, ChatGPT, GitHub Copilot, Grok or Kimi Code, or choose **Custom endpoint**. A custom endpoint offers **Online services** (built-in providers), **Local models** (local servers), and **Custom** (your own URL and API format, or a saved provider). **Review** and **Compaction** show the same choices once you select **Configure independently**. Model changes normally take effect after a restart.

`model` runs everyday thinking and actions. Optional `review.model` and `compaction.model` accept the same complete model configuration. `model` and `review.model` must understand images. `compaction.model` may be text-only, in which case images are sent as text placeholders. All three share one persona, long-term memory, and continuing state.

`model.thinkingLevel` sets how much a reasoning model thinks before each turn: `off` (the default), `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. A custom model also needs `reasoning: true`. A level the model does not support is moved to one it does, and `validate` and the management page warn about it. Transient 429 and 5xx errors are retried automatically (`model.maxRetries`, default `2`).

Adjust sampling under **Advanced settings**. For example, use a `temperature` of `0.7` for chat and `0.2` under **Review** for steadier reviews. Clearing a field restores the model default; `0` is sent as zero. OpenAI-compatible Chat Completions and Responses also offer `top_p`, and Chat Completions adds frequency and presence penalties. Change one at a time and send a test request before saving. Some models restrict sampling, Anthropic Messages omits temperature during extended thinking, and the ChatGPT and DeepSeek sign-ins have no sampling controls.

**Behind a proxy:** the desktop app has its own [proxy setting](desktop.md#proxy-and-startup). When you start `run` or `webui` yourself (terminal, systemd, Compose), set `NODE_USE_ENV_PROXY=1` along with `HTTPS_PROXY`, and list loopback and local model hosts in `NO_PROXY`.

### Sign in with ChatGPT

Choose **Sign in with ChatGPT** on the Models page, or run:

```sh
npm run dev -- auth openai login --config config.json
```

The CLI listens on `127.0.0.1:1455` before opening the browser. If the port is busy, add `--port 0` for a free one or name another. Over SSH or in Docker, add `--no-browser`, then forward the loopback port or paste the final redirect URL into the waiting CLI within ten minutes. Keep both URLs private. Closing the CLI cancels the attempt.

- `auth openai status` lists saved registrations. A plain `login` renews the selected one or retries a sign-in that did not finish, `login --add-account` adds another, and `login --account <accountId>` picks a saved one, even when two show the same email. The active account changes only after [OpenAI's identity checks](https://developers.openai.com/siwc/token-sharing-open-source/sign-in/) pass.
- `status=plan_disabled` means you are signed in but may not use the plan. Run `login --reconsent` to ask again, or use your own API key.
- `status=reauth_required` means you need to sign in again. If `recovery` is `verification_pending`, `login --account <accountId>` finishes verification without another token request. If it is `refresh_unknown`, sign in again and check connected apps in ChatGPT Settings. Qiuyue never switches to a paid API key on its own.
- `auth openai logout [--account <accountId>]` signs out, attempts [remote revocation](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions/), and clears the local tokens. If it reports `revocation=unconfirmed`, disconnect the app in ChatGPT Settings. A registration left `revoking` must finish logout before it can sign in again, so run it once more.

A sign-in made before first setup is tied to that configuration path. If the configuration later goes missing or a link to it breaks, restore it first. Without a configuration, `logout` needs `--account`.

To use the account, set `model`, `review.model`, or `compaction.model` to a model it offers, with the reserved credential name and no API key:

```json
{ "provider": "openai", "id": "gpt-4.1", "apiKeyEnv": "OPENAI_CHATGPT_OAUTH" }
```

The management page lists the models your account can see; the built-in catalog does not prove access, so refresh after switching accounts. The reserved name works only for `openai` at `https://api.openai.com`, for listing models and streaming Responses requests. For a model the catalog lacks, also give its capability fields, `"api": "openai-responses"`, and `"baseUrl": "https://api.openai.com/v1"`, without `samplingParams`. Embeddings, both rerankers, and image generation need separate API keys under other names. Restart after changing model settings; a new sign-in or refreshed token applies to the next request.

Usage marked `billingMode: "subscription"` is an API-equivalent estimate, not a charge. Unknown prices stay empty and no currency is converted. Check [ChatGPT usage](https://chatgpt.com/settings/usage) for your real limits. While the account is rate limited or out of quota, `auth openai status` shows `retryAt` (Unix milliseconds), the next time Qiuyue will try. It does not predict when your plan resets.

Sign-ins are stored in `credentials.oauth.json` in the credentials directory, and profiles that share the directory share them. Life Snapshots leave the file out, so sign in again after restoring on another host. The names `credentials.oauth.json` and `credentials.oauth.json.*` are reserved; use other names for your own files.

### Sign in with DeepSeek

Choose **Sign in with DeepSeek** under **Models & keys → Primary** (or under **Review** or **Compaction** when configured independently), then **Continue in browser**. Requests are billed to your DeepSeek account balance, which the page shows.

- Sign-in happens on the management page or in the desktop app; there is no CLI command. The page must be open at a loopback address with a port, such as `http://127.0.0.1:8848`; from another machine, use an SSH tunnel. Under Docker, see [features that need a local connection](#features-that-need-a-local-connection).
- Only built-in DeepSeek models at `https://api.deepseek.com` can use it, and the primary and review models need image input. The configuration holds `"apiKeyEnv": "DEEPSEEK_PLATFORM_OAUTH"`, and the token is saved with your other credentials.
- **Switch account** signs in to another account. **Sign out** clears the local token and asks DeepSeek to revoke it. If the page says revocation is unconfirmed, you are still signed out on this machine. Sign in again when the page asks.

### GitHub Copilot, Grok and Kimi Code

Choose the provider’s sign-in option under **Models & keys**. **For GitHub Copilot, Pi may enable additional models in your GitHub account during sign-in.** Open the verification link on a trusted device, check the account and requested permissions, and enter or confirm the displayed code. Never share the code or approve one sent by someone else. Keep the page open until sign-in finishes, then choose an available model and save. If the code expires, start again.

The CLI can wait for approval without a browser or a callback port on the host. Replace `github-copilot` with `xai` for Grok or `kimi-coding` for Kimi Code:

```sh
npm run dev -- auth github-copilot login --config config.json
npm run dev -- auth github-copilot status --config config.json
```

Press Ctrl+C to cancel a pending login. `status` lists the account’s available built-in models when signed in. Signing in alone does not change your model. Use one of these configurations for `model`, `review.model` or `compaction.model`, replacing the example ID with one from `status`:

| Account | Example model configuration |
| --- | --- |
| GitHub Copilot | `{ "provider": "github-copilot", "id": "claude-sonnet-4.6", "apiKeyEnv": "GITHUB_COPILOT_OAUTH" }` |
| Grok | `{ "provider": "xai", "id": "grok-4.3", "apiKeyEnv": "XAI_OAUTH" }` |
| Kimi Code | `{ "provider": "kimi-coding", "id": "k3", "apiKeyEnv": "KIMI_CODE_OAUTH" }` |

These reserved names select an account, not an environment variable to populate. Use only the matching provider’s built-in models. Do not supply an API key, custom URL, protocol, headers or input capabilities. For **API billing** instead, choose the separate xAI or Kimi API key option under **Custom endpoint → Online services**. Sign-in uses the account’s plan and limits; subscription cost estimates are not invoices. Check the provider for actual usage and charges.

Only a signed-in operator can manage these accounts in the WebUI. Protect `credentials.oauth.json` with the profile’s vault. Profiles sharing the credentials directory share sign-ins. App credential permissions do not grant access to these tokens; use separate credentials for Apps, embeddings and reranking. **Sign out** or `auth github-copilot logout` clears the local sign-in. To revoke access at the provider, remove the authorization in that account’s settings.

### Custom endpoints

A custom endpoint takes `openai-completions`, `openai-responses`, `anthropic-messages`, Gemini's native `google-generative-ai`, or `google-interactions` (Gemini Interactions). The management page fills the fields for you under **Custom**. In `config.json`, give:

- `api`, one of the formats above, and `baseUrl`
- `id`, the model ID, and `provider`, any name you choose (default `openai`)
- `apiKeyEnv`, the credential name (default `MODEL_API_KEY`)
- `input`, which must include `"text"`, plus `"image"` for the primary and review models
- `contextWindow` and `maxTokens`, positive integers with `maxTokens` no larger than the window

When the ID matches a built-in catalog model, or you name one in `baseModel`, its model-specific settings such as thinking levels and image limits are reused. Gateway-dependent features are not assumed, and your explicit fields win. An OpenAI-compatible gateway looks like this:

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

A local server that needs no key (Ollama, LM Studio, or another OpenAI-compatible server) uses the reserved credential name `QIUYUE_LOCAL_NO_AUTH`, which works only with `openai-completions`:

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

LM Studio listens on `http://127.0.0.1:1234/v1` by default, and **Custom endpoint → Local models** finds both servers on these ports. Set `contextWindow` to what your server actually serves. It must exceed `limits.outputReserveTokens` plus `limits.contextSafetyTokens` (32768 + 2048 by default), so lower the reserve for a small window. If the model is slow to send its first token, raise `limits.modelIdleTimeoutMs`. Inside Docker, `127.0.0.1` is the container itself, so use a host address the container can reach.

A built-in Gemini model needs only provider `google` and an ID from `npm run dev -- models google`, without `api`. A Gemini-native custom endpoint looks like this; replace the ID and token limits with your model's:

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

Save `GEMINI_API_KEY` on the Credentials page or in an unencrypted `credentials.json`. Include the API version, usually `/v1beta`, and any gateway prefix in `baseUrl`. Requests send the key as `x-goog-api-key` to `models/{id}:streamGenerateContent`; with `"api": "google-interactions"` they go to `<baseUrl>/interactions`. See Google's [API reference](https://ai.google.dev/api). `embedding` and `apps.drawing` still use OpenAI-compatible endpoints.

Usually omit `compat`. For a `google-generative-ai` gateway whose model alias hides its capabilities, set `thinkingConfig` to `"level"` or `"budget"` and `requiresToolCallId` to match the endpoint. Set `supportsStrictMode` only according to the gateway's support for strict tool schemas. These switches do not apply to `google-interactions`.

**Check a model.** **Probe capabilities** on the Models page, or `npm run dev -- models probe [main|review|compaction] --config config.json`, sends real test requests for connectivity, vision, multi-turn tool replay, strict schemas, and more, and suggests `compat` settings that the page can apply in one click. To compare behaviour between models, run `npm run dev -- models eval [main|review] --config config.json`. It calls the configured model (billed requests) with simulated chats and an in-memory database, and sends nothing to chat platforms. See the [benchmark](benchmark.md).

### Audio, video, and documents

A model that hears, watches, or reads PDFs itself says so in `input`: add `"audio"`, `"video"`, or `"pdf"` beside `"text"` and `"image"` ([ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)). This works only with `google-generative-ai`, `google-vertex`, and `google-interactions`; other APIs reject the configuration. The built-in catalog lists only text and image, so a built-in Gemini model also needs the `input` list, which replaces the catalog's. Declare only what you have checked on your own route, since a gateway may drop media the model accepts. A model without the capability, including a separate review or compaction model, reads a line such as `(12s audio omitted: model does not support audio)` instead.

Voice messages from chat apps arrive with the observation for models that accept audio. Video, audio files, and PDFs appear numbered in the message line (`[video 0]`, `[file paper.pdf, document 0]`), and the digital life opens them with `view_event_media` (PDFs need `"pdf"` in `input`). Images sent as files are seen like ordinary images; images over 5 MB wait to be requested with `view_event_image`, and animated GIF and WebP images are sampled into contact sheets so motion is visible. Documents that would take more than a quarter of `limits.contextTokens` are refused. Audio and documents the model cannot take are not fetched, and the context archive keeps notes instead of raw media. A restart checkpoint can briefly keep recent images within the request size limit.

The same delivery limits apply to every app. `limits.maxMedia` (default `4`) sets how many voice messages an observation delivers automatically (`0` leaves them all on demand). Nothing over `limits.maxMediaBytes` (default `12000000`) or `limits.maxMediaSeconds` (default `300`) is fetched whole. Videos that an app locates, such as from Bilibili or Xiaohongshu, are watched in segments within both limits: each segment says where it ends, and `view_event_media` with `from` continues from there. Segments are cut without re-encoding by `ffmpeg` on the daemon's `PATH`; without it, only videos that fit whole can be watched. A model that does not accept video (such as a vision-only review model) gets still frames instead: up to `limits.maxVideoStills` per segment (default `16`, `0` for none), at least 3 seconds apart and at most a quarter of `limits.contextTokens`, without motion or sound.

Each chat package's guide covers its own attachment readers, URL refresh rules, and platform permissions: [Discord](../packages/discord/README.md), [Telegram](../packages/telegram/README.md), and [QQ Bot](../packages/qq-bot/README.md).

### Tools loaded on demand

Seldom-used native operations are listed in the instructions by name and declared only when the model asks for them with `find_tools` ([ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)). Your allow and deny rules still apply. This is on by default (`model.deferredTools: "auto"`). Set `never` to declare every tool up front, or `in-place-only` to load on demand only on routes that can add tools mid-conversation without replacing the cached prefix.

For a custom gateway, enable `supportsMidConvoSystemMessages` in `compat` together with `supportsMidConvoToolChanges` (Anthropic Messages), `supportsAdditionalTools` (Responses), or `supportsMidConvoToolAdditions` (Chat Completions). Responses gateways that accept client-side tool search can use `supportsToolSearch` instead of `supportsAdditionalTools`; ChatGPT plan sign-in cannot. `google-interactions` needs no flag. For large tool sets, see [loading tools within the input budget](apps.md#loading-tools-within-the-input-budget).

### Inheritance and compaction

With no `review.model`, review follows `model`. With no `compaction.model`, each context summarizes with its own model; a set compaction model handles both. Leave an override out to inherit; an empty model object or `null` is invalid. Overrides never borrow fields from another model, and a failed request never switches models.

Review can set its own `review.limits.contextTokens` and `review.limits.outputReserveTokens`. `compaction.contextTokens` caps the summary request's window, and `compaction.summaryMaxTokens` caps the saved summary, which must fit back into its context. Summaries use no extra reasoning unless an independent compaction model sets `thinkingLevel`. Budget-based Anthropic reasoning needs more than 1,024 output tokens. `validate` reports the assignments, missing credentials, and budgets that are too small.

Primary context compaction runs in the background once the context passes `compaction.idleRatio` of its input budget (85%), thinking has been idle for `compaction.idleAfterMs` (30 seconds), and no event is waiting. New messages are answered from the existing context meanwhile; only a context over the full budget waits for the summary.

By default (`compaction.strategy: "auto"`), a ChatGPT subscription to `openai/gpt-6.3-astra` with no separate compaction model uses the Responses API's native compaction; everything else uses text summaries. Choose **Models & keys → Compaction → Primary context compaction → Text summary** to turn native compaction off. After you switch model, API, or account, the summary model rebuilds the history from the local archive, which counts toward call limits, and the new provider receives it. If the summary model refuses the old history, thinking continues with a short note and archive references. Original records and long-term memories stay. The `context_compacted` trace entry records the strategy used and the reason for any fallback.

After a change of `model` or `api`, restart: the working context carries over to the new model and is compacted if the new window is smaller. A fresh working context starts only when the effective instructions (persona, behavior preferences or full template, the fiction switch, app guidance), the connected accounts, or the tool set change. Long-term memory and continuing state are kept either way.

**Manage → Usage & cost → Breakdown by purpose** separates primary thinking, review, and compaction. Every attempt, retries included, counts toward the daily call limit. Missing usage or prices show as unknown, not as free.

### Image generation (`apps.drawing`)

With drawing enabled, the digital life generates and edits images with `imagen`, including edits guided by pictures from the gallery or chat. Set `apps.drawing.enabled` to `true`, point `apps.drawing.settings.baseUrl` and `apps.drawing.settings.model` at an OpenAI-compatible `/images/generations` and `/images/edits` endpoint, and name its key in `apps.drawing.tokenEnv` (default `MODEL_API_KEY`). Generation takes half a minute or more; the image arrives as an observation when ready, and requests give up after `settings.timeoutMs`. Images are kept in the gallery, independently of chat-record retention. Apply changes with `apps reload drawing`. There is no limit on how often it draws, so watch your endpoint's quota. See [Apps](apps.md#built-in-pre-installed-apps) for all settings.

<a id="memory-scheduling-and-policies"></a>

## Memory

### Raw record retention

`memory.retentionDays` (default `90`) sets how long raw records are kept; edit it in `config.json` or under **Configuration → Advanced → Context & memory budgets**. While not paused, the daemon deletes older records once an hour: processed and dismissed events (chat messages and other observations), thought records, diagnostic traces, the model call log, and finished or cancelled plans and pursuits. It keeps long-term memories and gallery images, events that a memory or unfinished matter cites, events behind actions whose outcome is still unknown, and events not yet processed or quarantined. Deleted records are gone from the database, so if you want an archive, raise the number or take a [backup](#life-snapshot-backup-and-offline-restore) first. A lower value applies as soon as you restart.

### How memories fade

By default an ordinary experience starts with a 14-day half-life. Passing details fade faster. Important moments and lasting impressions stay familiar longer. Recall can bring up a summary or a short cue, and a distinctive reference can surface one otherwise dormant memory. A deliberate lookup can still retrieve the full entry. Automatic display alone never strengthens a memory. Using a deliberate lookup in a new memory, or confirming it with a fresh experience, can make it last longer.

Use **Weaken** to make a memory come to mind less often. **Retire** takes it out of everyday use, **Restore** brings back a retired entry, and **Correct** creates a new version. History, original messages, commitments, drawings, and app files stay under their own retention rules. The same fact can be learned again.

### Tuning the curve (`memory.fading`)

Open **Configuration → Advanced → Memory fading** or set individual keys in `config.json`. To give ordinary experiences a 30-day half-life, add `"fading": { "normalHalfLifeDays": 30 }` inside the existing `memory` object. Unspecified fields keep their defaults. Restart the daemon to apply changes. The inspector and offline replay use the saved settings.

The [configuration reference](configuration.md#memoryfading) lists the half-lives, reinforcement weights, recall thresholds and ranking weights, with their defaults and ranges.

Changing initial durations affects entries without an earned half-life. Previously reinforced entries keep their earned duration, subject to the configured cap. Changing weights or the manual weakening factor affects future updates. No change rewrites history or adjusts [raw record retention](#raw-record-retention).

### Semantic memory (`embedding`)

Without embeddings, nothing comes to mind on its own; a deliberate `recall` still does word search, including Chinese. To recall by meaning, set `embedding.enabled` to `true` and point `baseUrl` and `model` at an OpenAI-compatible embeddings endpoint, either under **Models & keys → Embeddings** or in `config.json`; the key name `apiKeyEnv` defaults to `MODEL_API_KEY`. Save, then restart the daemon. Spontaneous recall combines similarity with fading, the current conversation and participants, and short bursts of messages (45 seconds).

- Calibrate `threshold` (spontaneous recall) and `searchThreshold` (deliberate search) for your model.
- List in `selfNames` the names people call the digital life, so a mention of its name does not match every memory that has it.
- Set `dimensions` only if the model accepts an output size. Changing or clearing it rebuilds the index at the next start, so check the returned size with **Test** first.
- Changing the model discards incompatible vectors and rebuilds the index of active memories. `recall` with `historical: true` also searches older versions, and may send up to four batches of ten lines of missing historical text to the embedder, newest first, so a large archive takes several searches to cover. Text search covers history without vectors.

**Rerank spontaneous recall.** Set `embedding.rerank.enabled` to `true` and set `model`, plus `baseUrl` and `apiKeyEnv` for a different OpenAI-compatible chat endpoint (otherwise they come from `embedding`). The endpoint receives recent chat context and candidate excerpts; with `generateDescriptions` on, it also receives memory text in the background to write missing descriptions. After saving, **Test saved settings** on either reranker checks it with two fictional memories.

- `disableThinking` (default `true`) sends `enable_thinking: false`, or `thinking: { "type": "disabled" }` on `api.deepseek.com`. If your gateway expects the other field, set `thinkingFormat` to `"thinking"` or `"enable_thinking"`. If it forwards only listed fields, name them in `allowed_openai_params`, for example `["thinking"]`.
- To choose `timeoutMs`, compare `latencyMs` in `recall_reranked` trace entries with how often `recall_error` entries for stage `rerank` time out. On timeout, vector recall is used.

**Rerank deliberate recall.** With embeddings enabled, add `embedding.searchRerank` with `enabled: true`, the full endpoint `url` (for example `https://rerank.example/v1/rerank`), `model`, and its own `apiKeyEnv` (never inherited), then restart. With `api: "flat"` (the default), `query` and `documents` are top-level and results come back in `results`. With `"nested"`, they go under `input`, options under `parameters`, and results come from `output.results`. When a `recall` text search has at least two hits, the endpoint receives the query, the local date, and up to `memory.recallLimit` results (date, kind, people, title, description, and up to 600 characters of text), and only changes their order. Errors and timeouts (`timeoutMs`, default `2000`) keep the local order. Reading by ID or scope skips reranking. The trace records `search_reranked`. `replay` also calls enabled rerankers, even with cached vectors.

### Reading memories and revisiting older entries

The digital life looks memories up itself with `recall`; you can read them under **Memories** or with `memory search` and `memory show`. Memory review starts after `memory.reflectionEveryEvents` (default `100`) substantive events have been processed, or after `memory.reflectionMaxHours` (default `24`) with unread chat, looking back up to 7 days per conversation so a pause does not drop anything from review. During review the digital life considers people and experiences worth remembering, misunderstandings and outstanding promises, and whether to change how it relates to others.

`memory.revisitBatch` (default `4`, `0` disables) sets how many old experiences it goes back over at a time. An interrupted review or revisit stays due and is tried again after ten minutes; what was already saved stays.

### Recognizing someone across accounts

The digital life can connect two accounts it has seen take part with `link_person`, and correct a mistake with `unlink_person`. A name or account ID mentioned in a message does not count as having seen the account. Linked accounts share impressions and recall right away. A private conversation stays private even when the same person is in a group.

Under **Memories → People & impressions**, open a person to see direct and indirect links, or run `npm start -- person list` to see pairs and groups. To undo a direct link, use **Unlink** or `npm start -- person unlink <refA> <refB>`. If another path still connects the accounts, they keep sharing impressions; removing the last path separates them without rewriting their memories.

### Replaying memory

`replay` asks of past moments what memory a thought would have had in view, with the memories held at that moment and the code a thought runs now. It only reads the database and can run beside the daemon. It embeds only the messages of the cases and keeps those vectors in `<cases>.vectors.json`.

```sh
npm start -- replay data/eval/cases.json --config config.json
```

The cases file is a JSON array kept with your private data. Each case has an `id`; `triggers`, the event IDs the thought observed; and `gold`, the IDs of memories, in any version, that say what the moment needed. Leave `gold` empty when no memory held then said it. `query` is what a deliberate search would have asked, `did` is what the digital life actually did (`used`, `missed`, `wrong`), and `where` and `note` are yours. Read a memory before naming it as gold: citing an event does not mean it says what happened there.

Each case comes out as `supplied` (came with the thought as development), `recalled` (came to mind by itself), `listed` (its title came with the thought, one read away), `findable` (only a deliberate search finds it), `missed` (held, but neither reaches it), or `unrecorded`. The report gives IDs, counts, similarities, and ranks, and nothing a memory or message says.

## Autonomous life and limits

### Autonomous life (`life`)

Switch autonomous life on or off under **Manage → Overview**, or with `life on` and `life off`. A new database starts with it on; `life.enabled` only sets that initial state. **Configuration → Autonomous life** controls fictional daily life, whether to offer free time when chats go quiet, and how many free-time wakes happen per day (default 8). The scheduler picks the times, using the quiet and gap intervals in `life.freeTime`.

The first life wake of the day shows the date, weekday, holiday cues, and commitments due within 48 hours, and invites the digital life to sketch two or three plans. Recent plans help it notice repetitive routines. It decides when to write a diary entry. Fictional experiences and notes are flagged and can be filtered in Memories.

With `rest: true` on `schedule_activity`, it puts off free-time wakes and unaddressed group chat. An optional `watch` for people, conversations, or keywords lets a matching event wake it early with the messages it missed ([ADR-0016](adr/0016-hold-group-chat-while-resting.md)).

After a mention, reply, poke, or `watch` match, it can follow ordinary messages in that group, channel, or thread without being mentioned again. It can go back to sleep with `resume_rest`, on its own or with a goodnight message. Otherwise each conversation goes quiet for it after five minutes without its participation. The original wake time and watch cues stay. To get up early, it ends the plan with `finish_activity`.

`life.calendarMarkers` chooses the holiday cues for the first life wake, independently of interface language: `default` and `cn` include international and Chinese holidays, `international` only international ones, and `none` leaves them out. The date and weekday still follow `timeZone`.

### Limits (`limits`)

Set limits under `limits` or **Configuration → Advanced → Pace and limits**. By default there is no daily call limit, hourly action limit, or whole-thought time limit. The [configuration reference](configuration.md) lists every key and its default. This is what happens when a limit is reached:

- `modelCallsPerDay`: thinking stops until 00:00 in `timeZone`. Compaction and memory review count too. Messages are still received and wait.
- `actionsPerHour`: further external actions within the hour are refused, and the digital life is told.
- `runTimeoutMs`: the current call stops. Completed turns and action receipts stay, and only messages still awaiting a decision come back. A review keeps what it has read and saved.
- `modelIdleTimeoutMs` (2 minutes): the wait starts before the first byte, includes provider retries, and restarts with each chunk, so a response that keeps streaming is never cut off by it. Neither `maxRetries` nor `compaction.retries` retries an idle timeout.
- `toolTimeoutMs` (5 minutes for each app tool call, including calls it makes to other apps): the thought continues. An action that was sent but not confirmed stays unknown until a receipt arrives or you verify it, so check before retrying. Background drawing continues.
- `maxTurnsPerRun` (16): each thought or review has its own allowance, which retries and foreground summaries also use. On its last call, if there is room, a thought is reminded to send any reply now; that call's tools still run, and their receipts stay.

A thought starts once a chat has been quiet for `debounceMs`, and waits no longer than `maxDelayMs`. Raising `groupDebounceMs` and `groupMaxDelayMs` (to `8000` and `20000`, say) batches unaddressed group chatter while private chats and mentions stay quick.

### Conversation policies (`policies`)

Optional `policies` limit thinking and outgoing actions per conversation without muting perception ([ADR-0011](adr/0011-perceive-all-snowluma-push-events.md), [ADR-0030](adr/0030-conversation-action-policies-and-ignored-actors.md)):

- `policies.conversations` maps conversation refs, four-part wildcards (`qq:123:group:*`), conversation types (`group`, `private`, `channel`, `thread`), or `*` to `"normal"`, `"addressed-only"`, or `"observe-only"`; the most specific rule wins. Messages in limited chats are still received and stored. Unaddressed messages do not wake a thought, and outgoing social actions in `observe-only` chats are refused with a policy message.
- `policies.ignoredActors` lists person refs, such as a noisy bot `"qq:user:2854196310"`, whose messages are stored without waking a thought.

## Persona and system prompt

`persona.md` describes the digital life's identity, world, personality, and initial preferences. Edit it under **Persona & prompt → Core persona** or in a text editor. The example personas ([English](../persona.example.md) · [Chinese](../persona.example.zh.md)) are complete characters you can edit; their preferences are a starting point that can develop through experience. Apps add their own platform guidance, so it does not belong in the persona.

Under **Persona & prompt → Behavior**, describe how the digital life should take part in conversations. Saving writes `systemPolicyFile`, which replaces the [default behavior preferences](../src/prompts/kernel/policy.default.md), while the [kernel protocol](../src/prompts/kernel/protocol.md) keeps updating with the program. To write the file by hand, use a separate nonempty UTF-8 file outside app data, distinct from the persona, credentials, database, and full template.

A configured `systemPromptFile` (full template) takes precedence, and the page shows it read-only. **Disable full template** returns to your behavior preferences or the defaults and keeps the file. Both files must be readable when both are set. A hand-maintained template needs `{{persona}}` and a line containing only `<!-- current-context -->`. Credential files are refused as persona, preferences, or template, even when renamed or linked.

Restart the daemon to apply changes. A change to the effective instructions starts a fresh working context; long-term memory stays.

### Starter templates and character cards

Buttons on **Persona & prompt → Core persona** load or export a character:

- **Starter templates** previews the bundled characters in English and Chinese.
- **Import card** reads PNG, JSON, CHARX, and `.qiuyue-persona.json` files up to 10 MiB. **Adapt for peer chat** replaces `{{char}}` and `{{user}}` with the character's name and "the other person" and removes `*action*` narration from examples. **Include lorebook summary** adds the enabled world notes as static text. Opening messages, greetings, and the card's own system prompts and scripts are left out, and the dialog says what was removed.
- **Export persona pack** saves the saved persona as JSON or as an adoption card (PNG). Memories and history are not included, and export is refused while the text contains credentials or account IDs.

Templates and imports only fill the editor: choose **Load into editor**, check the text, then **Review and save…**. The display name does not change; set it under Configuration.

## Apps

Five apps are built in (`drawing`, `gallery`, `web-reader`, `web-search`, and `workspace`); the others install from **Apps → App marketplace** or with `apps install`. Configure them on the Apps page or under `apps` in `config.json`. See [Apps](apps.md) for configuration, tool naming, permissions, and App SDK authoring, and [Online life](online-life.md) for Bilibili, Xiaohongshu, RSS, YouTube, Music, and Voice TTS. Chat and bridge packages have their own guides: [Local Chat](../packages/local-chat/README.md), [Discord](../packages/discord/README.md), [Telegram](../packages/telegram/README.md), [QQ Bot](../packages/qq-bot/README.md), and [MCP bridge](../packages/mcp-bridge/README.md).

## Terminal management

Commands are written as `npm start -- <command> --config config.json`, which needs `npm run build`. `node dist/cli.js <command>` does the same, `npm run dev -- <command>` runs the sources without building, and `qiuyue <command>` works once the built CLI is linked (`npm link`). `npm start -- help` lists every command.

| Command | Purpose |
| --- | --- |
| `run` / `webui` / `tui` | Start the daemon, the [management page](#management-page), or the [live view](#live-view) |
| `validate` | Check configuration, apps, models, and credentials offline |
| `status` / `logs` / `health` | See continuing state, live or past logs, or runtime, memory, and app health |
| `pause` / `resume` · `life on` / `life off` | Pause or resume thinking · switch autonomous life |
| `tasks [list]` / `tasks cancel <thought\|review\|compaction>` | See kernel tasks, queues, rest status, and app jobs, or cancel a running task |
| `actions unknown` / `actions show <ID>` | List unconfirmed actions or inspect one receipt. Health reports show only their count, and a missing receipt alone does not mark the instance unhealthy. |
| `actions resolve <ID> --status <success\|failed>` | Record an outcome you have verified, without resending. A reason code and note are optional. Leave unconfirmed actions open. |
| `events quarantined` · `events retry <ID>` / `events dismiss <ID>` | List quarantined events with redacted previews · try one again or drop it |
| `apps list` / `apps status` / `apps jobs` · `apps reload [ID\|all]` | Inspect app instances, pending changes, and background jobs · hot-reload between thoughts |
| `apps install <source...>` / `apps upgrade [ID\|all]` / `apps remove <ID>` | Install from first-party IDs, directories, `.tgz` archives, or Git URLs; upgrade; or remove code while keeping `data/apps/` and history |
| `apps packages` | List installed packages (with integrity checks) and available first-party ones |
| `auth openai login\|status\|logout` | [ChatGPT sign-in](#sign-in-with-chatgpt) |
| `auth <github-copilot\|xai\|kimi-coding> login\|status\|logout` | [Device sign-in](#github-copilot-grok-and-kimi-code) |
| `models [provider]` · `models probe` / `models eval` | List built-in models · [check a model](#custom-endpoints) |
| `memory search <query>` / `memory show <ID>` | Search memories and notes, or inspect one with its sources |
| `memory weaken\|retire\|restore <ID...>` · `memory correct <ID> <content>` | [Manage memories](#how-memories-fade) |
| `person link\|unlink\|list` | [Link accounts of one person](#recognizing-someone-across-accounts) |
| `replay <cases.json>` | [Replay memory](#replaying-memory) |
| `backup` / `backup inspect` / `restore` | [Back up, verify, and restore](#life-snapshot-backup-and-offline-restore) |
| `vault status\|export\|import\|enable\|switch` | [Credential vault](#credential-vault) |
| `service install\|status\|uninstall` | [Unattended Linux startup](#unattended-linux-startup) |

Restart the daemon after changing core configuration or apps that need a restart (`qq-bot`, `telegram`, `discord`).

### Running commands under Docker

Inside the image, run the CLI as `node dist/cli.js` with the configuration at `/data/config.json`:

```sh
# One-command installer
docker exec qiuyue node dist/cli.js health --config /data/config.json
# Docker Compose
docker compose exec qiuyue-daemon node dist/cli.js health --config /data/config.json
```

Add `-it` to `docker exec` for commands that ask for input, such as ChatGPT sign-in. `restore` needs the daemon stopped. With Compose, stop the services and run it in a one-off container, previewing with `--dry-run` before repeating with `--yes`:

```sh
docker compose stop qiuyue-webui qiuyue-daemon
docker compose run --rm --no-deps qiuyue-daemon restore /data/data/backups/<snapshot-dir> --dry-run --config /data/config.json
docker compose run --rm --no-deps qiuyue-daemon restore /data/data/backups/<snapshot-dir> --yes --config /data/config.json
docker compose up -d
```

With the one-command installer, restore under **Manage → Backup & restore** instead.

### Live view

```sh
npm start -- tui --config config.json
```

Exiting the live view does not stop the daemon. Conversations come first: received messages and external actions stay visible after a run ends, while tool activity and model output expand on demand. Model output is labeled "not sent to a conversation", and message actions show sent, awaiting receipt, failed, or unknown. Long messages preview eight lines. Connection and pause status stay at the top, current activity and context usage at the bottom. Events not yet given to the model appear separately. Two minutes without output shows "Waiting longer than usual", which is not a confirmed stall.

Use `Alt↑↓` to select records, `Tab` to expand details, and `/details` for full records and streaming telemetry. `/filter errors` shows failures and unknown outcomes; `/filter all` clears it. Type `/` to browse commands, `↑↓` to select, `Tab` to fill the input, and Enter to run. `Esc` closes suggestions, status, or help without clearing the input. `/status` shows call and action counts.

`logs --follow` streams the same events as JSON lines, including phase changes (`kind: "embodiment"`: `idle`, `thinking`, `acting`, `resting`, `paused`, `reviewing`) for other clients to consume.

## Management page

```sh
npm start -- webui --config config.json
```

The management page runs apart from the daemon and never executes external app code ([ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)). It stays up while the daemon restarts and still opens when the configuration needs repair. The top bar holds the daily pages: **Now**, **Conversations**, **Life chronicle**, **Gallery**, **Memories**, and **Apps**. **Manage** opens **Overview**, **Models & keys**, **Persona & prompt**, **Configuration**, **Usage & cost**, **Health & evaluation**, and **Backup & restore**. Chat messages are social requests; pause and resume thinking under **Manage → Overview** ([ADR-0003](adr/0003-separate-runtime-control-from-social-requests.md)).

- **Access:** it listens on `webui.host`:`webui.port` (default `127.0.0.1:8848`). From another machine, use an SSH tunnel such as `ssh -L 8848:127.0.0.1:8848 <server>`. Sign in with the value, not the name, of the credential named by `webui.tokenEnv` (default `WEBUI_TOKEN`). Without one, each start prints a temporary token in the terminal or service log. Tokens in URL query strings are not accepted. The desktop app signs in on its own.
- **Memories → Habits & practices** lists personal habits and shared practices. Select a conversation to see its own first; **Global** entries below stay collapsed unless a search matches them. **View in life chronicle** shows when an entry formed or changed. Restore retired entries under **All memories → Historical**.
- **Configuration:** search by label or field name. Durations accept milliseconds, seconds, minutes, or hours. Apply raw JSON to the draft before reviewing and saving. If the file changed elsewhere, keep your draft to compare or discard it and load the latest.
- **Usage & cost** shows usage for today (in the configured time zone), 24 hours, 7 days, or 30 days. **Health & evaluation** lists app health, kernel tasks (you can cancel a thought, review, or compaction), unconfirmed actions, and quarantined messages. Its **Evaluation & history** tab runs the main or review cases; **Choose model & settings** tries another model without changing the saved assignment. Evaluations send real model requests for simulated chats. History and replay drafts are in `data/webui/eval-history.json` and `data/webui/replay-drafts.json`.
- **Saving:** each save checks the configuration the way the daemon loads it, refuses a file that changed since the page read it, and keeps earlier versions of configuration, persona, and behavior preferences under `data/webui/history`. Credentials keep no value history, only the names, times, and kinds of the latest 100 changes. **Hot-reload** under **Apps → Apps & accounts** applies settings for supported apps; `qq-bot`, `telegram`, `discord`, and core settings apply when the daemon restarts. Check the effect on the working context before saving.
- **Behavior** previews the assembled prompt with known secrets masked. The first save normally creates `system-policy.md` beside the configuration, leaving an existing file with that name alone.
- **Restarts:** set `webui.service` to the daemon's systemd user unit, such as `qiuyue-digital-life.service`, to start, stop, and restart it from the page. A restart can wait until no thought or memory review is running.
- **Logs:** **Manage → Overview → Logs & trace → View raw log** shows up to 300 log lines and 80 trace entries with sensitive fields masked. The desktop app and `webui --managed` write daemon output to `runtime.log` beside the database. If you start the daemon yourself, redirect it there, for example `npm start -- run --config config.json >> data/runtime.log 2>&1`. Trace entries come from the database and are there even when the log file is empty.
- **Credentials:** the page finds the credential names used by models, embedding, the management page, and every app instance, and shows masked values and their sources. Values supplied by the environment are read-only; new values go only to `credentialsFile`. Connection tests read the latest files. After changing an app's credential, hot-reload the app. Core credentials, and apps that cannot hot-reload, need a daemon restart; the login token needs a management page restart.
- **Providers:** endpoints are kept in `data/webui/providers.json`. Choosing one copies its address, API, and key name into the selected model, `embedding`, or `apps.drawing`. The daemon reads only `config.json`.
- **Appearance** at the top right picks the theme, accent color, and light or dark mode, and is saved in this browser.

### Features that need a local connection

Scanning a QR code to add a bot, **Diagnose**, **Send test message**, DeepSeek sign-in, and DeepSeek balance checks work only over a loopback connection: the page opened at `127.0.0.1`, `localhost`, or `[::1]` on the same machine, or through an SSH tunnel to it. A reverse proxy under another host name is refused.

**Under Docker,** a container sees connections to a published port as coming from its network gateway. The one-command installer and the Compose file publish the page on the host's `127.0.0.1` only and set `QIUYUE_PUBLISHED_ON_LOOPBACK=1`, so these features also accept that one address. Open the page on the host or through an SSH tunnel as above; the login token is still required. A container from an earlier installer or Compose file lacks the setting; replace it as described in [Upgrading](upgrading.md).

**Never set `QIUYUE_PUBLISHED_ON_LOOPBACK` if the port is published on any other address** (`-p 8848:8848`, `0.0.0.0`, a LAN or VPN address), with host, macvlan or ipvlan networking, or if the host routes other machines into the container network. Their connections could then count as local.

This was tried with Docker Engine 29 on Linux, where another container on the same network was refused. Elsewhere:

- **Docker Engine older than 28.0.0** lets machines on the same network segment [reach ports published to `127.0.0.1`](https://docs.docker.com/engine/network/port-publishing/). Update it.
- **Docker Desktop:** Docker does not say which address a container sees for a published port, so these features may still be refused. Its containers can [reach services on the host](https://docs.docker.com/desktop/features/networking/networking-how-tos/) through `host.docker.internal`. We don't know whether that includes this port; if it does, they count as local.
- **Rootless Docker** [does not pass on client addresses by default](https://docs.docker.com/engine/security/rootless/troubleshoot/), so only the `127.0.0.1` publish separates local from remote. Not tried.
- **Podman:** not tried, and the features may still be refused. In its default rootless mode the container [copies the host's routes](https://docs.podman.io/en/latest/markdown/podman-run.1.html), so its gateway is your router. Before Podman 6, bridge networks are [not isolated from each other](https://docs.podman.io/en/latest/markdown/podman-network-create.1.html) by default, and a container on another network can arrive as the gateway and count as local.

Where these are refused, enter the AppID and AppSecret or bot token by hand, check the account under **Apps**, and send a message from the chat itself. For DeepSeek, use an API key.

### Connecting bot accounts

- **QQ Bot:** choose **Scan QR** on its card under **Apps → App marketplace**, or in the add-instance dialog, and scan it with mobile QQ. The bot is saved with default settings (WebSocket) and its AppSecret as `QQ_BOT_SECRET_<AppID>`. The code expires after five minutes. Restart the daemon to connect.
- **Discord and Telegram:** while entering the token, **Diagnose** checks it without saving, including Discord's Message Content permission and Telegram's group privacy mode. Then enter a channel ID or chat_id and choose **Send test message** to send a fixed test line to that chat. Test messages are disabled while paused.

The [package guides](#apps) describe manual setup.

### Private chat

Open the pinned Local Chat thread in **Conversations**. It uses the first enabled Local Chat instance and its default sender, and **Mini Chat** in the tray and linked browsers use the same identity. Up to 200 recent visible messages are shown, with text, images, drawings, and voice playback. You can leave messages while paused; offline, only saved history is available.

- Turn on **Private message alerts** under **Desk companion and alerts** in the main window, or **Message alerts** in supported browsers. Only new replies in the primary private chat alert you, without names or message text. Turn it on again after reopening the page.
- **Gallery → Shared works** shows drawings confirmed as shared in that chat, each with the photos, earlier drawings, and messages it refers to (up to 24 works with 12 entries each). Missing or unverifiable sources are left out.
- **Life chronicle → Past seven days** reviews recent activity, catches up on highlights, or makes a share card.

#### Connect another browser you own

A linked browser can read your primary private chat and shared works and send messages as you. Only connect devices you control.

1. Under **Apps → Apps & accounts**, choose **Link browser** on the primary Local Chat card. Name the device and create a one-time code. It expires after five minutes, and a new code replaces the old one.
2. Open `/chat` in a separate browser profile without operator access and enter the code. The service listens locally by default; for a second machine, use a secure tunnel and the forwarded address. Keep the management page off the public internet.
3. Disconnect in the chat window or revoke access under **Linked browsers**. Up to eight browsers can connect, for up to 24 hours. Restarting the management service or restoring a snapshot clears access, and you reconnect after changing the primary chat or identity. Signing in to the management page separately gives that browser operator access.

#### Set up group participation

Under **Apps → Apps & accounts**, choose **Group participation** on a chat account's row to see its conversations. To see all accounts, or to set a rule before connecting one, choose **Group participation** at the top of **Apps** or under **Configuration → Conversation policies**.

Pick a recent group, channel, or thread, or enter the reference the app gives. The illustrated chat stays local. Review the rule, confirm the save, and follow the activation instructions before joining the group on its platform. Every mode receives and stores messages, and the selected model may process them remotely. **Wake when addressed** still allows speaking up unprompted; **Observe only** blocks outgoing social actions. See [conversation policies](#conversation-policies-policies).

### Model pricing

Open **Usage & cost → Pricing rates** and choose **Fill missing rates** for the selected time window, or **Fetch rate** for one model. The page asks the provider's `/models` listing for OpenRouter `pricing` or LiteLLM `model_info` rates, and otherwise downloads the [OpenRouter catalog](https://openrouter.ai/docs/guides/overview/models) without credentials and matches model IDs locally.

These USD base rates may differ from your bill. Missing cache read or write rates are filled with 0, which you can edit. Existing rates are replaced only after you confirm. Check the amounts per million tokens and choose **Save rates** to update local estimates. Enter other currencies by hand.

### Gallery

**Gallery** in the top bar holds generated images, with search, dates, origins, tags, favorites, archives, downloads, and deletion. An image is saved with its origin as soon as it is generated, whether or not it is shared. Archiving can be undone; deleting permanently removes the original, thumbnail, and search entry, keeping only a deletion marker. Browsing and downloading work with the daemon stopped; editing needs the daemon and the `gallery` app. Only works recorded in the catalog appear; loose image files are not imported.

The digital life uses `search_drawings`, `view_drawing`, and `update_drawing` (with `reference: true` for reusable character sheets or style anchors) and can attach a saved `drawing:<uuid>` to any app tool that takes images. Semantic search uses the embedding endpoint and falls back to keywords. `gallery` is on by default and keeps working when `drawing` is off; `apps.gallery: false` turns off its tools and indexing without deleting works. It shares the drawing directory unless `apps.gallery.settings.dir` says otherwise; apply changes with `apps reload gallery`.

## Diagnostics and troubleshooting

### Troubleshooting

1. Run `validate` to check configuration, apps, models, and credentials without starting anything. The management page still opens a broken configuration so you can repair it.
2. Run `health`, or open **Manage → Health & evaluation**, and [read the verdict](#reading-health-diagnostics).
3. Read the logs: **Manage → Overview → Logs & trace → View raw log**, `logs --follow`, or with Compose `docker compose logs qiuyue-daemon`.
4. For model errors, choose **Send a test request** or **Probe capabilities** under **Models & keys**, or run `models probe`.
5. To report a problem, choose **Manage → Overview → Copy redacted diagnostics** and paste the result into your issue. It holds the app, OS, and Node versions, service state, whether the configuration is valid, the main model's provider and ID, enabled app IDs, and the time, source, and category of recent errors. It contains no message text, settings, or file paths.

### Reading health diagnostics

The `health` command and **Health & evaluation** share an overall `status` and a list of `issues` ordered by severity. Only `bad` sets `ok` to `false`. The running daemon gives the live verdict; offline checks cover only what the database shows.

- **Bad** covers database access failures, two consecutive SQLite failures saving memories, an unavailable main model, a failed essential app, or a stalled queue. A stall needs an eligible event waiting at least five minutes with no dispatch in that time; longer batching limits extend it. Group chat held during rest does not count, but private messages, direct addresses, and watch matches do. Pauses, retries, and daily budget waits suppress stall alerts.
- **Warn** covers automatic retries, an exhausted daily budget, nonessential app failures, quarantined messages, and active memories whose indexing was rejected or repeatedly failed within an hour. Repeated writes over the same scope limit within an hour also warn until a write succeeds or space is freed.
- **OK** can still show pending events, unconfirmed actions, nearly full scopes, experiences never recalled, and past errors. Their counts alone never warn.

### When thinking stops

Check `health` in `status` or `tasks`. New messages keep arriving during a wait. `resumesAt` is a Unix timestamp in milliseconds when an automatic retry is scheduled.

- **Model unavailable** (`model_unavailable`): check the key, permissions, endpoint, and model name, or sign in again for an account sign-in. A corrected main model or effective key in the same profile takes effect automatically after an access failure; an environment variable takes precedence over a saved key. Use `resume` to try again with unchanged settings.
- **Retrying** (`retrying`): thinking waits until the provider's deadline, or about 30 seconds, doubling to at most 15 minutes. `resume` clears a local wait; subscription cooldowns still apply.
- **Daily limit reached** (`budget_exhausted`): lasts until midnight in `timeZone`.

After a refused input, a timeout, or an unexplained failure, each affected message is retried on its own. A second failure quarantines it so other conversations can continue. `health.quarantined` counts these messages even when the state is `ok`, and they survive restarts. Retry puts one back in the queue; dismiss skips it without marking it as perceived. Use **Health & evaluation**, or `events retry <ID>` and `events dismiss <ID>`.

If different messages keep failing on their own, check the model or gateway. `resume` ends the local wait and continues the queue. Restarting, changing a key, or resuming leaves quarantined messages in place. When a fresh working context resolves a rejection, only the previous affected message is retried. See [ADR-0038](adr/0038-recover-attention-and-quarantine-failing-events.md).

## Life Snapshot backup and offline restore

`backup` is safe to run while the daemon is running. It writes a **Life Snapshot v2** directory under `data/backups/` beside the configuration (or `--out <dir>`). It holds `manifest.json`, `life.sqlite`, `config.json`, the persona, behavior preference, and full template files, `drawings/`, each app instance's data in `apps-data/`, and an inventory of installed apps. `--keep <N>` keeps only the newest N. **Manage → Backup & restore** creates and inspects snapshots too.

Snapshots leave out the credential files named by both the running and on-disk configurations; retry if the configuration changes during a backup. Use `apiKeyEnv` for model authentication: validation and backup reject common sensitive headers such as `Authorization`, `X-Api-Key`, and `Cookie`. Keep secrets out of custom headers, other settings, and app data, and treat snapshots as private.

```sh
npm start -- backup --keep 5 --config config.json
npm start -- backup inspect data/backups/<snapshot-dir> --config config.json
# Stop the daemon first, preview the plan, then apply it with --yes:
npm start -- restore data/backups/<snapshot-dir> --dry-run --config config.json
npm start -- restore data/backups/<snapshot-dir> --yes --config config.json
```

`restore` only previews unless you pass `--yes`. It checks the snapshot's integrity before touching disk, refuses to run while a daemon holds the database, makes a `pre-restore-*` safety backup of existing files, replaces the database (removing stale `-wal`/`-shm` files) and checks it again, lists apps the restored configuration uses that are not installed, and never overwrites or deletes `credentialsFile`. It reads snapshot format version 2 with a recorded source platform. A snapshot keeps its database in the format of the release that made it, and `restore` does not convert or check that. A snapshot from 0.4.0 or earlier therefore leaves the daemon unable to start; see [Upgrading](upgrading.md#snapshots-from-040-and-earlier).

While a restore runs, startup and offline writes are refused; retry once it finishes. If a crash leaves `<database>.restore.lock`, check the recorded process and the database, and remove the lock only when nothing is running.

In the management page, stop the daemon, wait for the stop to finish, then preview and confirm under **Manage → Backup & restore**. A separate local process checks and restores each snapshot, and the page reconnects to the restored database afterwards. If asked, quit and reopen the management page or desktop app. If the result is uncertain, check the files and the safety backup before retrying.

**Policy, templates, and moving between systems:**

- A snapshot includes behavior preferences (`system-policy/<filename>`, with a checksum) and the full template named by `systemPromptFile`. A missing file, a checksum mismatch, or conflicting destinations stop the restore before anything is replaced. If a snapshot lacks the template, recover the file on the source and back up again.
- Before restoring, replace a missing or empty policy or template at the destination. If one path is the policy in one configuration and the template in the other, use separate paths and preview again so the safety backup stays restorable.
- To move between operating systems, use forward-slash paths relative to the configuration directory. Unambiguous Windows relative paths are converted; absolute, escaping, or ambiguous paths are rejected.
- Preview and confirmation both check the destination control endpoint. If it is busy, find which configuration owns it.

## Kernel settings, credentials, and interface language

`credentials.example.json` starts with an empty `credentials` object. Add only what you use: your model credential (`model.apiKeyEnv`, such as `MODEL_API_KEY`), chat platform tokens (`DISCORD_BOT_TOKEN`, `TELEGRAM_BOT_TOKEN`, `QQ_BOT_SECRET`), a search key if you enable `apps["web-search"]`, and optionally `WEBUI_TOKEN` for a standalone management page (the desktop app creates its own). Keep `version` and `changes` as in the example.

Settings such as `apiKeyEnv`, `tokenEnv`, and app fields marked `credential: true` hold credential names, never secret values. An environment variable takes precedence over the file; an empty variable or a `null` entry disables the credential, and unused entries can be removed on the Credentials page. `.env` files are not read. `credentialsFile` defaults to `credentials.json` beside the configuration; set an absolute path to keep it elsewhere, and keep the old file private if you move it. Without a vault it is plaintext, with `0600` permissions on POSIX; edit an encrypted one in the management page.

`identity.name` is the name shown in the terminal and web interfaces, and `uiLanguage: "zh"` selects Chinese. The time zone is read from the computer at startup (UTC if unknown); fix it with `timeZone`, or under **Configuration → Identity & language** (choose **System** to remove it). It sets chat timestamps, daily call limits, and calendar cues. Restart the daemon and viewers after changing these.

### Credential vault

Save API keys and cookies in **Models & keys → Credentials**. The page shows the storage mode. A new desktop profile uses the system account. The portable edition asks for a password of at least 12 characters. When upgrading, confirm migration before existing credentials are encrypted. Command-line and server installations outside Docker keep the plaintext format until you enable a vault or configure a key file for a fresh installation.

The vault is not enabled while the configured database is one this release cannot open, because older releases cannot read encrypted credentials ([upgrading from an earlier release](upgrading.md#upgrading-from-040-or-earlier-to-050)).

**Before migration**, stop the daemon and other credential writers. Keep each profile's credentials in its own directory. You can export existing plaintext credentials directly to a protected archive before migrating. Run the following from a built checkout, replacing the configuration path as needed.

```sh
node dist/cli.js vault status --config config.json
node dist/cli.js vault export --config config.json --out transfer.qvault
node dist/cli.js vault enable --config config.json --provider system
```

Choose one provider on creation.

- `system` uses the current Windows user's DPAPI, macOS Keychain, or Linux Secret Service. Use the same OS account and an unlocked login keyring. If the keyring is unavailable, choose another provider before migrating.
- `password` prompts on startup. For unattended CLI input, `--password-stdin` reads a line from a pipe for each required password. Export and import read the vault password first when needed, then the archive password. Keep passwords out of arguments, environment variables, and shell history.
- `file` uses the absolute path in `QIUYUE_VAULT_KEY_FILE`. Supply the same key to the daemon, management page, and CLI. Keep the private file outside the profile and credentials directories. Generate it **once** and protect a separate recovery copy. The file holds 32 random bytes as 64 hex digits; for example, in a separate private directory run `(umask 077 && set -C && openssl rand -hex 32 > qiuyue-vault.key)` and set `QIUYUE_VAULT_KEY_FILE` to its absolute path. An empty installation can initialize automatically. Existing secrets require `vault enable --provider file`.

**Recovery and transfer.** Keep `credentials.vault.json`, the configured primary file (normally `credentials.json`, including DeepSeek), and `credentials.oauth.json` when present together. On Linux and macOS restore owner-only permissions (`chmod 600`) after copying. Never edit encrypted JSON by hand. If interrupted during publication, repeat `vault enable` with the original provider. If a file changed in the meantime, recover the matching originals first. Use `vault status` to check for a pending operation; its `unlocked` field describes only the current CLI process.

Life Snapshots omit the vault and `.qvault` exports. To change computers, export to a new archive, enable an empty vault at the destination, and run `node dist/cli.js vault import transfer.qvault --config config.json` there. The archive includes stored sign-ins and excludes environment-only credentials. Stop using the old installation before using transferred sign-ins because refresh tokens can rotate; a fresh sign-in may be required. Losing the original key or password requires a separate archive or new credentials. Migration does not erase plaintext copies in older backups.

### Unattended Linux startup

Use a built checkout with a configured model, a reachable systemd user manager (247 or later), and files available before login. If your home directory requires a login to unlock, use desktop login startup instead. Turn off the desktop login item and quit the desktop client before handing the same profile to systemd. Stop any previous daemon and management page. Retire old manual units for this profile and clear their `webui.service` setting. The installer leaves custom units untouched.

```sh
node dist/cli.js service install --autostart --config config.json
node dist/cli.js service status --config config.json
```

With the built CLI linked, the first command is also `qiuyue service install --autostart`. Use `--dry-run` to preview the unit names and proposed key handling without changing files, enabling units, or opening the login keyring.

Installation may migrate existing credentials. For a password vault enter the current password, or use `--password-stdin` with a pipe. For a system vault, install from a session that can unlock the original keyring. Before enabling unattended startup, save model credentials in the profile; the installer does not copy shell secrets. It generates a private key under `$XDG_CONFIG_HOME/qiuyue-os/vault-keys/<vault-id>/qiuyue-vault.key` (normally under `~/.config`), or reuses your configured permanent key file. Keep the key separate from the profile and back up credentials independently.

`--autostart` enables both units and, if needed, user lingering for this Linux account, which keeps the user manager available after logout and starts it at boot. Without the flag, installation preserves existing enablement. To run immediately, use the `start` command the installer prints. Use `journalctl --user -u <webui-unit>` for the startup login instructions. `service status` shows whether both units are enabled, the account has lingering enabled, and the installed key can unlock the vault. After changing Node or moving the runtime, stop both units and repeat installation. If lingering could not be enabled, check loginctl permissions and repeat the command. To remove the units, stop both with `systemctl --user stop <daemon-unit> <webui-unit>` and run `node dist/cli.js service uninstall --config config.json`. Your profile, key file, and account-wide lingering setting are retained.

For custom units, set `LoadCredential=qiuyue-vault.key:/absolute/path/to/key` on both services. Qiuyue reads the named file under `$CREDENTIALS_DIRECTORY`; an explicit `QIUYUE_VAULT_KEY_FILE` takes priority. The installed pair clears that override and uses its own unit binding, independent of the portable configuration.

### Change the vault unlock method

With all writers stopped, run `node dist/cli.js vault switch --provider file --config config.json`, or choose `system` or `password`. Uninstall the generated service pair first when switching back to interactive unlock. The source must still be unlockable. File mode can create its own persistent key when switching without an explicit key file. Keep the old key for any earlier copies. If interrupted after publication begins, run `vault enable` for the new provider to finish. A missing key always requires recovery.

### Docker key storage

New installs keep the data and the unlock key in separate volumes. The one-command installer uses `qiuyue-data` and `qiuyue-vault`. Compose uses `./docker-data` and a project-scoped `qiuyue-vault` volume. Keep both and preserve the Compose project name, and avoid `docker compose down -v`. Only the offline initializer has a writable key mount. Use a compatible image containing `dist/docker-init.js`, or build from the same checkout. For an externally managed key, use [the optional Compose overlay](../docker-compose.vault.yml) in every command with `-f docker-compose.yml -f docker-compose.vault.yml` and set `QIUYUE_VAULT_SECRET_PATH` to the absolute path of a host file readable by UID 1000.

A Docker profile that still has plaintext credentials does not start until you encrypt it once; see [Upgrading](upgrading.md#after-you-upgrade). A missing key volume for an encrypted profile must be restored, since running setup again cannot recover the key.

### Database and socket paths

The absolute `socket` path can be at most 107 UTF-8 bytes on Linux or 103 on macOS. If the configuration directory is deep, set a shorter path in a private directory. Windows named pipes are unaffected.

To change `database` or `socket` from the management page, stop the daemon, wait for the stop to finish, save the new paths, then start it. The page reconnects to the new database and live stream and checks the paths again before starting. If an address or database is reported busy, check which process owns it before retrying, and reopen the page if it cannot switch safely. The page and CLI verify that a running daemon uses the same configuration and database. If they cannot verify it, stop it through the service manager that started it and start the matching version.
