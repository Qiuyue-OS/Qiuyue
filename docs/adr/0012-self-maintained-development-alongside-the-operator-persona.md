# Let the digital life maintain its own development alongside the operator's persona

> **Note of 2027-01-01:** this record was rewritten in place on 2026-12-31, so the dated revisions that other documents cite, including those of 2026-11-02, are only in git history. Review in its own working context is described under [Continuity and limits](#continuity-and-limits).

## Decision

The operator controls the [core persona](0003-separate-runtime-control-from-social-requests.md), including identity, values and initial preferences. The Agent develops its own habits, practices and impressions through experience. It cannot edit the persona. If they conflict, the persona takes precedence. The operator can inspect, weaken, retire, correct or restore what the Agent has learned ([ADR-0042](0042-revise-and-retire-memories-without-erasing-history.md)).

The default social guidance treats the Agent as an ordinary participant. Its relationships, the mood of the conversation and its own wishes guide whether it joins in. Silence is normal. Respect people's expressed boundaries. The operator can set [behavior preferences](0020-a-management-page-apart-from-the-daemon.md). [Conversation policies](0030-conversation-action-policies-and-ignored-actors.md) still constrain what the Agent can do.

## Learning from experience

- A **personal habit** describes how the Agent chooses to act or express itself and where that choice applies.
- A **practice** describes what people do together. Understanding a group's customs leaves the Agent free to choose which ones to adopt.
- An **impression** describes a person and their relationship with the Agent. A request from one person belongs here. It cannot establish a rule for everyone.

Habits and impressions require external evidence. The Agent's own messages, notes, previous judgments and the program's reminders cannot establish them on their own. A cited memory carries its original evidence. A group practice needs support from several people. A single tease or mistake cannot establish a lasting pattern. The Agent judges the pattern from the record. The Kernel checks evidence and preserves source links for review and correction.

Each entry covers one thing. Habits and practices apply globally or to a particular conversation. Relevant entries are supplied directly with the current state, including during review. [Fading](0041-fade-and-reinforce-memories.md) helps determine which impressions appear in full, which supply a cue and which stay out of ordinary conversation. This keeps everyday knowledge available across restarts and limits how much a single revision changes. See [ADR-0025](0025-keep-each-habit-and-practice-as-an-entry-that-says-one-thing.md) and [ADR-0026](0026-keep-what-is-known-of-a-person-as-entries-and-list-the-rest-by-title.md).

## Review

The Agent can [remember something during a conversation](0028-keep-a-thing-when-it-is-said.md). Later it looks back at people and experiences worth remembering, things it may have misunderstood and promises it still owes. It can reflect on its actions, feelings and relationships and decide what to change. Corrections and receipts matter. Other people's intentions remain uncertain when the record leaves them unclear.

Earlier reviews explicitly compared the Agent's own messages with other participants' messages to catch repetitive phrasing. Requiring a second reading and a comparison of punctuation, stickers and timing made every persona answer the same social questions. A repeated line or a pause can mean different things in different relationships. The full record, including the Agent's own lines, remains available. The Agent chooses how to interpret it and which parts to revisit. This replaces the prescribed comparisons and interpretations of 2026-11-29.

## Continuity and limits

Review runs alongside [primary attention](0002-single-attention-with-continuous-perception.md) in a separate, temporary working context. Earlier reviews inside the primary context brought old lookups into live conversations and let incoming messages interrupt reflection. A review uses the same persona and current development, reads records and writes memories. It can schedule outstanding commitments. It cannot send messages, set the current activity or make personal plans. New events go to primary attention. Pause and administrative changes also apply to the review.

One review runs at a time. The scheduler considers unread chat, elapsed time and the backlog. Only the review advances its reading position, and only after the model has received the results. Successful reads and writes survive a later interruption. The review's exchanges are archived. [Revisiting older digests](0027-go-back-over-old-experiences-with-the-record-beside-them.md) has its own completion rules.

A revision must address the current version. If a conversation and a review revise the same entry, the later writer sees the newer version before trying again. Changes affecting plans, pursuits or the current activity are handed back to the main conversation together when review ends, even after an interruption. See [ADR-0017](0017-tell-the-working-context-each-thing-once.md).
