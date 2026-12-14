# Digital Life Operating System architecture (Qiuyue OS)

## Status

Accepted. Builds on [ADR-0001](0001-one-agent-across-group-environments.md), [ADR-0002](0002-single-attention-with-continuous-perception.md), [ADR-0003](0003-separate-runtime-control-from-social-requests.md), [ADR-0008](0008-preserve-unknown-action-outcomes.md), [ADR-0020](0020-a-management-page-apart-from-the-daemon.md), [ADR-0030](0030-conversation-action-policies-and-ignored-actors.md), [ADR-0031](0031-unify-adapters-and-plugins-as-apps.md), and [ADR-0033](0033-move-all-chat-apps-to-packages.md).

## Context

Earlier architecture decisions progressively decoupled Qiuyue from its initial QQ-only chatbot origins:

- [ADR-0001](0001-one-agent-across-group-environments.md) through [ADR-0009](0009-embedded-pi-with-local-state-and-cli.md) established one unified acting subject with continuous perception, evidence-backed long-term memory, persisted working context, administrative/social separation, and unknown-outcome preservation.
- [ADR-0020](0020-a-management-page-apart-from-the-daemon.md) and [ADR-0030](0030-conversation-action-policies-and-ignored-actors.md) added an isolated management plane and operator conversation policies without muting perception.
- [ADR-0031](0031-unify-adapters-and-plugins-as-apps.md) retired the adapter/plugin split behind a single zero-privilege-gap **App SDK v3** (`apiVersion: 3`) contract, and [ADR-0033](0033-move-all-chat-apps-to-packages.md) moved all chat platform apps (`discord`, `telegram`, `snowluma`) symmetrically into `packages/`, leaving only 4 platform-neutral singleton apps in `src/apps/`.

At this point, the system is no longer a chat-platform bot framework or a single hardcoded character service. However, four architectural gaps remained:

1. **OS vs. resident conflation:** Documentation, UI chrome, and prompts still conflated "Qiuyue" (the runtime platform) with the resident digital life configured by the operator's `persona.md`, and residual platform-specific hints lingered in platform-neutral core prompts and tools.
2. **No explicit three-layer boundary:** Core runtime responsibilities, user-space apps, and local management surfaces had evolved organically without one unifying operating-system contract naming what belongs in the kernel versus user space versus the control plane.
3. **Incomplete portability and package lifecycle:** Hot backups did not capture per-instance app data (`appsDataDirectory`) or an offline inventory of installed apps with verified offline restoration, and external app installation lacked provenance tracking, integrity checks, upgrades, and safe non-destructive removal.
4. **No explicit roadmap boundary for next-stage OS primitives:** Future user-space capabilities (declarative cross-app capability protocols, least-privilege manifest permissions, local-first chat without an external platform, MCP bridges, and declarative WebUI views) need a coherent architectural home without compromising existing invariants or prematurely claiming unimplemented capabilities as shipped.

## Decision

We formalize Qiuyue as a **local-first Digital Life Operating System (`Qiuyue OS`)** structured into three explicit layers, with a clear distinction between the operating system and the digital life running on it.

### 1. Qiuyue OS vs. the Resident Digital Life

- **Qiuyue OS (the Operating System)** is the local-first runtime platform that provides identity continuity, memory, cognitive scheduling, context continuity, action safety, App hosting, and operator control. It is strictly platform-neutral and character-neutral.
- **The Resident / Agent (the Digital Life)** is the sole acting subject hosted on the OS, defined by the operator's `persona.md` and optional display identity (`identity.name`), developing its own habits, practices, impressions, pursuits, and long-term memories through experience ([ADR-0012](0012-self-maintained-development-alongside-the-operator-persona.md), [Glossary](../../GLOSSARY.md)).
- **One Kernel Instance, One Unified Agent ([ADR-0001](0001-one-agent-across-group-environments.md)):** One Qiuyue OS kernel instance hosts exactly one unified Agent with one persona, one memory store, one primary attention stream, and one continuing state across all connected Apps and external worlds. Multi-life deployments run as **separate isolated OS profiles/instances** (distinct `config.json`, `persona.md`, SQLite database, `appsDataDirectory`, and control socket)—never by multiplexing multiple Agents inside a single shared kernel database.

### 2. Three-Layer Operating System Architecture

```mermaid
flowchart LR
  subgraph Apps["App Layer (User Space)"]
    SYS["System Singletons (src/apps/): drawing · gallery · web-reader · web-search"]
    PKG["Installed Packages (apps/): chat · social · creative · utility"]
  end

  subgraph Kernel["Digital Life Kernel"]
    ID["Unified Identity & Person Links"]
    MEM["Evidence-Backed Memory & Recall"]
    SCHED["Single-Attention Cognitive Scheduler"]
    CTX["Working Context & Multi-Model Routing"]
    ACT["Action Ledger (ADR-0008) & Policies (ADR-0030)"]
    SNAP["Life Snapshot Backup & Restore"]
  end

  subgraph Shell["Management Shell (Control Plane)"]
    UI["Process-Isolated WebUI (ADR-0020) · Live TUI · Local Control CLI"]
  end

  Apps <-->|"App SDK v3 (Events, Media, Tools, Actions)"| Kernel
  Shell -->|"Control Socket & Read-Only Views (ADR-0003)"| Kernel
```

#### Layer 1 — Digital Life Kernel (`src/` core runtime)

The kernel owns the persistent cognitive and safety invariants of the digital life and contains **zero** chat-platform-specific SDKs, branches, or character hardcoding:

- **Unified single-subject identity & cross-platform person links:** Canonical string-based platform accounts, conversations, and operator-confirmed `person_links` preserve a single unified Agent across every connected environment ([ADR-0001](0001-one-agent-across-group-environments.md)).
- **Evidence-backed memory & recall:** SQLite-backed experience records, traceable provenance chains, semantic + lexical spontaneous and deliberate recall, independent memory review and revisit consolidation ([ADR-0006](0006-experience-understanding-and-continuing-state.md), [ADR-0009](0009-embedded-pi-with-local-state-and-cli.md), [ADR-0027](0027-go-back-over-old-experiences-with-the-record-beside-them.md)), and provenance-aware deletion that cleans dependent indexes, summaries, and understanding ([ADR-0003](0003-separate-runtime-control-from-social-requests.md)).
- **Single-attention cognitive scheduler:** Continuous non-blocking event perception, debouncing, engaged-conversation preemption and boundary steering, self-directed wake-ups, free-time wakes, and rest with optional conditional watch cues ([ADR-0002](0002-single-attention-with-continuous-perception.md), [ADR-0014](0014-pursuits-and-a-life-wake-that-sees-its-own-days.md), [ADR-0015](0015-offer-free-time-when-chats-go-quiet-and-let-rest-be-chosen.md), [ADR-0016](0016-hold-group-chat-while-resting.md)).
- **Working-context continuity & multi-model routing:** Persisted working context across restarts and model handoffs, background prefix compaction, independent model assignments for primary thinking, memory review, and compaction, native multimodal perception, and deferred on-demand tool loading ([ADR-0004](0004-persist-continuity-beyond-model-context.md), [ADR-0023](0023-load-seldom-used-tools-on-demand.md), [ADR-0024](0024-keep-what-happened-in-the-working-context.md), [ADR-0029](0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)).
- **Action ledger & unknown-outcome guarantees:** Shared hourly budgets, deduplication, and strict `success` / `failed` / `unknown` outcome preservation so timeouts, cancellations, or restarts never trigger blind retries of external actions ([ADR-0008](0008-preserve-unknown-action-outcomes.md)).
- **Operator conversation policies:** Per-conversation `normal`, `addressed-only`, and `observe-only` boundaries plus `ignoredActors`, enforcing dispatch and outgoing-action limits while keeping unified event perception intact ([ADR-0030](0030-conversation-action-policies-and-ignored-actors.md)).
- **Life Snapshot backup & restore:** Consistent, integrity-verified snapshots of the digital life's full local state—SQLite life database (`VACUUM INTO`), configuration, persona, custom system prompt, gallery drawings, per-instance app data (`appsDataDirectory`, including WAL-safe SQLite backups), and a static inventory of installed apps—strictly excluding `credentialsFile` and secret values, paired with lease-checked offline restoration.

#### Layer 2 — App Layer (User Space)

Everything that connects the digital life to external worlds or provides domain capabilities lives in user space above the kernel:

- **Uniform zero-privilege-gap App SDK v3 contract ([ADR-0031](0031-unify-adapters-and-plugins-as-apps.md), [ADR-0033](0033-move-all-chat-apps-to-packages.md)):** The 4 platform-neutral pre-installed system singletons (`drawing`, `gallery`, `web-reader`, `web-search` in `src/apps/`) and all operator-installed external packages (`packages/` → `apps/`, including chat apps `discord`, `telegram`, `snowluma`, online-life/media apps `bilibili`, `xiaohongshu`, `music`, `voice-tts`, and custom third-party apps) implement the exact same static manifest (`app.json`, `apiVersion: 3`), optional `catalog.json`, and `AppDefinition` contract with no privilege distinction.
- **Strict per-instance isolation:** Multi-instance apps enforce `<instanceId>__<op>` tool namespacing, global `${platform}:${accountId}` uniqueness, isolated SQLite storage (`app:<instanceId>:*`), isolated data directories (`data/apps/<instanceId>/`), per-instance credentials (`tokenEnv`), per-instance `tools.allow`/`tools.deny` permissions, and between-thought hot reload for `traits.reload: "hot"` apps ([ADR-0021](0021-reload-scoped-plugins-between-thoughts.md)).
- **Package management:** Multi-source installation (first-party packages, local directories, archives, Git URLs), static manifest/catalog validation prior to installation, lockfile provenance and SHA-256 integrity verification, upgrades, and non-destructive uninstallation that removes only package code under `apps/<appId>/` while preserving `data/apps/<instanceId>/` and SQLite history.
- **Planned user-space extensions (subsequent waves):**
  - *Declarative capability protocols (`provides`/`requires`)* so apps discover and invoke cross-app capabilities by typed protocol rather than hardcoding peer platform or operation names.
  - *Least-privilege manifest permissions* declared statically in `app.json` (scoping network, filesystem, history, and cross-app access) so offline validation and the WebUI can audit app capabilities without executing app code.

#### Layer 3 — Management Shell (Control Plane)

All operator control lives in a dedicated local control plane strictly separated from social requests ([ADR-0003](0003-separate-runtime-control-from-social-requests.md)):

- **Process-isolated WebUI ([ADR-0020](0020-a-management-page-apart-from-the-daemon.md)):** Runs apart from the daemon, stays available across daemon restarts or config errors, inspects only static `app.json` and `catalog.json` files (never importing or executing external app code), never writes `life.sqlite` directly, and talks to the daemon strictly over the local control socket and read-only DB views.
- **Live TUI:** Conversation-first live terminal workbench that attaches to and detaches from the daemon without stopping it.
- **Local control-socket CLI:** Scriptable administrative commands (`validate`, `run`, `status`, `health`, `backup`, `apps`, `pause`/`resume`, `life`, `memory`, `person`, `models`, `replay`) enforcing the same control boundary and credential separation.

### 3. Phased Evolution (Wave 1 vs. Subsequent Waves)

Qiuyue OS evolves incrementally without breaking existing installations or misrepresenting planned features as shipped:

- **Wave 1 (Foundations):**
  - Establish Qiuyue OS architecture, glossary definitions (`Kernel`, `Life Snapshot`, refined `Operator` and `App`), and aligned English/Chinese documentation.
  - Decouple OS branding (`Qiuyue OS`) from the resident digital life's display name (`identity.name`) across configuration, WebUI, and TUI, and remove residual platform-specific hints from core prompts and tools.
  - Upgrade backups to **Life Snapshot v2** (`appsDataDirectory` WAL-safe backup, static `installedApps` inventory, strict `credentialsFile` exclusion) alongside a safe offline `inspectBackup`/`restoreBackup` engine.
  - Build the **App Package Manager** foundation (`src/app-pkg.ts` + `.qiuyue-apps.lock.json` provenance and SHA-256 integrity tracking, multi-source install, upgrade, and safe non-destructive removal) while preserving `npm run app:install` compatibility.
- **Subsequent Waves (Planned — not yet shipped in Wave 1):**
  - Declarative capability protocols (`provides`/`requires`) in `app.json` and `AppSDK`.
  - Least-privilege manifest permission declarations and runtime enforcement.
  - First-party `local-chat` app (direct local interaction without an external chat platform), MCP bridge app(s), and declarative schema-driven WebUI views (preserving [ADR-0020](0020-a-management-page-apart-from-the-daemon.md) zero external code execution in `webui`).

User-facing guides (`README*.md`, `docs/usage*.md`, `docs/apps*.md`, `docs/online-life*.md`) document only implemented behavior and must not claim planned Wave 2–3 capabilities as currently shipped.

## Preserved Architectural Invariants

- **Single unified subject ([ADR-0001](0001-one-agent-across-group-environments.md)):** One OS instance hosts one unified Agent across all connected Apps.
- **Control vs. social boundary ([ADR-0003](0003-separate-runtime-control-from-social-requests.md)):** Administrative control stays strictly inside the local Management Shell; ordinary chat messages (including from the operator) remain social requests, pause semantics remain intact, and memory deletion cleans dependent indexes and understanding.
- **Unknown action outcomes ([ADR-0008](0008-preserve-unknown-action-outcomes.md)):** Timeouts, cancellations, or restarts never imply action failure and never trigger blind retries.
- **Offline-safe management plane ([ADR-0020](0020-a-management-page-apart-from-the-daemon.md)):** `webui`, offline `validate`, snapshot inventory scans, and package manifest inspection read static JSON only and never import or execute untrusted external app code; credentials never enter backups, lockfiles, or action receipts.
- **Platform-neutral kernel ([ADR-0033](0033-move-all-chat-apps-to-packages.md)):** Core code, prompts, and tests remain free of chat-platform-specific SDKs, branches, and character hardcoding.

## Consequences

- **Clear contributor contract:** Kernel PRs can be reviewed against explicit platform-neutrality and OS-layering rules, while platform and capability integrations evolve cleanly in `packages/` under App SDK v3.
- **Clean operator mental model:** Operators distinguish administering **Qiuyue OS** (models, policies, installed Apps, Life Snapshots) from curating the **resident digital life** (`persona.md`, `identity.name`, memories, gallery), and know that hosting multiple digital lives means running separate isolated OS instances.
- **Honest incremental rollout:** Separating Wave 1 foundations from planned Wave 2–3 extensions keeps the architecture coherent while keeping user guides strictly accurate to what is shipped.
