# Configuration reference

[Back to README](../README.md) · [Operations manual](usage.md) · [简体中文](configuration.zh.md)

This page lists the keys of `config.json`. [`config.example.json`](../config.example.json) is a starting point. Most keys can also be edited in the WebUI.

- [Editing the file](#editing-the-file)
- [General](#general)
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

## Editing the file

- Relative paths start from the folder that holds `config.json`.
- Keys ending in `Env` hold the **name** of a credential, never its value. A name uses environment variable syntax. See [credentials](usage.md#kernel-settings-credentials-and-interface-language).
- Check your edits with `npm start -- validate --config config.json`.
- A misspelled key is often ignored without an error. Unknown keys are rejected in `identity`, `review.limits`, `policies`, `memory.fading` and in each `apps` entry. App `settings` follow the App's own schema.

The daemon reads the file when it starts, so restart it after a change. The exceptions:

- Changes under `apps` take effect with `apps reload` for Apps that support hot reload. `telegram`, `discord` and `qq-bot` need a daemon restart.
- The management page reads `webui.host`, `webui.port` and `webui.tokenEnv` when it starts. Restart the page.
- While the daemon waits because the model is unavailable, it [picks up a corrected main model](usage.md#when-thinking-stops) by itself.

## General

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `identity.name` | none (shown as "Digital Life") | 1–80 characters | Name shown in the TUI and WebUI. |
| `uiLanguage` | `"en"` | `en`, `zh` | Language of the interface. |
| `timeZone` | the host's zone, or `UTC` if it cannot be detected | IANA name such as `Asia/Shanghai` | Chat timestamps, daily call budget and calendar cues. |
| `credentialsFile` | `"credentials.json"` | file path, not `config.json` | Where saved credentials live. |
| `database` | `"data/life.sqlite"` | file path | The life database. |
| `socket` | `"data/control.sock"` | path of at most 107 bytes (Linux) or 103 (macOS) once resolved; no limit on Windows | Control channel between the daemon and its clients. |
| `personaFile` | required | path of a non-empty file | The [persona](usage.md#persona-and-system-prompt). |
| `systemPromptFile` | unset | file path | Your own [full prompt template](usage.md#persona-and-system-prompt). It needs `{{persona}}` and a `<!-- current-context -->` line. |
| `systemPolicyFile` | unset | path of a non-empty file, separate from the other files above | Your [behavior preferences](usage.md#persona-and-system-prompt). |

## `webui`

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `webui.host` | `"127.0.0.1"` | listening address | Where the management page listens. `webui --host` overrides it. |
| `webui.port` | `8848` | 1–65535 | Port of the page. `webui --port` overrides it. |
| `webui.tokenEnv` | `"WEBUI_TOKEN"` | credential name | Login token. If the credential is empty, each start prints a temporary token. |
| `webui.service` | `null` | systemd user unit name or `null` | Lets the page start, stop and restart the daemon. The `QIUYUE_SERVICE_UNIT` environment variable overrides it. |

The desktop app chooses its own address, port and login token. See [management page](usage.md#management-page).

## `apps`

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `appsDirectory` | `"apps"` | directory path | Where installed App packages live. |
| `appsDataDirectory` | `"data/apps"` | directory path | Private data, one folder per instance. |
| `appReloadTimeoutMs` | `120000` | 100–900000 | Longest wait for a hot reload before the running version is kept. |
| `apps` | `{}` | object | One entry per App instance, keyed by instance ID. |

A single-instance App uses its App ID as the key and accepts `true` or `false` in place of an object. The key of a multi-instance App matches `^[a-z][a-z0-9_]{0,23}$`, contains no `__` and is not `all`. See [instance keys](apps.md#instance-keys-and-strict-tool-naming).

### `apps.<instanceId>`

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `app` | the instance ID | App ID | Which App this is. Required for multi-instance Apps. |
| `enabled` | `true` | boolean | Whether the instance runs. A built-in App with no entry follows its own default. |
| `essential` | set by the App | boolean | Whether a failure of this instance stops the daemon from starting. |
| `accountId` | none | account ID in the platform's format | Required for an enabled chat platform instance; optional for Bilibili and Xiaohongshu. |
| `tokenEnv` | set by the App | credential name | [Credential of this instance](apps.md#per-instance-credentials-tokenenv). |
| `tools.allow` | `"*"` | `"*"` or a list of operation names | [Operations the instance may use](apps.md#operation-permissions-toolsallow-and-toolsdeny). |
| `tools.deny` | `[]` | list of operation names | Operations to block. |
| `settings` | the App's defaults | object | Checked against the App's schema. See [Apps](apps.md), [Online life](online-life.md) and the READMEs under `packages/` for each package's settings. |

### Built-in App settings

The five built-in Apps are `drawing`, `gallery`, `web-reader`, `web-search` and `workspace`. `gallery`, `web-reader` and `workspace` are on by default. [Built-in Apps](apps.md#built-in-pre-installed-apps) describes what they do.

| Key | Default | Meaning |
| --- | --- | --- |
| `apps.drawing.enabled` | off without an entry | Turns [image generation](usage.md#image-generation-appsdrawing) on. |
| `apps.drawing.tokenEnv` | `MODEL_API_KEY` | Credential of the image endpoint. |
| `apps.drawing.settings.baseUrl` | `https://api.openai.com/v1` | OpenAI-compatible image endpoint. |
| `apps.drawing.settings.model` | placeholder | Image model. Set it before enabling drawing. |
| `apps.drawing.settings.timeoutMs` | `300000` | Timeout of one image request. |
| `apps.drawing.settings.dir` | `data/drawings` | Where images are stored. |
| `apps.drawing.settings.apiKeyEnv` | unset | Used when `tokenEnv` is unset. |
| `apps.gallery` | on | Boolean or object. |
| `apps.gallery.settings.dir` | `apps.drawing.settings.dir`, else `data/drawings` | Gallery folder. |
| `apps.web-reader.enabled` | on | Turns `read_webpage` on or off. |
| `apps.web-reader.settings.timeoutMs` | `15000` | Timeout of one page request. |
| `apps.web-reader.settings.maxBytes` | `2000000` | Largest response read. |
| `apps.web-search.enabled` | off without an entry | Turns `search_web` on. |
| `apps.web-search.tokenEnv` | `<PROVIDER>_API_KEY`, such as `DEEPSEEK_API_KEY` | Search key. |
| `apps.web-search.settings.provider` | `"deepseek"` | `deepseek`, `searxng`, `tavily`, `bocha` or `brave`. |
| `apps.web-search.settings.searchUrl` | `https://api.deepseek.com/v1/tools/search` | DeepSeek search endpoint. |
| `apps.web-search.settings.baseUrl` | `http://127.0.0.1:8080` | SearXNG address. |
| `apps.web-search.settings.maxResults` | `8` | Results per search, 1–20. |
| `apps.web-search.settings.language` | `""` | Default language for SearXNG and Brave, such as `en-US`. |
| `apps.web-search.settings.timeoutMs` | `15000` | 1–120000. |
| `apps.web-search.settings.maxBytes` | `2000000` | Largest response read. |
| `apps.web-search.settings.requestGapMs` | `1000` | Shortest interval between requests, 0–60000. |
| `apps.web-search.settings.requestsPerDay` | `200` | Daily cap in UTC days, 1–5000. |
| `apps.web-search.settings.cooldownMs` | `900000` | Pause after HTTP 403, 412 or 429, 1000–86400000. |
| `apps.web-search.settings.searchKeyEnv` | unset | Used when `tokenEnv` is unset. |
| `apps.workspace` | on | Boolean or object. |
| `apps.workspace.settings.maxFileBytes` | `131072` | Largest workspace file. |
| `apps.workspace.settings.maxFiles` | `500` | Most files. |
| `apps.workspace.settings.maxTotalBytes` | `20971520` | Largest total size. |

## `policies`

See [conversation policies](usage.md#conversation-policies-policies) for how rules match.

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `policies.conversations` | `{}` | pattern → `normal`, `addressed-only` or `observe-only`, as a string or `{ "mode": … }` | How the digital life takes part in each conversation. |
| `policies.ignoredActors` | `[]` | person references such as `telegram:user:123` | Their messages are saved and wake no thought. |

## `model`

The main model. `review.model` and `compaction.model` take the same keys, and each is a complete configuration that inherits nothing from `model`. [Models](usage.md#models) covers providers, sign-in and [custom endpoints](usage.md#custom-endpoints).

The main and review models must accept images. On a built-in catalog model (no `api`), `baseUrl`, `input`, `compat`, `headers`, `thinkingLevelMap` and `samplingParams` override or extend the catalog's values, while `contextWindow`, `maxTokens` and `reasoning` are refused.

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `model.provider` | `"openai"` | non-empty string | Provider name in the model catalog, or your own name for a custom endpoint. |
| `model.id` | required | model ID | The model to call. |
| `model.apiKeyEnv` | `"MODEL_API_KEY"` | credential name | API key, or a reserved sign-in name: `OPENAI_CHATGPT_OAUTH` for [ChatGPT](usage.md#sign-in-with-chatgpt), `DEEPSEEK_PLATFORM_OAUTH` for [DeepSeek](usage.md#sign-in-with-deepseek), or `GITHUB_COPILOT_OAUTH`, `XAI_OAUTH`, `KIMI_CODE_OAUTH` for [device sign-in](usage.md#github-copilot-grok-and-kimi-code) with the matching built-in provider only. `QIUYUE_LOCAL_NO_AUTH` means no key, for custom `openai-completions` endpoints only. |
| `model.api` | unset (use the built-in catalog) | `openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`, `google-interactions` | Wire protocol of a custom model. Setting it requires `baseUrl`, `input`, `contextWindow` and `maxTokens`. |
| `model.baseUrl` | from the catalog | HTTP/HTTPS URL without credentials, query or fragment | API address. |
| `model.baseModel` | unset | catalog `id` or `provider/id` | With `api`, the catalog model whose metadata is inherited. |
| `model.input` | from the catalog | list containing `text`, plus `image`, `audio`, `video`, `pdf` | What the model accepts. `audio`, `video` and `pdf` work only on [native Gemini routes](usage.md#audio-video-and-documents). |
| `model.contextWindow` | from the catalog | positive integer, `api` only | Context window in tokens. |
| `model.maxTokens` | from the catalog | positive integer up to `contextWindow`, `api` only | Largest output. |
| `model.reasoning` | `false` for custom models | boolean, `api` only | Whether the model can think. |
| `model.thinkingLevel` | `"off"` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | Thinking before each turn. Any level but `off` needs a reasoning model. |
| `model.thinkingLevelMap` | from the catalog | level → provider value, or `null` for unsupported | Overrides how levels are sent. |
| `model.thinkingBudgets` | unset | `minimal`, `low`, `medium`, `high` → positive integer | Token budgets for budget-based providers. |
| `model.compat` | from the catalog | object with options of the selected API | Protocol compatibility switches. |
| `model.headers` | unset | header name → string, no authentication headers | Extra request headers. |
| `model.samplingParams` | unset | object such as `{ "temperature": 0.7 }`, not with a ChatGPT sign-in | Sampling parameters. |
| `model.cacheRetention` | `"short"` | `none`, `short`, `long` | Prompt cache retention. |
| `model.maxRetries` | `2` | 0–10 | Retries of temporary provider errors. |
| `model.maxRetryDelayMs` | `60000` | 0–600000 | Longest retry delay honoured. |
| `model.deferredTools` | `"auto"` | `auto`, `always`, `in-place-only`, `never` | [Loading rarely used tools on demand](usage.md#tools-loaded-on-demand). |
| `model.mergeConsecutiveUsers` | detected from the model | boolean | Merges consecutive user messages for endpoints that require alternating roles. |

## `review`

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `review` | unset | object | Settings of [memory review](usage.md#inheritance-and-compaction). |
| `review.model` | the main model | [model block](#model) | A separate review model. |
| `review.limits.contextTokens` | `limits.contextTokens` | positive integer | Context window for reviews. |
| `review.limits.outputReserveTokens` | `limits.outputReserveTokens` | positive integer | Output reserve for reviews. |

## `compaction`

See [inheritance and compaction](usage.md#inheritance-and-compaction).

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `compaction.model` | the model being compacted | [model block](#model) | A separate summary model. |
| `compaction.contextTokens` | the owner's context window | positive integer | Context window of the summary call. |
| `compaction.keepRecentTokens` | `12000` | positive integer | Recent context kept as it is. |
| `compaction.summaryMaxTokens` | `8192` | positive integer | Maximum length of the saved text summary, including references. When omitted, capped at the smaller output reserve of the primary and review models. Without a separate review or compaction budget it cannot exceed `limits.outputReserveTokens`. |
| `compaction.retries` | `1` | 0–3 | Extra attempts for unusable summaries or a smaller input after overflow. Network and provider errors do not trigger another summary request. |
| `compaction.idleRatio` | `0.85` | above 0, up to 1 | Share of the input budget above which idle time is used to compact. |
| `compaction.idleAfterMs` | `30000` | positive integer | Quiet time before background work starts. |

## `life`

See [autonomous life](usage.md#autonomous-life-life).

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `life.enabled` | `true` | boolean | Initial switch of a new database. Afterwards use `life on` and `life off`. |
| `life.allowFiction` | `true` | boolean | Allows fictional daily life. |
| `life.calendarMarkers` | `"default"` | `default`, `cn`, `international`, `none` | Holiday cues at the first life wake of the day. |
| `life.minWakeMs` | `60000` | positive integer | Shortest delay for a scheduled activity. |
| `life.freeTime.enabled` | `true` | boolean | Offers free time when chats go quiet. |
| `life.freeTime.quietMinMs` | `600000` | positive integer, at most `quietMaxMs` | Shortest quiet stretch that can offer free time. |
| `life.freeTime.quietMaxMs` | `1200000` | positive integer | Longest quiet stretch drawn. |
| `life.freeTime.gapMs` | `3600000` | positive integer | Smallest gap to another life wake. |
| `life.freeTime.perDay` | `8` | positive integer | Most free-time wakes in 24 hours. |

## `limits`

[Limits](usage.md#limits-limits) explains what happens when one is reached.

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `limits.batchSize` | `20` | positive integer | Events per observation. |
| `limits.debounceMs` | `1200` | 0 or more | Quiet time before a thought starts. |
| `limits.maxDelayMs` | `4000` | positive integer | Longest wait before a thought starts. |
| `limits.groupDebounceMs` | `debounceMs` | 0 or more | Quiet time for group chat not addressed to the digital life. |
| `limits.groupMaxDelayMs` | `maxDelayMs` | positive integer | Longest wait for that group chat. |
| `limits.ambientDelayMs` | `120000` | positive integer | How long minor events such as typing notices wait before being observed alone. |
| `limits.maxPreemptions` | `2` | 0 or more | Times in a row a newer addressed message can interrupt. `0` turns it off. |
| `limits.tickMs` | `500` | positive integer | Scheduler interval. |
| `limits.modelCallsPerDay` | `null` | positive integer or `null` | Daily model calls, including review and compaction. |
| `limits.actionsPerHour` | `null` | positive integer or `null` | External actions per hour. |
| `limits.runTimeoutMs` | `null` | positive integer or `null` | Time limit of a whole thought or review. |
| `limits.modelIdleTimeoutMs` | `120000` | positive integer or `null` | Longest a model call may receive no data. |
| `limits.toolTimeoutMs` | `300000` | positive integer or `null` | Time limit of one App tool call. |
| `limits.maxTurnsPerRun` | `16` | positive integer or `null` | Model turns per thought or review. |
| `limits.maxImages` | `4` | positive integer | Images per observation. |
| `limits.maxMedia` | `4` | 0 or more | Voice messages delivered with an observation to a model that takes audio. `0` leaves them to be played on request. |
| `limits.maxMediaBytes` | `12000000` | positive integer | Largest audio, video or document taken in at once. |
| `limits.maxMediaSeconds` | `300` | positive integer | Longest audio or video taken in at once. |
| `limits.maxVideoStills` | `16` | 0 or more | Stills per video segment for a model without video input. |
| `limits.contextTokens` | `262144` | positive integer | Context window used, capped by the model's own. |
| `limits.outputReserveTokens` | `32768` | positive integer | Tokens kept for the reply. |
| `limits.contextSafetyTokens` | `2048` | positive integer | Safety margin. It and the output reserve must add up to less than `contextTokens`. |

## `memory`

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `memory.retentionDays` | `90` | positive integer | Days raw records are kept. Older traces, call records, working context, finished plans and unreferenced events are deleted. Long-term memories stay, with the events they cite. |
| `memory.recallLimit` | `8` | positive integer | Results of one `recall` search. |
| `memory.recentEvents` | `30` | positive integer | Recent events included in a snapshot. |
| `memory.reflectionEveryEvents` | `100` | positive integer | Processed events that trigger a memory review. |
| `memory.reflectionMaxHours` | `24` | 0 or more | Longest unread chat waits for review. `0` turns the time trigger off. |
| `memory.experienceChars` | `600` | positive integer | Longest single experience. |
| `memory.revisitBatch` | `4` | 0 or more | Old experiences [revisited](usage.md#reading-memories-and-revisiting-older-entries) at once. `0` turns revisits off. |

### `memory.fading`

[Tuning the curve](usage.md#tuning-the-curve-memoryfading) shows how to change these and what happens to existing memories. Every value is a finite number; half-lives are in days and may be fractions.

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `memory.fading.lowHalfLifeDays` | `2` | above 0 | Half-life for importance 1–3. |
| `memory.fading.normalHalfLifeDays` | `14` | at least the low value | Half-life for importance 4–6. |
| `memory.fading.highHalfLifeDays` | `90` | at least the normal value | Half-life for importance 7–8. |
| `memory.fading.veryHighHalfLifeDays` | `365` | at least the high value | Half-life for importance 9–10. |
| `memory.fading.understandingMultiplier` | `2` | 1 or more | Factor for understandings and impressions. Habits and standing boundaries do not fade. |
| `memory.fading.maxHalfLifeDays` | `3650` | at least very high × multiplier | Upper bound of a half-life. |
| `memory.fading.useWeight` | `0.2` | 0–1 | Largest fraction by which deliberate use lengthens a half-life. `0` turns this off. |
| `memory.fading.confirmationWeight` | `0.5` | 0–1 | The same for independent confirmation by new evidence. |
| `memory.fading.reinforcementGapHours` | `1` | 0 or more | Shortest gap between two reinforcements, in hours. Even at `0`, one thought reinforces a memory at most once. |
| `memory.fading.fullThreshold` | `0.65` | above `summaryThreshold`, up to 1 | Clarity at which the full text is recalled. |
| `memory.fading.summaryThreshold` | `0.3` | above `cueThreshold` | Clarity at which the summary is recalled. |
| `memory.fading.cueThreshold` | `0.08` | above 0 | Clarity below which nothing comes to mind. |
| `memory.fading.weakenFactor` | `0.2` | above 0, below 1 | Share of strength kept after each manual weakening. |
| `memory.fading.recallWeightFloor` | `0.2` | 0–1 | Lowest ranking weight in spontaneous recall. Raising it penalizes faint matches less. |
| `memory.fading.deliberateWeight` | `0.05` | 0–1 | Clarity's share in deliberate search. Raising it favors familiar entries. |

## `development`

Budgets for habits, practices, impressions and chat record reads.

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `development.entryChars` | `200` | positive integer | Longest single entry. |
| `development.scopeChars` | `2000` | positive integer | Total per kind and scope. |
| `development.personChars` | `600` | positive integer | Impressions of one person supplied in full. |
| `development.people` | `8` | positive integer | People whose impressions a thought is given. |
| `development.recordLines` | `200` | positive integer | Default lines of one chat record read. |

## `embedding`

Recall by meaning. See [semantic memory](usage.md#semantic-memory-embedding) for setup and calibration. Model account sign-ins cannot be used here.

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `embedding.enabled` | `false` | boolean | Turns semantic recall on. |
| `embedding.baseUrl` | `""` | HTTP/HTTPS URL, required when enabled | OpenAI-compatible endpoint with `/embeddings`. |
| `embedding.model` | `""` | required when enabled | Embedding model. |
| `embedding.apiKeyEnv` | `"MODEL_API_KEY"` when enabled | credential name | API key. |
| `embedding.dimensions` | the model's own | positive integer | Requested vector size. Changing it rebuilds the index. |
| `embedding.indexBatchSize` | `10` | 1–64 | Most texts per batch when indexing new messages and active memories. |
| `embedding.threshold` | `0.65` | between 0 and 1 | Similarity needed for spontaneous recall. |
| `embedding.searchThreshold` | `0.55` | between 0 and 1 | Similarity needed in a deliberate search. |
| `embedding.limit` | `3` | 1–20 | Memories recalled spontaneously at once. |
| `embedding.timeoutMs` | `15000` | positive integer | Request timeout. |
| `embedding.selfNames` | `[]` | list of names | What people call the digital life. |

### `embedding.rerank`

A second pass over spontaneous recall with a chat model.

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `embedding.rerank.enabled` | `false` | boolean | Turns it on. |
| `embedding.rerank.baseUrl` | `embedding.baseUrl` | HTTP/HTTPS URL | Chat endpoint. |
| `embedding.rerank.model` | `""` | required when enabled | Chat model. |
| `embedding.rerank.apiKeyEnv` | that of `embedding` | credential name | API key. |
| `embedding.rerank.timeoutMs` | `2000` | positive integer | Timeout of selection. On expiry vector recall is used. |
| `embedding.rerank.candidates` | `18` | 4–40 | Memories offered to the model. |
| `embedding.rerank.temperature` | `0` | 0–2 | Sampling temperature. |
| `embedding.rerank.maxTokens` | `200` | positive integer | Output limit of selection. |
| `embedding.rerank.descriptionMaxTokens` | `1800` | positive integer | Output limit of a description batch. |
| `embedding.rerank.descriptionTimeoutMs` | the larger of 5 × `timeoutMs` and 15000 | positive integer | Timeout of a description batch. |
| `embedding.rerank.disableThinking` | `true` | boolean | Asks the model not to think. |
| `embedding.rerank.thinkingFormat` | chosen by endpoint | `enable_thinking`, `thinking` | Field used to disable thinking. |
| `embedding.rerank.allowed_openai_params` | unset | list of parameter names | Sent along for gateways that require it. |
| `embedding.rerank.generateDescriptions` | `true` | boolean | Writes missing memory descriptions in the background. |

### `embedding.searchRerank`

Reorders the results of deliberate searches. Nothing is inherited from `embedding`.

| Key | Default | Values | Meaning |
| --- | --- | --- | --- |
| `embedding.searchRerank.enabled` | `false` | boolean | Turns it on. |
| `embedding.searchRerank.api` | `"flat"` | `flat`, `nested` | Request format. |
| `embedding.searchRerank.url` | `""` | full HTTP/HTTPS URL, required when enabled | Rerank endpoint. |
| `embedding.searchRerank.model` | `""` | required when enabled | Rerank model. |
| `embedding.searchRerank.apiKeyEnv` | `""` | credential name, required when enabled | API key. |
| `embedding.searchRerank.timeoutMs` | `2000` | positive integer | On expiry the local order is kept. |
