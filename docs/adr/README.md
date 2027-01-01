# Architecture decision records

Each record states a decision and why it was made. Later changes appear as a dated revision inside the record or as a newer record. Some records, including 0012, 0014 and 0037, were also edited in place, and git history holds their earlier text. The [Glossary](../../GLOSSARY.md) defines the terms they use.

Status values:

- **Current**: no later record changes the decision. The record may still carry its own revisions, so read it to the end.
- **Partly revised by N**: record N changes part of it. Read both.
- **Superseded by N**: record N replaces it.

SnowLuma left this repository with [0035](0035-remove-snowluma-and-add-official-qq-bot.md). Records that name it remain as history for operators who run it as a third-party App.

## Subject, attention and life

| Record | Decision | Status |
| --- | --- | --- |
| [0001](0001-one-agent-across-group-environments.md) | All chats are environments of one digital life with one memory and state. | Current |
| [0002](0002-single-attention-with-continuous-perception.md) | One primary thought at a time while events keep arriving; new messages steer or preempt it. | Partly revised by 0016, 0024 |
| [0003](0003-separate-runtime-control-from-social-requests.md) | The operator manages the runtime through an explicit interface; chat messages are social requests. | Partly revised by 0042 |
| [0005](0005-configurable-life-with-experience-provenance.md) | Autonomous life is optional, and fictional daily life is kept apart from actual experience. | Partly revised by 0015 |
| [0014](0014-pursuits-and-a-life-wake-that-sees-its-own-days.md) | Pursuits carry across days, and a life wake shows the recent days. | Current |
| [0015](0015-offer-free-time-when-chats-go-quiet-and-let-rest-be-chosen.md) | Quiet chats bring a free-time wake, and the digital life chooses when to rest. | Partly revised by 0016 |
| [0016](0016-hold-group-chat-while-resting.md) | Unaddressed group chat waits during rest and is read together afterwards. | Current |
| [0038](0038-recover-attention-and-quarantine-failing-events.md) | Attention backs off after model failures and quarantines events that keep failing. | Current |

## Memory

| Record | Decision | Status |
| --- | --- | --- |
| [0006](0006-experience-understanding-and-continuing-state.md) | Experience records, long-term understanding and continuing state are stored separately. | Current |
| [0012](0012-self-maintained-development-alongside-the-operator-persona.md) | The operator owns the persona; the digital life maintains its habits, practices and impressions from evidence. | Current |
| [0025](0025-keep-each-habit-and-practice-as-an-entry-that-says-one-thing.md) | Each habit and practice is an entry that says one thing. | Partly revised by 0026 |
| [0026](0026-keep-what-is-known-of-a-person-as-entries-and-list-the-rest-by-title.md) | Impressions of a person are separate entries, shown in full or listed by title. | Partly revised by 0041 |
| [0027](0027-go-back-over-old-experiences-with-the-record-beside-them.md) | Old experiences are revisited with the chat record beside them. | Partly revised by 0028 |
| [0028](0028-keep-a-thing-when-it-is-said.md) | Things worth keeping are remembered during the conversation, with little required input. | Current |
| [0041](0041-fade-and-reinforce-memories.md) | Memories fade over time and strengthen through deliberate use and new evidence. | Current |
| [0042](0042-revise-and-retire-memories-without-erasing-history.md) | Memories are weakened, retired, revised or restored with their history kept; permanent erasure is withdrawn. | Current |

## Working context and model input

| Record | Decision | Status |
| --- | --- | --- |
| [0004](0004-persist-continuity-beyond-model-context.md) | Continuity is persisted outside the model's context and restored after compaction or restart. | Current |
| [0017](0017-tell-the-working-context-each-thing-once.md) | The working context is told each thing once, then only what changed. | Partly revised by 0024, 0042 |
| [0019](0019-read-observations-as-chat-record-lines.md) | Observations are written as compact chat-record lines. | Current |
| [0023](0023-load-seldom-used-tools-on-demand.md) | Seldom-used tools are listed by name and declared when asked for. | Partly revised by 0024 |
| [0024](0024-keep-what-happened-in-the-working-context.md) | The working context keeps what happened and drops reply text that reached no one. | Current |
| [0029](0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md) | Models that can hear, watch or read media receive it natively, and it is folded like an image. | Current |

## Platform actions and perception

| Record | Decision | Status |
| --- | --- | --- |
| [0007](0007-delayed-perception-and-explicit-recovery-gaps.md) | Events may be understood late, and what may be missing is recorded as a perception gap. | Current |
| [0008](0008-preserve-unknown-action-outcomes.md) | An unconfirmed action stays unknown and is never retried blindly. | Current |
| [0010](0010-expose-native-snowluma-actions.md) | The digital life uses a platform's native APIs under operator permissions. | Partly revised by 0011, 0022, 0023; SnowLuma removed by 0035 |
| [0011](0011-perceive-all-snowluma-push-events.md) | Every push event is perceived and saved, whether or not its group is configured. | Partly revised by 0007; SnowLuma removed by 0035 |
| [0013](0013-share-qzone-posts-through-qzone-share-service.md) | Qzone posts are shared as cards through Qzone's share service. | Partly revised by 0031; SnowLuma removed by 0035 |
| [0030](0030-conversation-action-policies-and-ignored-actors.md) | Operator conversation policies limit waking and sending without stopping perception. | Current |

## Apps and extensions

| Record | Decision | Status |
| --- | --- | --- |
| [0018](0018-draw-apart-from-the-thought-and-send-drawings-by-their-id.md) | Images are generated outside the thought and sent by their ID. | Partly revised by 0031, 0042 |
| [0021](0021-reload-scoped-plugins-between-thoughts.md) | Extensions reload between thoughts, and a failed reload keeps the running version. | Partly revised by 0031 |
| [0022](0022-expose-complete-native-tools-through-platform-adapters.md) | Each platform adapter supplies its complete native tool catalog. | Partly revised by 0023, 0031 |
| [0031](0031-unify-adapters-and-plugins-as-apps.md) | Adapters and plugins are one thing, the App, under one SDK and configuration. | Partly revised by 0032, 0033, 0034, 0035 |
| [0032](0032-extract-snowluma-as-optional-external-app.md) | SnowLuma becomes an optional external package. | Superseded by 0035 |
| [0033](0033-move-all-chat-apps-to-packages.md) | All chat Apps are installable packages, keeping the core platform-neutral. | Partly revised by 0034, 0035 |
| [0035](0035-remove-snowluma-and-add-official-qq-bot.md) | SnowLuma leaves the repository, the App SDK is published, and `qq-bot` is the first-party QQ App. | Current |

## Runtime, management and desktop

| Record | Decision | Status |
| --- | --- | --- |
| [0009](0009-embedded-pi-with-local-state-and-cli.md) | A Node service embeds Pi Agent Core, stores state in SQLite and is managed by local commands. | Partly revised by 0041 |
| [0020](0020-a-management-page-apart-from-the-daemon.md) | The management page is a separate process that never writes the life database. | Partly revised by 0021, 0039 |
| [0034](0034-digital-life-operating-system-architecture.md) | Qiuyue OS has a Kernel, an App layer and a management shell. | Partly revised by 0035, 0042 |
| [0036](0036-desktop-distribution-and-managed-runtime.md) | A desktop shell runs the management page and daemon with a bundled runtime. | Partly revised by 0039 |
| [0037](0037-limited-life-access.md) | Another browser of the operator's can be linked to one private conversation with limited access. | Current |
| [0039](0039-protect-local-credentials-with-a-vault.md) | Local credentials are encrypted in a per-profile vault. | Current |
| [0040](0040-unattended-startup.md) | A service can unlock a file vault and start without a login session. | Current |
