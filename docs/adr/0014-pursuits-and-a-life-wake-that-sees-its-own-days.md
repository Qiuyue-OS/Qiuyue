# Keep pursuits across days and show each life wake how its days have gone

## Decision

A pursuit records a project or interest the Agent wants to continue across days. Its progress belongs to [continuing state](0006-experience-understanding-and-continuing-state.md), alongside the current activity and commitments. Every thought sees active pursuits so the Agent can pick up an unfinished sketch even after a restart. The Agent can start, advance, finish or drop them. A pursuit that has included fiction stays marked as fictional. [ADR-0005](0005-configurable-life-with-experience-provenance.md) also governs fictional diary entries and the distinction between imagined events and actions actually taken.

A life wake gives the Agent the local time, weekday, recent plans and available online activities with their last use. It shows finished and cancelled plans for today and the preceding three days, one line per day. Plans repeated for the same time appear once, marked done if completed at least once. Seeing several days together helps the Agent notice mechanical repetition that a list of the last eight plans often hid.

The day starts at 05:00 local time so a late night can continue past midnight. The first life wake each day invites the Agent to sketch two or three things of different lengths. It includes any configured holiday markers and commitments due within 48 hours. A scheduled wake and a [free-time wake](0015-offer-free-time-when-chats-go-quiet-and-let-rest-be-chosen.md) both count once perceived. The Kernel checks prior processed wake events because a quiet day can pass without the Agent finishing a scheduled plan.

## Why the wake leaves other choices open

The persona and the Agent's own interests guide how to spend the day. The Agent can keep a diary whenever it wishes. An evening reminder treated any personal note as a diary entry. Examples of fictional mishaps supplied the same story ideas to every persona. Neither belongs in a routine wake.

Older wakes also drew a random memory and impression to encourage variety. These unrelated details became sources for subsequent plans. Ordinary recall remains available, and recent plans provide a concrete basis for varying activities. A wake omits per-group silence durations and season guesses. A quiet chat gives no reason by itself to contact someone, and a time zone alone cannot establish the local season.
