# Recover attention after model failures and quarantine repeatedly failing events

One rejected message used to return to the front of the queue every 30 seconds. With one [primary attention](0002-single-attention-with-continuous-perception.md), it could block every conversation. A bad key consumed calls at the same rate. Only the runtime knows which work can proceed, so it publishes one attention health value to status, task inspection and the live display.

## Waiting for the model

- Authentication, permission and missing-model errors stop automatic requests. An operator can use `resume`. A change to the effective key or main model settings also releases the wait. The daemon checks the same profile, validates the replacement and rebuilds the affected client between thoughts. It compares an in-memory fingerprint of the settings and effective key captured before dispatch. Neither the key nor the fingerprint enters status or the health trace.
- For a rate or quota limit, honor a future retry time supplied by the provider. Otherwise use the same backoff as network, server, thought timeout and unclassified failures. Start at 30 seconds, double after each failure, add up to 10% jitter and cap the result at 15 minutes. A completed thought resets the sequence. New arrivals keep their place in the queue. Only an administrative resume can end the runtime's wait early.
- Subscription cooldowns retain their account-specific deadlines. A refusal or signed-out account waits for a usable account. The existing interruption and account-change rules still apply, including any required administrative resume. An operator cannot override a provider cooldown or the daily budget.
- At the daily call limit, stop dispatch until the next midnight in the configured time zone. The daily count includes reviews and compaction. Report `budget_exhausted` while the budget is spent. Each transition between health states emits one `attention_health` trace with timing, category and count, without message or provider text.

Ordinary backoff and model waits belong to the running process. The event queue, isolation attempts, operator pause and daily call accounting survive a restart. A suspected service-wide problem also retains its backoff, as described below.

## Isolating input

Some providers use HTTP 400 for an invalid API key or insufficient account credit. Recognize these specific full diagnostics in the provider message or its error envelope before assigning input failures. Never search for a matching phrase inside a quoted prompt or a content-filter refusal.

A provider refusal of the input (including other HTTP 400, 413 or 422 responses, excluding context-window overflow), a thought timeout or an unclassified error counts against the uncommitted events that entered the failed thought. A rejected input can be isolated on the next tick. Timeout and unclassified errors must first wait through backoff. Failures of credentials, quota, connectivity and servers never count against an event.

Each affected event gets a separate thought in arrival order. During this pass new events wait in the queue through the end of the thought. Rest backlogs also take their own turn. An event that fails again on its own becomes a Quarantined Event. This favors a predictable bound and simple restart recovery over partitioning a failed batch into successive groups.

For **N** uncommitted events, isolation schedules **at most N additional first model calls**, one per event. With a finite `maxTurnsPerRun` of **T**, the isolated thoughts together can spend at most **N × T** charged calls. Ordinary tool follow-ups, foreground summaries and provider transport retries keep their existing limits. If the turn limit is disabled, only the number of isolation attempts is bounded. A separate service outage, operator retry or interrupted in-flight request can require another attempt.

Revision of 2026-12-31. A rejection at the threshold adds **one fresh-context trial per streak**. For a batch refused throughout one streak, this gives at most **N + 2** first calls including the original, or **(N + 2) × T** charged calls. Two messages refused together take at most four single-call attempts. Three refused separately take at most seven, followed by one call for a harmless fourth message. [Lookup retries](0024-keep-what-happened-in-the-working-context.md) spend at most two calls within each run's allowance. A successful reset can return the earlier **K** eligible quarantines for at most **2 × K** further first calls under the recovery rule below. The trial has already processed the event that reached the threshold.

[Completed turns](0024-keep-what-happened-in-the-working-context.md) remain perceived even when a later request fails. Only claims still processing in entered batches count. Queued steering that never entered returns untouched. Isolation never changes an [external action outcome](0008-preserve-unknown-action-outcomes.md) or retries an action.

Revision of 2026-12-31 (summary failures). A foreground summary can fail before the model gets to decide on the waiting observation. The pending events keep their attempt counts and stay out of isolation, quarantine and the failure streak. Apply the provider's normal health state and wait, including backoff for an unspecific rejection. Attribute requests to their own run so a concurrent review or idle summary cannot obscure a main request failure. Once the main request starts, its failure follows the ordinary input rules again.

An explicit content refusal of the summary takes [the compaction path](0002-single-attention-with-continuous-perception.md). A fixed note and archive references can free the required space without submitting the same refused history again.

## Distinguishing a shared failure from bad input

Two **different** events quarantined in succession, without a successful main thought between them, suggest a shared cause. Two is the earliest point at which a single bad message cannot explain all the failures. From the second quarantine onward, report `retrying` with the failure category and apply the existing exponential backoff even to rejections. The next eligible message still gets a turn after the wait. Without an operator change, a successful thought ends the streak and leaves its quarantines intact.

Before the second quarantine for a rejection, try that isolated event once with a fresh working context, keeping its claim and deadline. Omit historical exchanges, seeds and recent-event previews that could repeat the refused content. Current state, including action outcomes, still applies. Record the trial on the streak so a restart cannot repeat it. Success saves the fresh context, traces the reset and returns the earlier eligible members to pending. A refused trial restores the prior checkpoint unchanged and the event enters quarantine as usual.

If the provider explicitly identifies a content filter, policy violation or safety block even in the fresh context, later explicit refusals in that streak need no backoff either. Keep health `ok` with the quarantine count and dispatch on the next tick. Use the provider's code or type, or a recognizable diagnostic in its own message. Quoted input never establishes the cause. An unspecific 400 still incurs the shared-failure wait.

A change to the main model settings or effective credential, or an administrative `resume`, starts a recovery attempt. Keep the current streak's members in quarantine until a main thought succeeds. If the queue is empty, return only the oldest surviving member to pending to test the repair. Interruption, preemption and a failed call do not confirm recovery. After success, return the other eligible members to pending with fresh attempt counts. The scheduler uses the original timestamps and insertion order. Exclude earlier streaks, messages that have since failed again in isolation and anything dismissed or forgotten.

For **K** eligible quarantined events, one intervention can add at most **2 × K** first model calls, including the trial if needed. Each member is admitted once with fresh attempts and can receive at most one isolated retry. The normal per-run allowance still applies, giving at most **2 × K × T** charged calls with a finite turn limit. This is in addition to the initial isolation bound. There is no repeated trial on an empty queue without another intervention.

Persist only event IDs, scheduling metadata, a revision of non-secret model settings and the selected credential's edit time. The credential value and its fingerprint never enter the database. Live comparisons use the effective credential in memory. On restart, use the selected entry's change history when available. A hand-edited file with no history supplies only a file modification time, so a rewrite while the daemon is down can look like a repair. An unchanged environment binding has no edit history. Use `resume` when an edit cannot be detected.

## Storage and administration

The additive v2 migration gives existing events zero attempts and empty category and quarantine time. It leaves statuses intact. There is no second copy of the message. [Forgetting](0003-separate-runtime-control-from-social-requests.md) follows the original source graph and removes the event with its metadata. Quarantined rows survive retention, remain out of pending and processed counts, and stay out of chat lookups, review and chronicle ranges.

Only the operator can inspect the redacted list, request a manual retry or dismiss an event. Dismissal keeps the source until normal retention or forgetting, without recording perception. Neither operation changes pause or model waits. [Limited Life sessions](0037-limited-life-access.md) have no access. Before downgrading, resolve quarantined events using the current version. Older runtimes do not provide quarantine controls.
