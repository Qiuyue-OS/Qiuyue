# Qiuyue OS System Operations Manual

[Back to README](../README.md) · [简体中文](usage.zh.md)

After the first-start steps in the [README](../README.md), use this operations manual for configuring and administering **Qiuyue OS**: kernel settings and credentials, multi-model routing, memory and recall, cognitive scheduling and conversation policies, terminal and WebUI management, gallery administration, and app packages ([ADR-0034](adr/0034-digital-life-operating-system-architecture.md)).

- [Kernel settings, credentials, and interface language](#kernel-settings-credentials-and-interface-language)
- [Models](#models)
- [Memory, scheduling, and policies](#memory-scheduling-and-policies)
- [Persona and system prompt](#persona-and-system-prompt)
- [Terminal management](#terminal-management)
- [Management page](#management-page)
- [Gallery](#gallery)
- [Apps and migration](#apps-and-migration)

## Kernel settings, credentials, and interface language

`credentials.example.json` starts with an empty `"credentials": {}` object. Add only the credentials used by features you enable—for example your model credential (`model.apiKeyEnv`, such as `OPENAI_API_KEY`, `MODEL_API_KEY`, or a custom provider key), platform tokens for enabled chat apps (`DISCORD_BOT_TOKEN`, `TELEGRAM_BOT_TOKEN`, `QQ_BOT_SECRET`), a search provider key if you enable `apps["web-search"]`, and an optional `WEBUI_TOKEN` when running standalone WebUI (the desktop app manages its own per-launch session token automatically). Keep `version` and `changes` as in the example. `credentialsFile` defaults to `credentials.json` beside the configuration; set an absolute path to keep it outside the checkout. In legacy mode this is a plaintext file with `0600` permissions on POSIX. Use WebUI to edit an encrypted vault. Credentials come from external environment variables first, then this file. An empty external variable or a `null` file entry explicitly disables that credential; disabled or unused file entries can also be removed from the Credentials page. `apiKeyEnv` (on models and `embedding`), per-instance `tokenEnv` on `apps.<instanceId>`, and optional app-schema `credential: true` fields (such as `searchKeyEnv`) are credential names, never secret values. `.env` files are not read. In `config.json`, optionally set `identity.name` to display your resident digital life's name in the TUI and WebUI chrome separately from the Qiuyue OS platform label. Set `uiLanguage` to `zh` for Chinese.

By default, Qiuyue OS reads the host computer’s time zone at startup and falls back to UTC if it cannot detect one. Under **Configuration → Identity & language**, search for an IANA time zone to set `timeZone` or select **System** to remove the override. This setting controls chat timestamps, daily call budgets and calendar cues. Restart the daemon and viewers after changing these settings.

### Credential vault

Save API keys and cookies in **Models & keys → Credentials**. The page shows the storage mode. A new desktop profile uses the system account. The portable edition asks for a password of at least 12 characters. When upgrading, confirm migration before existing credentials are encrypted. Command-line and server installations keep the plaintext format until you enable a vault or configure a key file for a fresh installation.

**Before migration**, stop the daemon and other credential writers. Keep each profile's credentials in its own directory. You can export existing plaintext credentials directly to a protected archive before migrating. Run the following from a built checkout, replacing the configuration path as needed.

```sh
node dist/cli.js vault status --config config.json
node dist/cli.js vault export --config config.json --out transfer.qvault
node dist/cli.js vault enable --config config.json --provider system
```

Choose one provider on creation.

- `system` uses the current Windows user's DPAPI, macOS Keychain or Linux Secret Service. Use the same OS account and an unlocked login keyring. If the keyring is unavailable, choose another provider before migrating.
- `password` prompts on startup. For unattended CLI input, `--password-stdin` reads a line from a pipe for each required password. Export and import read the vault password first when needed, then the archive password. Keep passwords out of arguments, environment variables and shell history.
- `file` uses the absolute path in `QIUYUE_VAULT_KEY_FILE`. Supply the same key to the daemon, WebUI and CLI. Keep the private file outside the profile and credentials directories. Generate it **once** and protect a separate recovery copy. The file holds 32 random bytes as 64 hex digits. For example, in a separate private directory run `(umask 077 && set -C && openssl rand -hex 32 > qiuyue-vault.key)`. Set `QIUYUE_VAULT_KEY_FILE` to the resulting absolute path. An empty installation can initialize automatically. Existing secrets require `vault enable --provider file`.

**Recovery and transfer.** Keep `credentials.vault.json`, the configured primary file (normally `credentials.json`, including DeepSeek) and `credentials.oauth.json` when present together. On Linux and macOS restore owner-only permissions (`chmod 600`) after copying. Never edit encrypted JSON by hand. If interrupted during publication, repeat `vault enable` with the original provider. If a file changed in the meantime, recover the matching originals first. Use `vault status` to check for a pending operation. Its `unlocked` field describes only the current CLI process.

Life Snapshots omit the vault and `.qvault` exports. To change computers, export to a new archive, enable an empty vault at the destination and run `node dist/cli.js vault import transfer.qvault --config config.json` there. The archive includes stored sign-ins and excludes environment-only credentials. Stop using the old installation before using transferred sign-ins because refresh tokens can rotate. A fresh sign-in may be required. Losing the original key or password requires a separate archive or new credentials. Migration does not erase plaintext copies in older backups. Versions without vault support cannot read encrypted profiles. The rollback procedure below applies only to plaintext files.

### Unattended Linux startup

Use a built checkout with a configured model, a reachable systemd user manager (247 or later) and files available before login. If your home directory requires a login to unlock, use desktop login startup instead. Turn off the desktop login item and quit the desktop client before handing the same profile to systemd. Stop any previous daemon and management page. Retire old manual units for this profile and clear their `webui.service` setting. The installer leaves custom units untouched.

```sh
node dist/cli.js service install --autostart --config config.json
node dist/cli.js service status --config config.json
```

With the built CLI on your PATH (for example, after `npm link` in the built checkout), the first command is also available as `qiuyue service install --autostart`. Use `--dry-run` to preview the unit names and proposed key handling without changing files, enabling units or opening the login keyring.

Installation may migrate existing credentials. For a password vault enter the current password, or use `--password-stdin` with a pipe. For a system vault, install from a session that can unlock the original keyring. Before enabling unattended startup, save model credentials in the profile. The installer does not copy shell secrets. It generates a private key under `$XDG_CONFIG_HOME/qiuyue-os/vault-keys/<vault-id>/qiuyue-vault.key` (normally under `~/.config`), or reuses your configured permanent key file. Keep the key separate from the profile and back up credentials independently.

`--autostart` enables both units and, if needed, user lingering for this Linux account. Lingering keeps the user manager available after logout and starts it at boot. Without the flag, installation preserves existing enablement. To run immediately use the `start` command printed by the installer. Use `journalctl --user -u <webui-unit>` for the startup login instructions. `service status` shows whether both units are enabled, the account has lingering enabled and the installed key can unlock the vault. After changing Node or moving the runtime, stop both units and repeat installation. If lingering could not be enabled, check loginctl permissions and repeat the command. To remove the units, stop both with `systemctl --user stop <daemon-unit> <webui-unit>` and run `node dist/cli.js service uninstall --config config.json`. Your profile, key file and account-wide lingering setting are retained.

For custom units set `LoadCredential=qiuyue-vault.key:/absolute/path/to/key` on both services. Qiuyue reads the named file under `$CREDENTIALS_DIRECTORY`. An explicit `QIUYUE_VAULT_KEY_FILE` takes priority. The installed pair clears that override and uses its own unit binding, independent of the portable configuration.

### Change the vault unlock method

With all writers stopped, use `node dist/cli.js vault switch --provider file --config config.json` or choose `system` or `password`. Uninstall the generated service pair first when switching back to interactive unlock. The source must still be unlockable. File mode can create its own persistent key when switching without an explicit key file. Keep the old key for any earlier copies. If interrupted after publication begins, run `vault enable` for the new provider to finish. A missing key always requires recovery.

### Docker key storage

New installs keep the data and the unlock key in separate volumes. The one-command installer uses `qiuyue-data` and `qiuyue-vault`. Compose uses `./docker-data` and a project-scoped `qiuyue-vault` volume. Keep both and preserve the Compose project name. Avoid `docker compose down -v`. Only the offline initializer has a writable key mount. Use a compatible image containing `dist/docker-init.js`, or build from the same checkout. For an externally managed key use [the optional Compose overlay](../docker-compose.vault.yml) in every command with `-f docker-compose.yml -f docker-compose.vault.yml` and set `QIUYUE_VAULT_SECRET_PATH` to the absolute host file readable by UID 1000.

For an existing plaintext Compose profile, back up the profile and credentials first. With the matching new Compose file and image, run the following in the original project.

```sh
docker compose stop qiuyue-webui qiuyue-daemon
docker compose run --rm --no-deps qiuyue-init migrate
docker compose up -d
```

For the standalone Docker installer, check the container belongs to that installer and uses the original named volumes. Stop and remove only its old container (`docker stop qiuyue && docker rm qiuyue`), keep the volumes, then run `sh website/install.sh en migrate` from a checkout with the matching released image. Supply your previous `QIUYUE_PORT` if customized. A missing key volume for an encrypted profile must be restored. Re-running setup cannot recover the key.

### Credential file rollback

A removal uses the v1 audit action `"disable"` with `removed: true`, keeping the name and time without saving the value. Older versions can read it and may retain only the disable marker on their next write. Before downgrading, stop all writers and separately secure a copy of the credential file. Life Snapshots exclude it. Avoid concurrent writers from different versions.

If a preview wrote `action: "remove"`, any subsequent credential save with this version converts those records. Alternatively, run this command from the current built project root, replacing the last argument with the actual credential file path. It atomically rewrites only files containing that earlier action, preserving credentials and the other audit records.

```sh
node --input-type=module -e "import { Credentials } from './dist/credentials.js'; const c = new Credentials({ file: process.argv[1] }, {}); c.prepareDowngrade(c.revision)" ./credentials.json
```

## Models

Under **Models & keys → Primary**, sign in with DeepSeek or ChatGPT, or choose **Custom endpoint**. The second row offers **Online services** for built-in providers, **Local models** for local servers, and **Custom** to enter the URL and API format or fill them from a saved provider. Review and compaction use the same menu when you select **Configure independently**.

### Sign in with ChatGPT

Run `npm run dev -- auth openai login --config config.json`. The CLI binds `127.0.0.1:1455` before opening the browser. If busy, use `--port 0` for a free port or specify another port. For SSH or Docker, use `--no-browser` with a forwarded loopback port or paste the complete final redirect URL back into the waiting CLI within ten minutes. Keep both URLs private. The host identifier and callback path remain fixed across CLI and WebUI sign-ins. Each attempt has fresh state, nonce and PKCE values. Closing the CLI cancels the attempt.

Use `auth openai status` to list saved registrations. The default login renews the selected registration or retries an incomplete code exchange with a fresh authorization. Use `login --add-account` for a new registration and `login --account <accountId>` to authorize a saved one, even if two labels show the same email. The active account changes only after the [OpenAI identity checks](https://developers.openai.com/siwc/token-sharing-open-source/sign-in/) pass. A signed-in account with `status=plan_disabled` lacks permission to use the plan. Choose `login --reconsent` to ask again explicitly, or configure your own API key. Ordinary sign-in does not force consent. For `reauth_required`, sign in again. No automatic switch to paid API keys occurs.

Before first setup, a new login is tied to the selected configuration path. If a configured profile disappears, a link breaks or an existing credential directory cannot be associated with setup, restore the configuration first. Without a configuration, logout always requires an explicit `--account <accountId>` from that setup. A failed first exchange retains the issued client and callback path. Repeat login with a fresh browser flow. Never reuse an authorization code.

When `status=reauth_required`, check the optional `recovery` field. For `verification_pending`, retry `auth openai login --account <accountId>` to verify the protected replacement without another token request. The ID token is kept privately only while this check is pending. The previous grant is blocked. A verified downgrade leaves plan usage disabled. For `refresh_unknown`, a successful response was interrupted or unusable. Sign in again and check connected apps in ChatGPT Settings. Logout cannot confirm revocation of an unknown replacement. A registration marked `revoking` must finish logout before it can be replaced, including when a different account is active.

Set `model`, `review.model` or `compaction.model` to an available OpenAI model, for example `{"provider":"openai","id":"gpt-4.1","apiKeyEnv":"OPENAI_CHATGPT_OAUTH"}` if that slug is listed for your account. Leave the API key empty. The reserved name permits only `GET /v1/models` and streaming `POST /v1/responses` on `https://api.openai.com`. Restart after changing model configuration. Sign-in and token rotation take effect on the next request.

Request the selected account’s [visible models](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference/) with `POST /api/providers/models`. The `models` array preserves server order. Each entry in `modelEntries` includes the `slug` and `display_name`. Refresh after switching accounts. The built-in catalog alone cannot establish access. For a custom model, provide its capability fields, `api: "openai-responses"` and `baseUrl: "https://api.openai.com/v1"`. Omit nonempty `samplingParams`. Each request uses `stream=true` and `store=false`. Only `response.completed` confirms success. Use separate API keys under other names for embeddings, both rerankers, image generation and edits, or disable those features.

Use `auth openai logout` to stop using the selected session, attempt [remote revocation](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions/) and clear its local tokens. Use `logout --account <accountId>` to sign out a saved registration without switching to it. The registration and host identifier remain for later login. If `revocation=unconfirmed`, disconnect the app in ChatGPT Settings. If interrupted during `revoking`, run logout again.

Profiles sharing a credential directory also share the owner-only `credentials.oauth.json`. Life Snapshots exclude it and its sidecars. After restoring to another host, sign in there. Before upgrading, move any ordinary configuration or credentials named `credentials.oauth.json` or `credentials.oauth.json.*` to a separate path, update references and take a new snapshot. Restore conflicting old snapshots with their original version first. Preview logins without verified identities require sign-in again. Before rolling back, log out each registration and switch model bindings to independently configured API keys. Older versions cannot read the v2 OAuth file.

Usage marked `billingMode: "subscription"` estimates the equivalent API cost at configured rates or available USD catalog prices. Check [ChatGPT usage](https://chatgpt.com/settings/usage) for actual limits. `quotaUntil` reflects a provider retry hint. `backoffUntil` is a local wait when the provider supplies no time, and `rateLimitUntil` is a separate short rate limit. Use `retryAt` for the latest applicable wait, including an expired token awaiting its refresh window. Times are Unix milliseconds. A retry hint does not predict when a plan resets. One HTTP 401 retry counts as one logical call. A failed stream may still report usage. Estimates prefer configured rates, then an exact OpenAI model match for USD. Capability templates do not supply rates. Unknown estimates are null. No currency conversion is performed. Estimates do not establish an actual charge.

`model.thinkingLevel` controls how much a reasoning model thinks before each turn: `off` (the default), `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. A custom model also needs `model.reasoning` set to `true`. Unsupported thinking levels for a given model are automatically clamped via Pi's model metadata, and `validate` / the management page warn when clamping occurs. Built-in catalog models also accept layered overrides (`baseUrl`, `compat`, `headers`, `thinkingLevelMap`, `thinkingBudgets`, `samplingParams`, `cacheRetention`, `maxRetries`, `maxRetryDelayMs`, `deferredTools`, `mergeConsecutiveUsers`).

`model` runs everyday thinking and actions. Optional `review.model` and `compaction.model` accept the same complete model configuration, including custom endpoint capabilities, credential name, and thinking level. `model` and `review.model` must understand images; `compaction.model` may be text-only (images are downgraded to text placeholders automatically). They share one persona, long-term memory, and continuing state.

Open **Models & keys → Primary → Advanced settings** to adjust sampling. Review follows the primary model until you select **Configure independently** under **Review**. For example, set `model.samplingParams.temperature` to `0.7` and `review.model.samplingParams.temperature` to `0.2` for more consistent reviews. Clearing a field restores the model default. Zero is an explicit value.

OpenAI-compatible Chat Completions and Responses also offer `top_p`. Chat Completions adds `frequency_penalty` and `presence_penalty`. Try changing one parameter at a time and send a test request before saving. Some models restrict sampling, and Anthropic Messages omits temperature during extended thinking. The ChatGPT and DeepSeek sign-in options do not expose sampling controls.

In first-run onboarding and built-in catalog selection, default vision models are chosen strictly from models actually present in the embedded Pi catalog (never fabricating unavailable IDs): `google` defaults to `gemini-helium`, aggregator gateways (`openrouter`, `vercel-ai-gateway`) default to `deepseek/deepseek-v4.1-flash` (`opencode` uses `deepseek-v4.1-flash`), and direct `deepseek` prefers `deepseek-v4.1-flash` when available as a vision model in the catalog and otherwise falls back to `deepseek-flash`.

### Custom endpoints

Custom endpoints support `openai-completions`, `openai-responses`, `anthropic-messages`, Gemini's native `google-generative-ai` API, and Gemini's Interactions API as `google-interactions`. Custom endpoints automatically inherit model-intrinsic metadata from Pi's built-in catalog by matching `model.baseModel`, exact `model.id`, provider-stripped ID, or longest catalog-ID prefix (for example `thinkingLevelMap`, image resize limits, and intrinsic `compat` such as `forceAdaptiveThinking`, `thinkingFormat`, or `requiresReasoningContentOnAssistantMessages`), without assuming gateway-dependent flags like mid-conversation tool additions or strict mode. Explicit fields in `config.json` always take precedence.

The management page offers **Gemini (native)** and **Gemini (Interactions)** for providers and all three model assignments, including model listing, connection tests, and automated capability probing. Run `npm run dev -- models probe [main|review|compaction] --config config.json` (or click **Probe capabilities** on the Models page) to verify connectivity, compaction with thinking off, consecutive user turns, vision, multi-turn tool replay, strict schemas, and mid-conversation tool additions, with one-click application of suggested `compat` and options.

To benchmark cross-model behavior offline (zero external platform side effects and an in-memory database), run `npm run dev -- models eval [main|review] --config config.json` (optionally `--case <id1,id2>` or `--cases <cases.json>`). The built-in `main` suite checks group silence restraint, direct-mention engagement, playful banter without leaking synthetic image-caption prose, burst/single-message style, memory source hygiene, ADR-0008 unknown-outcome caution, ADR-0023 on-demand `find_tools` loading, and ADR-0003 runtime-control boundaries; the `review` suite checks external-evidence enforcement, avoiding hallucinated habits from single teases, source hygiene, and retiring contradicted entries.

For a built-in Gemini model, use provider `google` and a model ID from `npm run dev -- models google` without setting `api`. For a Gemini native custom endpoint, use a complete model object like this, replacing the ID and token limits with those of your model:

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

`google-interactions` takes the same object with `"api": "google-interactions"`; its base URL also ends at the API version, and requests go to `<baseUrl>/interactions`. Changing `model` or `api` hands off the existing working context seamlessly after restart—stripping provider-specific signatures (and flattening unsigned historical tool turns into portable recaps when handing off to Gemini 3+/4+ models that require thought signatures), resetting the token meter, and compacting automatically if the new model has a smaller window.

### Audio, video, and documents

A model that hears, watches, or reads PDFs for itself says so in `input`: add `"audio"`, `"video"`, or `"pdf"` beside `"text"` and `"image"` ([ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)). They are delivered through `google-generative-ai`, `google-vertex`, and `google-interactions` only; on any other API the configuration is rejected. Pi's catalog lists text and image for every model, so a built-in Gemini model accepts `input` as well, and it replaces the catalog's list. Declare what you have checked on your own route, since a gateway may drop what the model itself accepts. A model without the capability, including a separate review or compaction model, reads a line such as `(12s audio omitted: model does not support audio)` in place of the media.

Voice messages from connected chat apps arrive with the observation for models that accept audio. Video, audio files, and PDFs appear numbered in the observation line (`[video 0]`, `[file paper.pdf, document 0]`) and are watched, heard, or read on demand through `view_event_media` (`"pdf"` in `input` is required for PDFs). Images sent as files are seen like ordinary images, while images over 5 MB wait to be requested via `view_event_image`; animated GIF and WebP images are sampled into multi-frame contact sheets so motion is visible to vision models. Documents that would consume more than a quarter of `limits.contextTokens` are refused; audio or documents unsupported by the active model are not fetched at all, and the context archive stores viewer notes instead of raw media. A restart checkpoint can temporarily retain recent in-flight images within the request byte limit.

Kernel delivery limits govern every app uniformly: `limits.maxMedia` (default `4`) sets how many voice messages an observation delivers automatically (`0` leaves all voice messages on demand), and nothing exceeding `limits.maxMediaBytes` (default `12000000`) or `limits.maxMediaSeconds` (default `300`) is fetched whole. App-located videos (such as those from Bilibili or Xiaohongshu) are watched in segments within both limits: each segment states where it ends, and `view_event_media` with `from` continues from there. Segments are range-cut without re-encoding by `ffmpeg` on the daemon's `PATH`; without `ffmpeg`, only videos fitting whole can be watched. A thinking process whose model does not accept video (such as a review on a vision-only model) receives still frames of the segment instead—up to `limits.maxVideoStills` frames (default `16`; `0` shows none), at least 3 seconds apart and never more than a quarter of `limits.contextTokens`, without motion or sound.

Platform-specific media hooks, attachment readers, URL refresh rules, and required native permissions (such as Telegram's `getFile`, Discord CDN media handling, or QQ Bot rich media `file_data` / SILK voice rules) are documented in each chat package's guide: [`packages/discord/README.md`](../packages/discord/README.md), [`packages/telegram/README.md`](../packages/telegram/README.md), and [`packages/qq-bot/README.md`](../packages/qq-bot/README.md).

### Tools loaded on demand

Seldom-used native operations are deferred by default (`model.deferredTools: "auto"`) across all resolvable models: they are listed in the instructions by name and declared once the model asks for them with `find_tools` ([ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)). The operator’s allow and deny rules stay in force. A lookup loads the declarations that fit in the next request. For large sets, see [loading tools within the input budget](apps.md#loading-tools-within-the-input-budget). On routes whose `compat` advertises mid-conversation tool additions (`supportsMidConvoSystemMessages` together with `supportsMidConvoToolChanges`, `supportsAdditionalTools`, or `supportsMidConvoToolAdditions`) or `google-interactions`, Pi appends the newly loaded tool in place without breaking the prompt cache; elsewhere, the top-level tool list refreshes on demand. Set `model.deferredTools` to `"in-place-only"` or `"never"` to opt out. All declared tool schemas are sanitized automatically across providers, and transient 429/5xx provider errors are retried automatically (`maxRetries`, default `2`) alongside prompt-cache session affinity (`cacheRetention`, default `"short"`), deterministic image resizing, and bounded overflow auto-compaction.

Save `GEMINI_API_KEY` through Credentials or in an unencrypted `credentials.json`. The native adapter sends `x-goog-api-key` and streams `models/{id}:streamGenerateContent`; `baseUrl` must include the API version, usually `/v1beta`, including any gateway prefix. Leave `compat` empty for Gemini; Pi maps `thinkingLevel` to the model's native thinking level or token budget. Model listing follows native pagination and excludes models declared to support only other methods, such as embedding. See Google's [API reference](https://ai.google.dev/api) and [model listing reference](https://aistudio.google.com/api-reference/models/list-models). This native support covers thinking, review, and compaction; `embedding` and `apps.drawing` still use their documented OpenAI-compatible endpoints.

### Inheritance and compaction

The primary working context defaults to `compaction.strategy: "auto"`. With a ChatGPT subscription to `openai/gpt-6.3-astra` and no independent compaction model, the Kernel sends the older prefix to Responses with `compaction_trigger`, keeps recent exchanges, and declares tools again on the next request. Other routes, memory review and independent compaction models use text summaries. Choose **Models → Context compaction → Text summary** (`"summary"`) to disable native compaction.

The encrypted item stays in the local working context. After a change of model, API, subscription registration or switch to an API key, the configured summarizer rebuilds a text summary from the local archive, in chunks when needed. When changing providers, consider that the new model will receive this history. If the service explicitly rejects the item, the Kernel rebuilds the summary and retries the pending decision once. Timeouts, rate limits and temporary server errors leave the checkpoint intact. Rebuilding counts toward call limits.

If the summarizer explicitly refuses the older history, idle maintenance keeps the checkpoint. When a decision needs a replacement, the Kernel supplies a short note with archive references and omits previews of events covered by the refused history. Other recent events remain visible. The original records and long-term memories remain available under their usual retention rules.

Archive records needed for recovery stay referenced until the working context is replaced or cleared. When records approach the retention deadline or accumulated history grows too large, the Kernel creates a text summary to bound recovery costs. Memory changes refresh the current view and preserve the archive. The `context_compacted` trace records the actual `strategy` and any `fallback` reason.

With no `review.model`, review follows `model`. With no `compaction.model`, each context uses its own model for summaries: primary summaries follow the primary model, review summaries follow the review model. An explicit compaction model handles both and may be text-only. Omit an override to inherit; an empty model object or `null` is invalid. Overrides never merge fields with another model and failed requests never silently switch models. Inherited summaries do not explicitly enable extra reasoning; an independent summary uses its own `thinkingLevel` (off by default).

Review can separately set `review.limits.contextTokens` and `review.limits.outputReserveTokens`; omitted fields follow `limits`. `compaction.contextTokens` caps the summary request's window and defaults to the owner's configured window, bounded by the summary model. `compaction.summaryMaxTokens` bounds the saved summary including references. A summary must fit back into the owner's context even when the summarizer has a larger window. Validation reports model assignments, missing credentials, and insufficient budgets. Output reserves include reasoning; budget-based Anthropic reasoning requires more than 1,024 output tokens.

Primary context compaction starts in the background when the context exceeds `compaction.idleRatio` of its input budget (default 85%), thinking has been idle for `compaction.idleAfterMs` (default 30 seconds), and no events are waiting to wake it. New messages can be answered using the existing context while the summary runs. The summary replaces only its original history prefix at a request boundary or after a thought; the current tail, new exchanges, and latest runtime state stay. Requests wait for an existing summary only when the full input budget is exceeded, and compact in the foreground if no usable summary is available. Pause, operator memory changes and context resets invalidate background work; app reload maintenance drains it.

After compaction, the snapshot lists recent events in time order when space permits. Events still present in observations or seeded exchanges are omitted. The first decision that sees a replacement snapshot or seeded exchange records its sources, even after an overflow retry or restart. Later thoughts do not inherit the whole cached history. Reading a chat record adds the returned rows to that thought's sources. Trimming a new recall candidate preserves earlier lookups for later review.

The management page's Models section offers all three assignments, inheritance controls, budgets, connection tests, and capability probing. Changes normally take effect after restart. The runtime can also pick up a corrected main model or key while waiting for model access, as described below. Changing model settings preserves the primary working context across restarts (handing it off cleanly across different models); only changes to instructions, accounts, or tools begin a fresh working context while retaining memory and continuing state. The Overview's Model usage tab separates primary thinking, review, and each owner's compaction over the last 24 hours. Attempts share the daily call budget; retries count once each. Missing usage and historical purpose information remain unknown, and zero SDK cost is not treated as free service.

## Memory, scheduling, and policies

### How memories fade

By default an ordinary experience starts with a 14-day half-life. Passing details fade faster. Important moments and lasting impressions stay familiar longer. Recall can bring up a summary or a short cue. A distinctive reference can surface one otherwise dormant memory. A deliberate lookup can still retrieve the full entry. Automatic display alone never strengthens a memory. Using a deliberate lookup in a new memory or independently confirming it with a fresh experience can make it last longer.

Use **Weaken** to reduce how often a memory comes to mind. **Retire** moves it out of everyday use. **Restore** brings back a retired entry. **Correct** creates a new version. History, original messages, commitments, drawings and App files remain available under their own retention rules. The same fact can be learned again. The former `memory forget` command has been removed. Older releases may still perform destructive deletion.

### Tuning the curve (`memory.fading`)

Open **Configuration → Advanced → Memory fading** or set individual keys in `config.json`. To give ordinary experiences a 30-day half-life, add `"fading": { "normalHalfLifeDays": 30 }` inside the existing `memory` object. Unspecified fields keep their defaults. Restart the daemon to apply changes. The inspector and offline replay use the saved settings.

| Setting under `memory.fading` | Default | Effect |
| --- | --- | --- |
| `lowHalfLifeDays`, `normalHalfLifeDays`, `highHalfLifeDays`, `veryHighHalfLifeDays` | 2, 14, 90, 365 | Initial half-lives for importance 1–3, 4–6, 7–8 and 9–10. Use positive, nondecreasing days. Fractions are allowed. |
| `understandingMultiplier` | 2 | Multiply the initial duration for understandings and ordinary impressions by this factor (at least 1). Habits and standing boundaries stay available over time. |
| `maxHalfLifeDays` | 3650 | Upper bound. Set it at least as high as the longest initial duration times the multiplier. |
| `useWeight`, `confirmationWeight` | 0.2, 0.5 | Maximum fractional growth after deliberate use or independent confirmation. Each accepts 0–1. Zero disables that kind of reinforcement. |
| `reinforcementGapHours` | 1 | Minimum time between updates, in hours. Zero still permits only one reinforcement per memory per thought. |
| `cueThreshold`, `summaryThreshold`, `fullThreshold` | 0.08, 0.30, 0.65 | Increasing thresholds for a cue, a short account and a full entry. Each must be above 0 and at most 1. |
| `weakenFactor` | 0.2 | Fraction of strength retained on each manual weakening. Use a value strictly between 0 and 1. |
| `recallWeightFloor`, `deliberateWeight` | 0.2, 0.05 | Both accept 0–1. Raising the first reduces the ranking penalty for faint spontaneous matches. Raising the second favors familiar entries during deliberate search. |

Changing initial durations affects entries without an earned half-life. Previously reinforced entries keep their earned duration, subject to the configured cap. Changing weights or the manual weakening factor affects future updates. No change rewrites history or adjusts the raw record retention period.

### Semantic memory (`embedding`)

Open **Models & keys → Embeddings** to configure the embedding model and either reranker. Both require embeddings. After saving, choose **Test saved settings** to check the selected reranker’s response using two fictional memories. The test reads no real memories and skips description backfill. Restart the daemon to use the new settings for recall.

- Set `embedding.dimensions` only if the model accepts a requested output size. Leaving it blank uses the model default. Changing or clearing it rebuilds the index the next time embeddings start. Use **Test** first to check the returned size.
- `embedding.indexBatchSize` sets the maximum number of texts per batch for incoming messages and active memory indexing (1–64, default 10). Historical search retains its own batch limits.
- `embedding.rerank.temperature` applies to chat selection and background descriptions (0–2, default 0). `maxTokens` limits selection output to 200 tokens by default. `descriptionMaxTokens` defaults to 1800 tokens per batch. `descriptionTimeoutMs` defaults to the larger of five times the selection timeout and 15000 ms. Embedding and dedicated rerank requests omit temperature.

Only active vectors stay in memory during normal operation. Changing the embedding model discards incompatible vectors and rebuilds the active index. An explicit `recall` search with `historical: true` also searches cached older versions and may send up to four batches of ten lines of missing historical text to the configured embedder, newest versions first. A large archive may require several searches to regain full semantic coverage. Text search still covers historical versions without vectors. Health counts only active indexing work.

To let the digital life recall memories by what people are talking about, set `enabled` to `true` and point `baseUrl` and `model` at an OpenAI-compatible embeddings endpoint. Spontaneous recall combines semantic similarity with fading-aware ranking, active conversation/participant boosts, and short-burst (45s) message aggregation. Calibrate `threshold` for spontaneous recall and `searchThreshold` for deliberate searches with your chosen model. Sticker recommendations are configured in the App's own settings. Existing embedding-level overrides remain available to older Apps. List in `selfNames` the names people call the digital life, so a message is not matched to every memory that mentions it. Without embedding, thoughts recall nothing on their own, while deliberate `recall` still supports `Intl.Segmenter` Chinese and word-boundary lexical search.

For a second pass over spontaneously recalled memories, set `embedding.rerank.enabled` to `true` and set `model` (plus optional `baseUrl` and `apiKeyEnv` when using a different OpenAI-compatible chat endpoint; otherwise they inherit from `embedding`). All chat rerankers share one memory selection prompt. When `disableThinking` is `true` (default), requests send `enable_thinking: false` by default (`thinking: { "type": "disabled" }` on `api.deepseek.com`); set `thinkingFormat` to `"thinking"` or `"enable_thinking"` when a gateway expects the other field. Reranking sends recent chat context and candidate excerpts to that endpoint; with `generateDescriptions` enabled, it also sends memory text for missing descriptions in the background.

To choose `embedding.rerank.timeoutMs`, compare `latencyMs` in successful `recall_reranked` entries (including `selected: 0`) with how often `recall_error` entries for `stage: "rerank"` report a timeout. A timeout falls back to vector recall.

If the endpoint requires an explicit list of request fields to forward, set `embedding.rerank.allowed_openai_params` to an array of parameter names. For example, use `["thinking"]` with `thinkingFormat` set to `"thinking"` and `disableThinking` set to `true`. Both selection and background description requests include the list. Omitting the setting or using `[]` leaves the field out of the request.

For **deliberate recall**, enable `embedding.enabled` and add an `embedding.searchRerank` block with `enabled: true`, the full endpoint `url` (for example `https://rerank.example/v1/rerank`), `model`, and an explicit `apiKeyEnv` (never inherited from `embedding`), then restart the daemon. The default `api` value is `"flat"`. The request has top-level `query` and `documents` fields and the response has a top-level `results` array. The `"nested"` format groups the query and documents under `input`, puts options under `parameters`, and reads `output.results`. Existing configurations can keep `"standard"` for `"flat"` or `"dashscope"` for `"nested"`. With at least two hits, a `recall` text search sends the query, local date, and up to `memory.recallLimit` fused results (each with date, kind, people, title, optional description, and up to 600 characters of text) to that endpoint; this only changes the order. Errors, invalid results, and timeouts (`timeoutMs`, default `2000`) preserve local order without pausing embeddings. The trace records `search_reranked` with the candidate count, latency, and whether the first hit changed. ID and scope reads bypass reranking, and spontaneous recall and background descriptions remain controlled independently by `embedding.rerank`. The CLI `replay` command also uses enabled rerankers, even when vectors are cached.

Memory review triggers after `memory.reflectionEveryEvents` substantive processed events (excluding ambient/transport traffic) or once `memory.reflectionMaxHours` (default `24`) has elapsed with unread substantive chat messages, scanning a bounded 7-day lookback per conversation so paused periods do not silently lose review coverage. During review, the Agent considers people and experiences worth remembering, misunderstandings and outstanding promises. It decides whether to change how it relates to others.

### Reading memories and revisiting older entries

`recall` reads exact IDs in order, starting with `id` and then `ids`. It skips duplicates and missing entries, accepts up to 16 distinct IDs per call, and reports an error if none exist. Exact IDs take precedence over `scope`, which takes precedence over `query`. The `subjects` and `historical` options apply to searches. An exact ID can retrieve an older version.

The usual result is an array. When the available input window is tight, a page contains `memories` and `remainingIds`. Pass the remaining IDs in smaller batches. If an entry has a non-null `nextOffset`, continue that entry alone with its `id` and `offset` in Unicode code points. Parallel lookups share the available space. Only a decision that receives a result adds its evidence and counts the read. A pruned preview identifies just the excerpts shown. It leaves the entry unfinished for a revisit. Read the full entry by ID to complete it. If a chat lookup fails, retry that conversation. Reading another chat leaves the error unresolved.

`memory.revisitBatch` controls how many old experiences to revisit at once (default 4, 0 disables revisits). Larger batches can take multiple calls. An interrupted review or a revisit with unread entries stays due and waits ten minutes before another attempt. Completed writes stand.

### Image generation (`apps.drawing`)

To let the digital life generate or edit images with `imagen`, including photorealistic photos, illustrations, stickers, diagrams, optional `aspect_ratio` / `size`, and reference-guided edits or new compositions (up to 5 reference images from the gallery or from chat/feed events, plus optional transparent backgrounds), set `apps.drawing.enabled` to `true`, point `apps.drawing.settings.baseUrl` and `apps.drawing.settings.model` at an OpenAI-compatible `/images/generations` and `/images/edits` endpoint, and name its credential via `apps.drawing.tokenEnv` (default `MODEL_API_KEY`). Generation takes half a minute or more, so an image comes back to the digital life as an observation when it is done, and requests give up after `settings.timeoutMs`. Generated images are kept in `settings.dir` (`data/drawings` beside the configuration by default, inherited automatically by `apps.gallery`) long term in the gallery, independently of chat-memory retention. Because `drawing` is hot-reloadable, changes apply via `apps reload drawing`. There is no limit on how often it generates images; watch the endpoint's quota.

### Autonomous life (`life`)

Switch autonomous life on or off in **Manage → Overview** or use `life on` and `life off`. It starts enabled in a new database by default. **Configuration → Autonomous life** controls fictional daily life, whether to offer free time when chats go quiet, and the maximum number of free-time wakes per day (default 8). The scheduler handles timing and honors existing custom intervals. The `life.enabled` setting only initializes a new database.

The first life wake of the day shows the date, weekday, holiday cues and commitments due within 48 hours, and invites the Agent to sketch two or three plans. Recent plans help it notice repetitive routines. The Agent decides when to write a diary entry. Fictional experiences and notes carry a flag. Older fiction entries remain readable and filterable.

The Agent can mark `rest: true` on `schedule_activity` to defer free-time wakes and unaddressed group chat. An optional `watch` for people, conversations or keywords lets a matching event wake it early with the rest backlog ([ADR-0016](adr/0016-hold-group-chat-while-resting.md)).

After a mention, reply, poke or `watch` match, the Agent can follow ordinary messages in that group, channel or thread. Nobody needs to mention it again. It can call `resume_rest` on its own or with a goodnight message to go back to sleep. Otherwise each conversation goes quiet for the Agent after five minutes without its participation. The original wake time and watch cues stay in place. To get up early, the Agent can end the plan with `finish_activity`.

`life.calendarMarkers` selects holiday cues for the first life wake of the day independently of interface language. Both `default` and `cn` include international and Chinese holidays. Use `international` for international holidays alone or `none` to omit holiday cues. The local date and weekday still use `timeZone`.

### Limits (`limits`)

The example leaves daily, hourly and whole-thought limits off. Each limit in this table accepts a positive integer or `null` to turn it off. Older configurations inherit the defaults for omitted fields, including 16 model calls per run.

| Key | When set |
| --- | --- |
| `modelCallsPerDay` | Thinking stops for the rest of the day (from 00:00 in the configured or system time zone) after this many model calls, counting compaction and memory review. Events are still received and wait. |
| `actionsPerHour` | A further external action within the hour is refused, and the digital life is told so. |
| `runTimeoutMs` | After this many milliseconds, the current call stops. Completed turns and their action receipts stay. Only messages still awaiting a decision come back. Reviews keep what they have read and saved. |
| `modelIdleTimeoutMs` | Main, review and compaction models, including subscriptions, can go up to `120000` ms (2 minutes) without data by default. The clock starts before the first byte and resets with each chunk. Raise it if a local model takes longer to produce its first token. |
| `toolTimeoutMs` | Each App tool call has `300000` ms (5 minutes) by default, shared with any calls to other Apps. On expiry the thought can continue. An unconfirmed dispatch is recorded as unknown until a definite receipt arrives or you verify the outcome. Check before retrying. Background drawing continues independently. |
| `maxTurnsPerRun` | Each thought or review has its own allowance, including foreground summaries and retries. If there is room on the last call of a thought, the digital life gets a reminder to send now if it wants to reply. The final tools finish and action receipts stay. The limit is recorded only if it prevented another call. |

For a model that sends no data, the longest wait per call is one idle interval (2 minutes by default), including provider retries and backoff. Neither `maxRetries` nor `compaction.retries` retries an idle timeout. A stream that keeps sending data has no total time limit from this setting. A shorter `runTimeoutMs` or a provider's own timeout can end a wait sooner.

`debounceMs` (default 1200) and `maxDelayMs` (default 4000) control how long chats stay quiet before a thought starts (0 starts at once). Optional `groupDebounceMs` and `groupMaxDelayMs` default to `debounceMs` and `maxDelayMs` when omitted; setting higher values (such as `8000` and `20000`) batches unaddressed group chatter while keeping private chats and directly addressed mentions responsive. `maxPreemptions` (default 2) is how many times in a row a newer message addressed to the digital life may make it decide again; 0 turns that off.

### Reading health diagnostics

The `health` command and **Health & evaluation** share an overall `status` and a list of `issues` ordered by severity. Only `bad` sets `ok` to `false`. The running daemon provides the live verdict. Offline checks cover only what the database can show.

- **Bad** covers database access failures, two consecutive SQLite failures saving memories, an unavailable main model, a failed essential App or a stalled queue. A stall requires an eligible event waiting at least five minutes with no dispatch in that interval. Longer configured batching limits extend this interval. Group chat held during rest does not count. Private messages, direct addresses and watch matches still count. Pauses, retries and daily budget waits suppress stall alerts.
- **Warn** covers automatic retries, an exhausted daily budget, nonessential App failures, quarantined messages and active memories whose indexing was rejected or repeatedly failed within an hour. Repeated writes over the same scope limit in an hour also trigger a warning until a write succeeds or space is freed.
- **OK** can still show pending events, unconfirmed actions, near-full scopes, experiences with no recalls and past errors. Their counts alone never trigger warnings.

### When thinking stops

Check `health` in `status` or `tasks`. New messages continue to arrive during a wait. `resumesAt` is a Unix timestamp in milliseconds when an automatic retry is scheduled.

- **Model unavailable** (`model_unavailable`) means the model or account needs attention. Check the key, permissions, endpoint and model name. A corrected main model or effective key in the same profile takes effect automatically after an access failure. An environment variable takes precedence over a saved key. Use `resume` to try again with unchanged settings.
- **Retrying** (`retrying`) follows the provider's deadline or waits about 30 seconds, doubling to at most 15 minutes. Use `resume` to clear a local wait. Subscription cooldowns still apply.
- **Daily limit reached** (`budget_exhausted`) lasts until midnight in `timeZone`.

After an input refusal, a timeout or an unexplained failure, the runtime tries each affected message on its own. A second failure in isolation puts the message in quarantine so other conversations can continue. `health.quarantined` counts these messages even when attention is `ok`. They survive a restart. Retry returns one to the queue. Dismiss skips it without recording it as perceived.

If different messages keep failing on their own, check the model or gateway. `resume` clears the local wait and continues the pending queue. Restarting, changing a key or resuming leaves quarantined messages in place. Use **Health & evaluation** or `events retry <ID>` to try one again. When a fresh working context resolves a rejection, the runtime retries just the previous affected message. See [ADR-0038](adr/0038-recover-attention-and-quarantine-failing-events.md).

### Conversation policies (`policies`)

Optional `policies` lets the operator constrain thinking and outgoing actions per conversation without muting perception ([ADR-0011](adr/0011-perceive-all-snowluma-push-events.md), [ADR-0030](adr/0030-conversation-action-policies-and-ignored-actors.md)):

- `policies.conversations` maps canonical conversation refs, 4-part wildcards (`qq:123:group:*`), conversation types (`group`, `private`, `channel`, `thread`), or `*` to `"normal"`, `"addressed-only"`, or `"observe-only"` (most-specific rule wins). Events in constrained chats are still perceived and persisted; unaddressed messages do not wake thoughts, and outgoing social actions in `observe-only` chats are refused with a clear policy message.
- `policies.ignoredActors` lists canonical person refs (such as noisy bot accounts like `"qq:user:2854196310"`) whose messages are recorded as ambient without triggering thoughts.

## Persona and system prompt

In `persona.md`, describe the digital life's identity, world, personality, and initial preferences. The example personas ([English](../persona.example.md) · [Chinese](../persona.example.zh.md)) provide complete, editable characters with examples of expression and social habits. These are starting preferences that can develop through experience, not a universal style template. Apps supply platform activities and usage guidance separately.

In **Persona & prompt → Behavior**, describe how you want the Agent to participate in conversations. Saving writes the file named by `systemPolicyFile`, replacing the [default behavior preferences](../src/prompts/kernel/policy.default.md) while the [kernel protocol](../src/prompts/kernel/protocol.md) continues to receive updates. For manual setup, use a separate nonempty UTF-8 file outside App data, distinct from the persona, credentials, database and full template.

An existing `systemPromptFile` takes precedence. The page shows the full template read-only. Choose **Disable full template** to switch back to the independent policy or the defaults. The file stays on disk. Both files must be readable when both are configured. Manually maintained templates need `{{persona}}` and a line containing only `<!-- current-context -->`. Restart the daemon to apply changes. Changes to the effective instructions start a fresh working context and preserve long-term memory.

After changing the credential path, keep the old file private. Persona, policy and template inputs reject v1 credential documents even when renamed or linked.

## Terminal management

Use these commands with `npm start -- <command> --config config.json` after building:

| Command | Purpose |
| --- | --- |
| `validate` | Offline check of configuration, apps (`settings`, `accountIdPattern`, `tools`, `provides`/`requires`, `permissions`, `views`), models, and credentials |
| `apps install <source...>` | Install App packages offline from first-party IDs, local directories, `.tgz`/`.tar.gz` archives, or Git URLs (writes `.qiuyue-apps.lock.json`) |
| `apps upgrade [ID\|all]` / `apps remove <ID>` | Upgrade installed packages from recorded sources or remove package code (preserving `data/apps/` and SQLite history) |
| `apps packages` | List installed App packages (with SHA-256 integrity checks) and available first-party packages |
| `apps list` / `apps status` / `apps jobs` | Inspect configured/running app instances, pending changes, diagnostics, and running/scheduled background app jobs |
| `apps reload [ID\|all]` | Hot-reload reloadable app instances between thoughts without restarting the daemon |
| `apps migrate [--dry-run]` | Offline one-time migration from legacy `adapters`/`plugins`/`extensions` configs to unified `apps` |
| `status` / `logs` / `health` | Inspect continuing state, live/historical logs (including `embodiment` phase items), or runtime, memory, and app health diagnostics |
| `actions unknown` / `actions show <ID>` | List unconfirmed actions or inspect one receipt. CLI and WebUI health reports include only the count (`unknownActions.count`). A missing receipt alone does not mark the instance unhealthy. |
| `actions resolve <ID> --status <success\|failed>` | Record a verified outcome without resending. The CLI also accepts an optional reason code and note. Leave unconfirmed actions open. |
| `events quarantined` | List quarantined events with redacted previews |
| `events retry <ID>` / `events dismiss <ID>` | Try a quarantined event again or skip it |
| `tasks [list]` / `tasks cancel <thought\|review\|compaction>` | Inspect active kernel tasks, queues, rest/wake status, and background app jobs, or cancel an active kernel task |
| `backup [--out <dir>] [--keep <N>]` | Create a Life Snapshot v2 online hot backup (SQLite `VACUUM INTO`, drawings, WAL-safe per-instance `appsDataDirectory`, config, prompts, and static `installedApps` inventory; strictly excluding `credentialsFile`) |
| `backup inspect <dir>` | Inspect and verify a Life Snapshot (`v1` or `v2`) offline without modifying disk |
| `restore <dir> [--dry-run] [--yes]` | Preview (`--dry-run` or omitting `--yes`) or execute (`--yes`) a lease-checked offline Life Snapshot restore (creates a pre-restore safety backup, cleans `-wal`/`-shm`, runs `PRAGMA integrity_check`, reports missing apps, and never touches `credentialsFile`) |
| `pause` / `resume` | Pause or resume the digital life |
| `life on` / `life off` | Enable or disable autonomous life |
| `memory search <query>` | Search memories and personal notes |
| `memory show <ID>` | Inspect a memory and its sources |
| `memory weaken <ID> [ID...]` | Reduce spontaneous recall while keeping the entry available |
| `memory retire <ID> [ID...]` | Retire active entries and keep their history and evidence |
| `memory restore <ID> [ID...]` | Restore explicitly retired entries that have no newer revision |
| `memory correct <ID> <content>` | Correct an active entry and keep the previous version |
| `person link\|unlink\|list` | Inspect or change links between a person's accounts |

Run `npm start -- help` for all commands, including memory management. Restart the daemon after changing core configuration or restart-required apps (`qq-bot`, `telegram`, `discord`).

### Recognizing someone across accounts

The digital life can use `link_person` to connect two accounts it has seen participate and `unlink_person` to correct a mistake. A name or account ID in a message alone does not establish an observed account. Linked accounts share impressions and recall immediately. A private conversation stays private even when the same person appears in a group.

In **Memories → People & impressions**, open a person to see direct and indirect links. You can also run `npm start -- person list` to see the pairs and groups. To undo a direct link, use **Unlink** or run `npm start -- person unlink <refA> <refB>` with the listed references. If another path connects the accounts, they still share impressions. Removing the last path separates them without rewriting their memories.

### Life Snapshot backup and offline restore

`backup` writes a portable, integrity-verified **Life Snapshot v2** directory containing `manifest.json`, `life.sqlite` (`VACUUM INTO`), `config.json`, `personaFile`, `systemPromptFile`, `systemPolicyFile`, `drawings/`, per-instance `apps-data/` (using WAL-safe SQLite backups for per-instance databases such as `stickers.sqlite`), and a static `installedApps` inventory.

Hot backups exclude credential files named by both the running and on-disk configurations. Retry if the configuration changes during backup. Use `apiKeyEnv` for model authentication. Validation and backup reject common sensitive headers including `Authorization`, `X-Api-Key` and `Cookie`. Keep secrets out of custom headers, other configuration fields and app data. Treat snapshots as private data.

Startup and offline writes are blocked during a restore. Retry once it finishes. If a crash leaves `<database>.restore.lock`, check the recorded process and the database state and confirm no operation is active before removing the stale lock.

```bash
npm start -- backup --keep 5 --config config.json
npm start -- backup inspect data/backups/<snapshot-dir> --config config.json
# Stop the daemon first, preview the restore plan, then apply with --yes:
npm start -- restore data/backups/<snapshot-dir> --dry-run --config config.json
npm start -- restore data/backups/<snapshot-dir> --yes --config config.json
```

`restore` verifies the snapshot's `PRAGMA integrity_check` before touching disk, refuses to run while an active daemon holds a SQLite lease, creates a pre-restore safety backup when target files exist, removes stale `-wal`/`-shm` sidecars before replacing `life.sqlite`, re-checks integrity after writing, lists any apps referenced by the restored config that are not yet installed in `appsDirectory`, and **never** overwrites or deletes `credentialsFile`. Both Snapshot `v1` and `v2` manifests are supported.

When configured, the policy is stored in `system-policy/<filename>` with a `policySha256` manifest entry in both regular and pre-restore safety backups. For cross-OS migration, use forward-slash (`/`) relative paths inside the configuration directory; unambiguous portable Windows backslash relative paths in snapshots are normalized on restore, while cross-machine absolute, escaping, or ambiguous paths are rejected without modifying disk. Missing policies, checksum mismatches and conflicting restore destinations stop recovery before replacement. If an older snapshot contains only the policy reference, recover the matching policy in the original installation and create a fresh snapshot with this version. Existing snapshots without that setting remain supported. Before downgrading, retain a backup readable by the older runtime and a separate copy of your policy.

A snapshot must include the full template named by `systemPromptFile`, including when a separate policy is present. Hot backup, inspection, preview, and restore check the file name and required markers. If an older snapshot omits the template, recover the original file on the source and create a new snapshot.

In WebUI, stop the daemon, wait for the stop job to finish, then preview and confirm the snapshot under **Maintenance → Backup & restore**. A separate local process checks the list and runs each preview and restore with fresh verification. WebUI reconnects its database, control endpoint and live stream after restore. If prompted, quit and reopen the WebUI process or desktop app. If the result is uncertain, inspect the disk state and `pre-restore-*` safety backup before deciding whether to retry.

Both the CLI and WebUI check the destination control endpoint at preview and confirmation. If it is busy, verify which configuration owns it. Replace missing or empty policy and template files before migrating. Use separate paths if a file serves as a policy in one configuration and a full template in the other, then preview again so the safety backup can be restored.

Upgrade the daemon and management clients together. Each connection and reconnection checks the configuration and database paths. If an older daemon cannot identify its profile, stop it through the service manager that started it and launch the matching version.

The absolute `socket` path can use up to 107 UTF-8 bytes on Linux or 103 on macOS. If the configuration directory is long, set a shorter absolute path in a private directory. Windows named pipes are unaffected.

Stop the daemon before changing `database` or `socket` in WebUI. Wait for the stop job to finish, save the new paths, then start the daemon. WebUI reconnects its readers and live stream and checks the paths again before starting. If an address or database is occupied, check its owner before retrying. Reopen WebUI if it cannot switch safely.

### Embodiment phase telemetry

The kernel emits normalized live lifecycle phase events (`idle`, `thinking`, `acting`, `resting`, `paused`, `reviewing`) as deduplicated `kind: "embodiment"` (`id: "embodiment:state"`) items on the monitor stream (`npm start -- logs --follow --config config.json`), surfaced directly as the live **Phase** badge in WebUI Overview and consumable by future embodiment or overlay clients without polling the database.

### Replaying memory

`replay` asks of past moments what memory a thought would have had in view, with the memories held at that moment and the code a thought runs now. It reads the database only and can run beside the daemon; it embeds only the messages of the cases, and keeps those vectors in `<cases>.vectors.json`.

```bash
npm start -- replay data/eval/cases.json --config config.json
```

The cases file is a JSON array kept with the private data. Each case has an `id`; `triggers`, the event IDs the thought observed; and `gold`, the IDs of memories, in any version, that say what the moment needed. Leave `gold` empty where no memory held then said it. `query` is what a deliberate search would have asked, `did` what the digital life actually did (`used`, `missed`, `wrong`), and `where` and `note` are the labeller's own. Read a memory before naming it as gold: citing an event is not saying what happened there.

Each case comes out as `supplied` (came with the thought as development), `recalled` (came to mind by itself), `listed` (its title came with the thought, one read away), `findable` (only a deliberate search finds it), `missed` (held, but neither reaches it), or `unrecorded`. The report gives IDs, counts, similarities, and ranks, and nothing a memory or message says.

### Live view

```bash
npm start -- tui --config config.json
```

Exiting the live view does not stop the daemon.

The live view puts conversations first: received messages and external actions remain visible after a run ends, while tool activity and model output expand on demand. Model output is labeled "not sent to a conversation"; message actions distinguish sent, awaiting receipt, failed, and unknown outcomes. Long messages preview eight lines and expand to the full text. Connection and pause status stay at the top; current activity and context usage stay at the bottom. Accents adapt to the terminal's light or dark background. Received events waiting to enter the model appear separately. Two minutes without output produces a "Waiting longer than usual" hint, not a confirmed-stall diagnosis.

Use `Alt↑↓` to select records, `Tab` to expand details, and `/details` to view full records and streaming telemetry. `/filter errors` shows failures and unknown outcomes; `/filter all` clears the filter. Type `/` to browse management commands, use `↑↓` to select and `Tab` to fill the input, then press Enter to execute. `Esc` dismisses suggestions without clearing the input. `/status` shows call and action counts; `Esc` closes status or help.

## Management page

```bash
npm start -- webui --config config.json
```

A web page for the same work: live status, embodiment phase telemetry, and timeline; kernel task monitor (`GET /api/tasks`, `POST /api/tasks/cancel`), app runtime health, and Life Snapshot v2 hot backups; pause and life switches; configuration (`identity.name`, limits, and conversation policies); unified apps/accounts (8 OS categories, capability/permission badges, declarative read-only App views, `local-chat` social bridge, and cross-platform tool permissions); memories/diary/people (including cross-platform person links); the persona file and the digital life's own development; the system prompt; model providers; cost/usage analytics; eval/replay; and the separately stored credentials. It runs apart from the daemon, never executes external app code ([ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)), stays up while the daemon restarts, and still opens when the configuration needs migration or repair.

- **Access:** it listens on `webui.host`:`webui.port` (default `127.0.0.1:8848`); from another machine, use an SSH tunnel such as `ssh -L 8848:127.0.0.1:8848 <server>`. Use the value of the credential named by `webui.tokenEnv` (default `WEBUI_TOKEN`) in the login form. The credential name itself is not a token. If no token is configured, each start prints a temporary token in the terminal or service log; paste that token into the form. Tokens in URL query strings are not accepted.
- **Now** brings together the life chronicle, recent chat, upcoming plans and ongoing pursuits. **Recent** shows the last four autonomous activities. Filter them by type in **All activity**. Choose **Today** or **Yesterday** to read up to six recent entries for that day, or **Browse by date** for the full chronicle. Plans follow the profile’s time zone and distinguish commitments and queued items. The browser saves the timestamp of the latest visible activity for each profile to mark where you left off. Chat drafts stay in memory in this tab as you navigate. The top bar also opens **Conversations**, **Life chronicle**, **Gallery** and **Memories**. Select a contact’s avatar in a conversation to open **Memories → People & impressions**. Chat messages remain social requests. Pause or resume thinking in **Manage → Overview** ([ADR-0003](adr/0003-separate-runtime-control-from-social-requests.md)).
- **Memories → Habits & practices** separates personal habits from shared practices the digital life has observed. Select a conversation to see its entries alongside global ones. Expand an entry and choose **View in life chronicle** to see when it formed or changed. Find impressions under **People & impressions** and restore retired entries under **All memories → Historical**.
- **Apps** opens **Quick launch** for running apps with views. Use **Apps & accounts** to add instances, configure accounts and set permissions. Open **App marketplace** to browse, install, update or uninstall packages.
- **Manage → Overview** provides service controls, the autonomous life switch, alerts, usage and backup tools. Open **Logs & trace** for live diagnostics and recorded events.
- **Manage** groups Models & keys, Persona & prompt, and Configuration. Set or replace a key beside the primary model. Search configuration by label or field name. Durations accept milliseconds, seconds, minutes or hours and are stored in milliseconds. Apply raw JSON to the draft before reviewing and saving. If the file changes elsewhere, keep your draft for comparison or discard it and load the latest file.
- **Maintenance → Usage & cost** shows today's usage in the configured time zone, 24-hour, 7-day and 30-day trends and optional rates in `data/webui/pricing.json`. Open **Backup & restore** to create a Life Snapshot v2 hot backup, inspect its app data and package inventory, or restore a snapshot offline.
- **Health & evaluation** lists app health, kernel tasks and unconfirmed actions. You can cancel an active thought, review or compaction. Evaluation history and replay drafts live in `data/webui/eval-history.json` and `data/webui/replay-drafts.json`.
- In **Health & evaluation → Evaluation & history**, choose the main or review cases. **Choose model & settings** lets you try another model from a saved provider, ChatGPT plan or DeepSeek account and adjust its thinking level. The selection stays in effect across suites until you choose **Use default** or leave the page. It never changes the saved model assignments. The selected service receives real model requests for simulated chats.
- **Appearance** at the top right offers five themes (Persimmon by default, Moonlit, Dusk, Sky and Maple), six accent presets, custom HEX colors and light, dark or system modes. Preferences apply immediately and stay in this browser. On narrow screens, select **Manage** to reach the top-left administration menu. You can collapse **Manage** and **Maintenance**. This browser remembers your choice and always opens the group containing the current page. Main sections and tabs support refresh and browser history.
- **Saving:** every save checks the configuration the way the daemon loads it, refuses a file changed elsewhere since the page read it, and keeps earlier configuration, persona, and behavior preference versions under `data/webui/history`. Credentials have no value history; only the names, times, and kinds of the latest 100 changes are recorded in the credential file. Use **Hot-reload** under **Apps → Apps & accounts** to apply settings for supported apps. Other apps (`qq-bot`, `telegram`, `discord`) and core settings take effect when the daemon restarts. The page reports running app versions, pending edits and reload results. Review the impact on working context before saving.
- **Behavior** lets you preview the assembled prompt with known secrets masked. The first save normally creates `system-policy.md` beside the configuration. An existing file with that name is left alone. Restoring defaults keeps the previous file on disk.
- **Restarts:** set `webui.service` to the daemon's systemd user unit, such as `qiuyue-digital-life.service`, to start, stop, and restart it from the page. A restart can wait until no thought or memory review is under way.
- Under **Overview → Logs & trace**, select **View raw log** to see up to 300 recent log lines and 80 trace entries with sensitive fields masked. The desktop app writes daemon output to `runtime.log` beside the database. If you start the daemon yourself, use `npm start -- run --config config.json >> data/runtime.log 2>&1` or an equivalent redirect in the service unit. Trace entries come from the database and remain available even when the log file is empty.
- **Credentials:** the page automatically discovers credential keys across core models, embedding, WebUI, and every configured app instance (`tokenEnv`, `traits.account.defaultTokenEnv`, and `credential: true` schema fields). It shows masked values and their sources, refuses edits to externally injected values, and saves new values only to `credentialsFile`. Connection tests read the latest files with the same precedence as the daemon. Reload affected hot-reloadable apps to apply updated credentials; restart-required apps and core consumers require a daemon restart, and changing the login token requires a management-page restart.
- **Providers:** the page keeps provider endpoints in `data/webui/providers.json`; choosing one copies its address, API, and key variable into the selected thinking/review/compaction model, `embedding`, or `apps.drawing`. The daemon reads only `config.json`.

### Private chat

Open the pinned Local Chat thread in **Conversations**. It uses the first enabled Local Chat instance and its default sender. **Mini Chat** in the tray and linked browsers use the same identity. They show up to 200 recent visible messages and support text, images, drawings and voice playback. You can leave messages while paused. Only saved history is available offline.

- Enable **Private message alerts** under **Desk companion and alerts** in the main window or **Message alerts** in supported browsers. Only new replies in the primary private chat trigger alerts. Alerts omit names and message text. Enable them again after reopening the page.
- **Gallery → Shared works** shows drawings confirmed as shared in that chat. Select a work to see the photos, earlier drawings and messages it refers to. Up to 24 works appear, each with up to 12 entries. Missing or unverifiable sources are omitted.
- Open **Life chronicle → Past seven days** to review recent activity, catch up on highlights or generate a share card.

#### Connect another browser you own

A linked browser can read your primary private chat and shared works and send messages as you. Only connect devices you control.

1. In **Apps → Apps & accounts**, select **Link browser** on the primary Local Chat card. Name the device and create a one-time code. It expires after five minutes. A new code replaces the previous one.
2. Open `/chat` in a separate browser profile without operator access and enter the code. The service listens locally by default. For a second machine, use a secure tunnel and the forwarded address. Keep the workbench off the public internet.
3. Disconnect in the chat window or revoke access under **Linked browsers**. Up to eight browsers can connect for up to 24 hours. Restarting the management service or restoring a snapshot clears access. Reconnect after a change of primary chat or identity. Signing into the management page separately grants operator privileges in that browser.

#### Set up group participation

In **Apps → Apps & accounts**, select **Group participation** on a chat account’s row to see its conversations. To see conversations across accounts or set a rule before connecting an account, select **Group participation** at the top of **Apps** or under **Configuration → Conversation policies**.

Select a recent group, channel or thread, or enter the canonical reference provided by the App. The illustrated chat stays local. Review the rule, confirm the save and follow the activation instructions before joining the group through its platform. All modes receive and store messages, and the selected model may process them remotely. **Wake when addressed** still permits spontaneous speech. **Observe only** blocks outgoing social actions. See [conversation policies](#conversation-policies-policies).

### Model pricing

Open **Usage & cost → Pricing rates** and select **Fill missing rates** for the selected time window or **Fetch rate** for one model. The WebUI checks the configured provider’s `/models` listing for OpenRouter `pricing` or LiteLLM `model_info` token rates. If no usable price is available, it downloads the [OpenRouter catalog](https://openrouter.ai/docs/guides/overview/models) without credentials and matches model IDs locally.

These USD base rates may differ from your bill. If a quote omits a cache read or write rate, the editor fills in 0 for that rate. You can edit it manually. The editor asks before replacing existing rates. Review the amounts per million tokens and select **Save rates** to update local estimates. Enter other currencies manually.

## Gallery

Open **Gallery** in the top bar to browse generated images with search, dates, origins, tags, favorites, archives, downloads and deletion. Successful generation saves the original and provenance regardless of sharing outcomes. The default-on built-in `gallery` app inherits `apps.drawing.settings.dir` (falling back to `data/drawings`, or an explicit `apps.gallery.settings.dir`) and continues working even when `apps.drawing` is disabled. The model uses `search_drawings`, `view_drawing` and `update_drawing` (including `reference: true` to mark reusable character-sheet or style anchors), then reuses the permanent `drawing:<uuid>` through any installed app tool that accepts image or media references (such as chat attachments, feed posts, or stickers). Prompts remain separate from observed descriptions. Semantic search reuses the embedding source and falls back to keywords if unavailable.

The catalog is the source of gallery entries. Startup recovers tracked, interrupted generations and deletions; it does not import old events or unregistered image files. Existing catalog entries and originals remain available. Archiving is reversible; explicit deletion permanently removes the original, thumbnail and search index, retaining a historical deletion marker. Browsing and downloading work with the daemon stopped; edits require the running daemon and `gallery` app. `apps.gallery: false` disables tools and indexing without deleting works. Built-in source changes require one rebuild/restart; subsequent switch or setting changes use `apps reload gallery`.

<a id="forgetting-a-source-used-for-drawing"></a>

### Cleanup from earlier releases

Upgrades preserve deletion markers and resume outstanding cleanup authorized on older releases. Check `npm start -- health` for pending work. Start or reload the owning App. For moved or replaced Gallery files, restore the originals and check directory permissions, then restart or run `npm start -- status` offline to retry. Affected backups and pre-restore safety backups remain blocked while old work is pending. Memory changes create no new cleanup jobs.

## Apps and migration

All pre-installed system apps and installed packages live under four top-level keys in `config.json`: `appsDirectory` (default `"apps"`), `appsDataDirectory` (default `"data/apps"`), `appReloadTimeoutMs` (default `120000`), and `apps`.

- **Pre-installed system apps (`src/apps/`, 5 singletons):** `drawing`, `gallery`, `web-reader`, `web-search`, and `workspace` ([ADR-0033](adr/0033-move-all-chat-apps-to-packages.md), [ADR-0034](adr/0034-digital-life-operating-system-architecture.md)).
- **Installable app packages (`packages/`, 11 first-party packages):** Chat platforms (`local-chat`, `discord`, `telegram`, `qq-bot`), Life & Media apps (`bilibili`, `xiaohongshu`, `rss`, `youtube`, `music`, `voice-tts`), and governed MCP bridge (`mcp-bridge`). Manage packages via `apps install|upgrade|remove|packages` (or `npm run app:install -- <id...>`; use `--list` to inspect all packages and `--dir <path>` for a custom `appsDirectory`).
- **Package guides:** Setup, permissions, and media details live in [`packages/local-chat/README.md`](../packages/local-chat/README.md), [`packages/discord/README.md`](../packages/discord/README.md), [`packages/telegram/README.md`](../packages/telegram/README.md), [`packages/qq-bot/README.md`](../packages/qq-bot/README.md), and [`packages/mcp-bridge/README.md`](../packages/mcp-bridge/README.md) (all first-party packages are MIT-licensed with zero external runtime dependencies; third-party apps such as standalone `qiuyue-app-snowluma` are installed externally via `apps install` — see [ADR-0035](adr/0035-remove-snowluma-and-add-official-qq-bot.md) and [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)).
- **Offline migration:** Existing installations using legacy `adapters`, `plugins`, `extensions`, `web`, `drawing`, or `snowluma` top-level keys must stop the daemon and WebUI, install whichever first-party chat packages (`discord`, `telegram`) the legacy config references into `apps/` (and for legacy `snowluma` configs, build standalone `qiuyue-app-snowluma` and install its `dist/` via `apps install`), preview with `npm run dev -- apps migrate --dry-run --config config.json`, and run `npm run dev -- apps migrate --config config.json` before starting the new version (creating `0600` backups and preserving SQLite history).

See [Apps](apps.md) for full configuration, tool naming, permissions, SDK v3 authoring, and [offline migration](apps.md#offline-migration); see [Online life](online-life.md) for Bilibili, Xiaohongshu, RSS, YouTube, Music, Voice TTS, and built-in multi-provider web search details.
