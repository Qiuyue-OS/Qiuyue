# Digital Life Operating System architecture (Qiuyue OS)

## Status

Accepted. Amends [ADR-0031](0031-unify-adapters-and-plugins-as-apps.md) (expanding `AppCategory` from 4 to 8 values and adding optional `provides`, `requires`, `permissions`, and `views` manifest fields) and [ADR-0033](0033-move-all-chat-apps-to-packages.md) (expanding the built-in platform-neutral singleton apps in `src/apps/` from 4 to 5 by adding `workspace`). Builds on [ADR-0001](0001-one-agent-across-group-environments.md), [ADR-0002](0002-single-attention-with-continuous-perception.md), [ADR-0003](0003-separate-runtime-control-from-social-requests.md), [ADR-0008](0008-preserve-unknown-action-outcomes.md), [ADR-0020](0020-a-management-page-apart-from-the-daemon.md), and [ADR-0030](0030-conversation-action-policies-and-ignored-actors.md).

Note of 2027-01-01: [ADR-0035](0035-remove-snowluma-and-add-official-qq-bot.md) and [ADR-0042](0042-revise-and-retire-memories-without-erasing-history.md) also amend this record. The app lists below are those of the time of the decision: `snowluma` has left the repository, and `qq-bot`, `rss` and `youtube` have joined `packages/`.

## Context

Earlier architecture decisions progressively decoupled Qiuyue from its initial QQ-only chatbot origins:

- [ADR-0001](0001-one-agent-across-group-environments.md) through [ADR-0009](0009-embedded-pi-with-local-state-and-cli.md) established one unified acting subject with continuous perception, evidence-backed long-term memory, persisted working context, administrative/social separation, and unknown-outcome preservation.
- [ADR-0020](0020-a-management-page-apart-from-the-daemon.md) and [ADR-0030](0030-conversation-action-policies-and-ignored-actors.md) added an isolated management plane and operator conversation policies without muting perception.
- [ADR-0031](0031-unify-adapters-and-plugins-as-apps.md) retired the adapter/plugin split behind a single zero-privilege-gap **App SDK v3** (`apiVersion: 3`) contract, and [ADR-0033](0033-move-all-chat-apps-to-packages.md) moved all chat platform apps (`discord`, `telegram`, `snowluma`) symmetrically into `packages/`, leaving only 4 platform-neutral singleton apps in `src/apps/`.

At this point, the system is no longer a chat-platform bot framework or a single hardcoded character service. However, four architectural gaps remained:

1. **OS vs. resident conflation:** Documentation, UI chrome, and prompts still conflated "Qiuyue" (the runtime platform) with the resident digital life configured by the operator's `persona.md`, and residual platform-specific hints lingered in platform-neutral core prompts and tools.
2. **No explicit three-layer boundary:** Core runtime responsibilities, user-space apps, and local management surfaces had evolved organically without one unifying operating-system contract naming what belongs in the kernel versus user space versus the control plane.
3. **Incomplete portability and package lifecycle:** Hot backups did not capture per-instance app data (`appsDataDirectory`) or an offline inventory of installed apps with verified offline restoration, and external app installation lacked provenance tracking, integrity checks, upgrades, and safe non-destructive removal.
4. **No explicit roadmap boundary for next-stage OS primitives:** Future user-space capabilities (declarative cross-app capability protocols, least-privilege manifest permissions, optional first-party local chat without an external platform, MCP bridges, and declarative WebUI views) need a coherent architectural home without compromising existing invariants or prematurely claiming unimplemented capabilities as shipped.

## Decision

We formalize Qiuyue as a **Digital Life Operating System (`Qiuyue OS`)** structured into three explicit layers, with a clear distinction between the operating system and the digital life running on it.

### 1. Qiuyue OS vs. the Resident Digital Life

- **Qiuyue OS (the Operating System)** is the local runtime platform that provides identity continuity, memory, cognitive scheduling, context continuity, action safety, App hosting, and operator control. It is strictly platform-neutral and character-neutral.
- **The Resident / Agent (the Digital Life)** is the sole acting subject hosted on the OS, defined by the operator's `persona.md` and optional display identity (`identity.name`), developing its own habits, practices, impressions, pursuits, and long-term memories through experience ([ADR-0012](0012-self-maintained-development-alongside-the-operator-persona.md), [Glossary](../../GLOSSARY.md)).
- **One Kernel Instance, One Unified Agent ([ADR-0001](0001-one-agent-across-group-environments.md)):** One Qiuyue OS kernel instance hosts exactly one unified Agent with one persona, one memory store, one primary attention stream, and one continuing state across all connected Apps and external worlds. Multi-life deployments run as **separate isolated OS profiles/instances** (distinct `config.json`, `persona.md`, SQLite database, `appsDataDirectory`, and control socket)—never by multiplexing multiple Agents inside a single shared kernel database.

### 2. Three-Layer Operating System Architecture

```mermaid
flowchart LR
  subgraph Apps["App Layer (User Space)"]
    SYS["System Singletons (src/apps/): drawing · gallery · web-reader · web-search · workspace"]
    PKG["Installed Packages (apps/): chat · social · creative · utility · bridge · workspace · sense · embodiment"]
  end

  subgraph Kernel["Digital Life Kernel"]
    ID["Unified Identity & Person Links"]
    MEM["Evidence-Backed Memory & Recall"]
    SCHED["Single-Attention Scheduler & Task Inspector"]
    CTX["Working Context & Multi-Model Routing"]
    ACT["Action Ledger (ADR-0008), Quotas & Policies (ADR-0030)"]
    SNAP["Life Snapshot v2 Backup & Restore"]
  end

  subgraph Shell["Management Shell (Control Plane)"]
    UI["Process-Isolated WebUI (ADR-0020) · Live TUI · Local Control CLI"]
  end

  Apps <-->|"App SDK v3 (Capabilities, Permissions, Events, Media, Actions)"| Kernel
  Shell -->|"Control Socket, Declarative Views & Read-Only DB (ADR-0003)"| Kernel
```

#### Layer 1 — Digital Life Kernel (`src/` core runtime)

The kernel owns the persistent cognitive and safety invariants of the digital life and contains **zero** chat-platform-specific SDKs, branches, or character hardcoding:

- **Unified single-subject identity & cross-platform person links:** Canonical platform accounts and conversations preserve one Agent across environments ([ADR-0001](0001-one-agent-across-group-environments.md)). The Agent and operator can both maintain reversible `person_links` between a contact's accounts.
- **Evidence-backed memory & recall:** SQLite-backed experience records, traceable provenance chains, semantic + lexical spontaneous and deliberate recall, independent memory review and revisit consolidation ([ADR-0006](0006-experience-understanding-and-continuing-state.md), [ADR-0009](0009-embedded-pi-with-local-state-and-cli.md), [ADR-0027](0027-go-back-over-old-experiences-with-the-record-beside-them.md)), and [fading](0041-fade-and-reinforce-memories.md) with [history-preserving memory management](0042-revise-and-retire-memories-without-erasing-history.md).
- **Single-attention cognitive scheduler:** Continuous non-blocking event perception, debouncing, engaged-conversation preemption and boundary steering, self-directed wake-ups, free-time wakes, and rest with optional conditional watch cues ([ADR-0002](0002-single-attention-with-continuous-perception.md), [ADR-0014](0014-pursuits-and-a-life-wake-that-sees-its-own-days.md), [ADR-0015](0015-offer-free-time-when-chats-go-quiet-and-let-rest-be-chosen.md), [ADR-0016](0016-hold-group-chat-while-resting.md)).
- **Working-context continuity & multi-model routing:** Persisted working context across restarts and model handoffs, background prefix compaction, independent model assignments for primary thinking, memory review, and compaction, native multimodal perception, and deferred on-demand tool loading ([ADR-0004](0004-persist-continuity-beyond-model-context.md), [ADR-0023](0023-load-seldom-used-tools-on-demand.md), [ADR-0024](0024-keep-what-happened-in-the-working-context.md), [ADR-0029](0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)).
- **Action ledger & unknown-outcome guarantees:** Shared hourly budgets, deduplication, and strict `success` / `failed` / `unknown` outcome preservation so timeouts, cancellations, or restarts never trigger blind retries of external actions ([ADR-0008](0008-preserve-unknown-action-outcomes.md)).
- **Operator conversation policies:** Per-conversation `normal`, `addressed-only`, and `observe-only` boundaries plus `ignoredActors`, enforcing dispatch and outgoing-action limits (including cross-app capability invocations) while keeping unified event perception intact ([ADR-0030](0030-conversation-action-policies-and-ignored-actors.md)).
- **Kernel task inspection, app telemetry, and embodiment stream:** Structured inspection and cancellation of active kernel tasks (`thought`, `review`, `compaction`), per-App background/periodic job tracking (`apps jobs`), per-instance health reporting in `health`, kernel-managed persistent quotas (`ctx.quota`), and normalized embodiment lifecycle telemetry (`idle` | `thinking` | `acting` | `resting` | `paused` | `reviewing`) over the live monitor stream.
- **Life Snapshot backup & restore:** Consistent, integrity-verified snapshots (Snapshot v2) of the digital life's full local state—SQLite life database (`VACUUM INTO`), configuration, persona, custom system prompt, gallery drawings, per-instance app data (`appsDataDirectory`, including WAL-safe SQLite backups), and a static inventory of installed apps—strictly excluding `credentialsFile` and secret values, paired with lease-checked offline inspection (`backup inspect`) and restoration (`restore`).

#### Layer 2 — App Layer (User Space)

Everything that connects the digital life to external worlds or provides domain capabilities lives in user space above the kernel across eight `AppCategory` values (`chat`, `social`, `creative`, `utility`, `embodiment`, `sense`, `workspace`, `bridge`):

- **Uniform zero-privilege-gap App SDK v3 contract ([ADR-0031](0031-unify-adapters-and-plugins-as-apps.md), [ADR-0033](0033-move-all-chat-apps-to-packages.md)):** The 5 platform-neutral pre-installed system singletons (`drawing`, `gallery`, `web-reader`, `web-search`, and `workspace` in `src/apps/`) and all operator-installed external packages (`packages/` → `apps/`, including chat apps `discord`, `telegram`, `snowluma`, `local-chat`, online-life/media apps `bilibili`, `xiaohongshu`, `music`, `voice-tts`, governed bridge `mcp-bridge`, and custom third-party apps) implement the exact same static manifest (`app.json`, `apiVersion: 3`), optional `catalog.json`, and `AppDefinition` contract with no privilege distinction.
- **Strict per-instance isolation:** Multi-instance apps enforce `<instanceId>__<op>` tool namespacing, global `${platform}:${accountId}` uniqueness, isolated SQLite storage (`app:<instanceId>:*`), isolated data directories (`data/apps/<instanceId>/`), per-instance credentials (`tokenEnv`, or `tokenOptional: true` for credential-free local apps), per-instance `tools.allow`/`tools.deny` permissions, and between-thought hot reload for `traits.reload: "hot"` apps ([ADR-0021](0021-reload-scoped-plugins-between-thoughts.md)).
- **Declarative capability protocols (`provides`/`requires`):** Apps declare standard capability IDs in `app.json`, register handlers via `ctx.capability(...)`, and discover/invoke peer capabilities via `call.apps.providers(...)` and `call.apps.invokeCapability(...)` (for example `messaging.sendText`, `messaging.sendLink`, `messaging.sendMedia`, and `messaging.sendVoice` across all four chat apps), enforcing `permissions.peerCapabilities`, [ADR-0030](0030-conversation-action-policies-and-ignored-actors.md) policies before dispatch, and the shared [ADR-0008](0008-preserve-unknown-action-outcomes.md) action ledger.
- **Least-privilege manifest `permissions`:** Optional static permission declarations in `app.json` (`network`, `history`, `peerCapabilities`, `credentials`) are checked by offline `validate` during static manifest, schema, and credential validation (while WebUI displays capability and permission badges without executing app code) and enforced at runtime on `ctx.http`, `ctx.history`, `call.apps.invokeCapability`, and `ctx.credential` (omitting `permissions` preserves backward-compatible behavior).
- **Declarative read-only WebUI `views`:** Apps declare static `views` (`list` | `grid` | `audio` | `cards`) bound to read-only `ctx.manage('view', ...)` handlers so the management shell renders app content safely without ever executing external app code in the WebUI process.
- **Package management:** Multi-source installation (`apps install` from first-party package IDs, local directories, `.tgz`/`.tar.gz` archives, or Git URLs, alongside `npm run app:install`), static manifest/catalog validation prior to installation, `.qiuyue-apps.lock.json` provenance and SHA-256 integrity verification (`apps packages`), upgrades (`apps upgrade`), and non-destructive uninstallation (`apps remove`) that deletes only package code under `apps/<appId>/` while preserving `data/apps/<instanceId>/` and SQLite history.

#### Layer 3 — Management Shell (Control Plane)

All operator control lives in a dedicated local control plane strictly separated from social requests ([ADR-0003](0003-separate-runtime-control-from-social-requests.md)):

- **Process-isolated WebUI ([ADR-0020](0020-a-management-page-apart-from-the-daemon.md)):** Runs apart from the daemon, stays available across daemon restarts or config errors, inspects only static `app.json` and `catalog.json` files (never importing or executing external app code), never writes `life.sqlite` directly, and talks to the daemon strictly over the local control socket and read-only DB views. Renders capability/permission badges, declarative read-only App views (`GET /api/apps/:instanceId/view/:viewId`), an explicit ADR-0003 social bridge for `local-chat` (`POST /api/apps/:instanceId/local-chat`), the Kernel Tasks & App Health diagnostics panels (`GET /api/tasks`, `POST /api/tasks/cancel`, `GET /api/health`), Life Snapshot v2 backup summaries, and live embodiment phase badges.
- **Live TUI:** Conversation-first live terminal workbench that attaches to and detaches from the daemon without stopping it.
- **Local control-socket CLI:** Scriptable administrative commands (`validate`, `run`, `status`, `logs`, `health`, `tasks`, `backup`, `backup inspect`, `restore`, `apps install|upgrade|remove|packages|list|status|jobs|reload|migrate`, `pause`/`resume`, `life`, `memory`, `person`, `models`, `replay`) enforcing the same control boundary and credential separation.

### 3. Phased Evolution (Waves 1–3 Implemented)

Qiuyue OS rolled out incrementally across three waves without breaking existing installations:

- **Wave 1 — OS Foundations:**
  - Formalized Qiuyue OS architecture (ADR-0034), glossary definitions (`Kernel`, `Life Snapshot`, refined `Operator` and `App`), and aligned English/Chinese documentation.
  - Decoupled OS branding (`Qiuyue OS`) from the resident digital life's display name (`identity.name`) across configuration, WebUI, and TUI, and removed residual platform-specific hints from core prompts and tools.
  - Upgraded backups to **Life Snapshot v2** (`appsDataDirectory` WAL-safe backup, static `installedApps` inventory, strict `credentialsFile` exclusion) with offline `backup inspect` and `restore --dry-run/--yes`.
  - Shipped the **App Package Manager** (`src/app-pkg.ts`, `.qiuyue-apps.lock.json` provenance and SHA-256 integrity checks, CLI `apps install|upgrade|remove|packages`, preserving `npm run app:install` compatibility).
- **Wave 2 — Kernel & App Layer OS Primitives:**
  - Extended `app.json` and App SDK v3 with 8 `AppCategory` values, declarative capability protocols (`provides`/`requires`, `ctx.capability`, `call.apps.providers`, `call.apps.invokeCapability`), least-privilege `permissions` enforcement, kernel-managed `ctx.quota`, and static declarative WebUI `views`.
  - Migrated first-party chat apps (`discord`, `telegram`, `snowluma`) to provide `messaging.*` capabilities and online-life/media apps (`bilibili`, `xiaohongshu`, `music`, `voice-tts`) to consume them and expose read-only `manage('view')` views.
  - Added kernel task inspection and cancellation (`tasks`, `tasks cancel`), per-App background job inspection (`apps jobs`), live app health in `health`, and the normalized embodiment phase stream on `Monitor`.
  - Added the 5th pre-installed platform-neutral built-in singleton app: **`workspace`** (Personal Workspace for isolated Markdown/text/JSON/CSV notes, drafts, and pursuit files).
- **Wave 3 — User-Space Ecosystem & WebUI OS Shell:**
  - Added the first-party **`local-chat`** App package (`packages/local-chat/`) for credential-free local social conversations strictly obeying [ADR-0003](0003-separate-runtime-control-from-social-requests.md).
  - Added the governed **`mcp-bridge`** App package (`packages/mcp-bridge/`) wrapping Streamable HTTP and shell-free stdio MCP JSON-RPC 2.0 servers under SSRF/redirect guards, `permissions.history: "none"`, `ctx.quota`, operator-declared `readOnlyTools` by default (rather than trusting remote `readOnlyHint` annotations by default), and [ADR-0008](0008-preserve-unknown-action-outcomes.md) action-ledger semantics.
  - Upgraded the standalone WebUI Management Shell with 8-category filtering, capability/permission badges, declarative App view modals, the `local-chat` social composer, Kernel Tasks / App Health cards, Life Snapshot v2 backup summaries, and live embodiment phase telemetry.

User-facing guides (`README*.md`, `docs/usage*.md`, `docs/apps*.md`, `docs/online-life*.md`) remain strictly aligned with shipped behavior.

## Preserved Architectural Invariants

- **Single unified subject ([ADR-0001](0001-one-agent-across-group-environments.md)):** One OS instance hosts one unified Agent across all connected Apps.
- **Control vs. social boundary ([ADR-0003](0003-separate-runtime-control-from-social-requests.md)):** Administrative control stays inside the local Management Shell. Ordinary chat messages (including from the operator) remain social requests. Preserve pause semantics and let operators manage memories while retaining their evidence and history ([ADR-0042](0042-revise-and-retire-memories-without-erasing-history.md)).
- **App data ownership:** Each App manages its own files and caches. Memory changes never request cross-App erasure or block Life Snapshots. Honor outstanding legacy cleanup during migration as specified in [ADR-0042](0042-revise-and-retire-memories-without-erasing-history.md).
- **Unknown action outcomes ([ADR-0008](0008-preserve-unknown-action-outcomes.md)):** Timeouts, cancellations, or restarts never imply action failure and never trigger blind retries.
- **Offline-safe management plane ([ADR-0020](0020-a-management-page-apart-from-the-daemon.md)):** `webui`, offline `validate`, snapshot inventory scans, and package manifest inspection read static JSON only and never import or execute untrusted external app code; credentials never enter backups, lockfiles, or action receipts.
- **Platform-neutral kernel ([ADR-0033](0033-move-all-chat-apps-to-packages.md)):** Core code, prompts, and tests remain free of chat-platform-specific SDKs, branches, and character hardcoding.

## Consequences

Recognition is a revisable social judgment. Requiring operator confirmation for every link would interrupt ordinary conversations. The main Agent can therefore use `link_person` for two observed actors and `unlink_person` to correct a mistake. The operator retains the CLI and WebUI controls. Administrative changes interrupt the current thought, while the Agent's own changes refresh recall within it ([ADR-0003](0003-separate-runtime-control-from-social-requests.md)).

Only lookup follows the connected accounts. Each memory keeps its original scope, sources and sharing context. The runtime shows direct edges relevant to current speakers. The Agent's reason can quote a private memory missing from its citations, so it stays transient. The edge and change trace retain only the origin and validated source IDs as evidence. Weakening, retiring or revising a memory leaves the link and its audit history intact. Use `unlink_person` or the management interface to change the association.

- **Clear contributor contract:** Kernel PRs can be reviewed against explicit platform-neutrality and OS-layering rules, while platform and capability integrations evolve cleanly in `packages/` under App SDK v3.
- **Clean operator mental model:** Operators distinguish administering **Qiuyue OS** (models, policies, installed Apps, Life Snapshots) from curating the **resident digital life** (`persona.md`, `identity.name`, memories, gallery), and know that hosting multiple digital lives means running separate isolated OS instances.
- **Honest incremental rollout:** Separating Waves 1–3 foundations into clean vertical milestones kept existing installations unbroken while bringing Qiuyue OS from core neutrality to a full user-space ecosystem and declarative management shell.

### Revision of 2026-12-26 · Portable policy and offline restore

Snapshot v2 adds a single optional `system-policy/<filename>` entry with `policySha256` for installations that configure `systemPolicyFile`. It is required whenever the backed-up configuration refers to that policy, including when a complete prompt takes precedence. Restoring an older snapshot with a missing policy would produce a configuration that cannot load or accidentally adopt an unrelated local policy. Inspection therefore refuses that combination before replacement. Existing v1 and v2 snapshots without a policy keep their previous meaning.

The Management Shell requests verification and offline restore from a separate process using the same snapshot engine and locks as the CLI ([ADR-0020](0020-a-management-page-apart-from-the-daemon.md)). No external App code runs in either the management page or the snapshot process.

### Revision of 2027-01-01 · One composer route

The Local Chat social bridge is the composer route, `POST /api/apps/:instanceId/composer`, as for every App that declares a composer. The `local-chat` POST aliases and the stand-in for manifests without `contributes.composer` have been removed.
