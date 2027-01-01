# Revise and retire memories while keeping their history

Accepted on 2027-01-01. Supersedes the permanent memory deletion rules in [ADR-0003](0003-separate-runtime-control-from-social-requests.md), [ADR-0017](0017-tell-the-working-context-each-thing-once.md), [ADR-0018](0018-draw-apart-from-the-thought-and-send-drawings-by-their-id.md) and [ADR-0034](0034-digital-life-operating-system-architecture.md). [ADR-0041](0041-fade-and-reinforce-memories.md) governs natural fading.

## Why keep history

Two messages from different conversations may start one thought. A memory about one of them can cite both. Following those citations backwards and deleting everything that depends on either message can destroy unrelated experiences. In the other direction, an idea from an earlier exchange can inform a later thought without an explicit citation. Trying to catch every paraphrase has spread deletion rules into Apps, archives, the Gallery and backups without making that guarantee possible.

The Agent can change its mind, rediscover an old experience or form a similar judgment again. We accept that trade-off and withdraw permanent erasure as a memory management operation.

## Decisions about an entry

| Operation | Effect on current understanding | History |
| --- | --- | --- |
| Weaken | Multiply current retrievability by `memory.fading.weakenFactor` (default 0.2) until the next effective reinforcement. A specific cue or later use can bring the entry back to mind. | Keep the active entry and its evidence. |
| Retire | Exclude this entry from ordinary recall, development supplied to the model and lists of current impressions. | Keep the entry available for explicit historical inspection. |
| Revise | Replace the current judgment with a corrected version. | Keep previous versions and their sources. |
| Restore | Return a retired entry to current use after checking its version. | Preserve subsequent corrections. Reinstating an older judgment over a newer one requires a new revision. |

The operator can inspect entries and perform all four operations through the management interface. The Agent can revise and retire its own memories during thought or review. Extend `retire_memory` to every memory kind. Ordinary chat, including a request to forget, remains a [social request](0003-separate-runtime-control-from-social-requests.md). Core persona and pause remain under operator control.

Apply current status to search results, runtime snapshots and subsequent decisions, including after restart. Mark a replaced or retired entry as historical wherever explicitly retrieved. A strong cue cannot reactivate it. The Agent may learn from retained experiences again. When a correction invalidates dependent judgments, withdraw them from current use for reassessment under [ADR-0017](0017-tell-the-working-context-each-thing-once.md), preserving their history and the [revisit exception](0027-go-back-over-old-experiences-with-the-record-beside-them.md). A change to one entry leaves unrelated entries and ongoing commitments alone.

## Scope and ownership

Sources explain what supports a judgment. Presentation records describe what a decision received. Version links explain how an entry changed. None authorizes deletion. Keep evidence checks, original sharing scope, fiction provenance, and the distinction between independent evidence and repeated recall.

Memory changes leave source messages, other experiences, plans, drawings, workspace files, prior exchanges and action receipts in place. Refresh stale current state without purging archives or rewriting past summaries. Preserve [unknown outcomes](0008-preserve-unknown-action-outcomes.md) and their duplicate protection.

[Storage retention](0006-experience-understanding-and-continuing-state.md), cache eviction, credential redaction and explicit operations on an App's own resources continue independently. The Gallery can delete a selected work. Each App manages its own data. Memory changes require no cross-App deletion graph, cleanup callbacks, backup barrier or registry of erasable resources. The [offline management and snapshot processes](0020-a-management-page-apart-from-the-daemon.md) still run no external App code.

## Transition from permanent deletion

Older releases can still delete data through `memory forget`. Remove the command, previews, confirmations and associated control routes from current releases. Reject obsolete requests without mutation so an old client cannot silently invoke a different operation.

Stop creating new forget jobs. Phase out `subscribeForgotten`, `forgetSeq`, `appsForgetCleanupSeq` and the corresponding snapshot checks once previously committed cleanup has finished. Preserve existing redactions, deletion markers and file ownership checks. Never reconstruct removed records during migration. Retry outstanding authorized cleanup within its original scope, keeping affected snapshots and safety backups blocked until it succeeds. If the owning App is unavailable or cleanup fails, keep that task visibly pending. Ordinary recovery and App-local deletion safeguards continue to apply.

The Kernel checks for unfinished legacy App cleanup when the App Manager starts. Only installations with outstanding work collect the deprecated callbacks. Startup waits for them and a replacement App can retry the work on reload. Acknowledgment requires the owning instances to finish and the original sequence to still match. The Kernel does not dispatch live deletion notifications. The separate WebUI can still read an older daemon's notifications and invalidate cached views when the database changes.

Revision of 2027-01-01. This transition has ended. The legacy cleanup, the `subscribeForgotten` callbacks and the `forgetSeq` checks have been removed, and `memory forget` is an unknown command that changes nothing. The tombstone check on redelivered events remains, while the `forgotten-message` and `forgotten-send` markers that stripped quoted copies are no longer read. Finish any outstanding cleanup with an earlier release.
