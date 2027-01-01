# Let memories fade and strengthen through use

Accepted on 2027-01-01. Extends [ADR-0006](0006-experience-understanding-and-continuing-state.md) and revises spontaneous recall in [ADR-0009](0009-embedded-pi-with-local-state-and-cli.md) and impression selection in [ADR-0026](0026-keep-what-is-known-of-a-person-as-entries-and-list-the-rest-by-title.md).

The Agent may remember that a friend likes tea long after the details of their first conversation have faded. The name of a particular teahouse might bring the conversation back. A small penalty on vector similarity alone leaves other retrieval paths unaffected. Counting every automatic presentation as practice also lets the retriever keep its own choices fresh indefinitely.

## Strength over time

For an active memory, **stability** is its half-life in days. **Retrievability** measures how readily it comes to mind now. The Agent judges importance. The Kernel uses that judgment to initialize stability and computes retrievability locally when needed.

Use [half-life decay](https://aclanthology.org/P16-1174/) as a starting point. For elapsed days `t` since formation or the last effective reinforcement and stability `H`, use `R = 2^(-t/H)`. Count elapsed time across pauses and restarts. Calculate strength at the time being replayed, using only information available then. This needs no periodic rewrite, re-embedding or extra model call.

Use replay to tune the initial half-lives, weights, cap and presentation thresholds below. Each profile can override these defaults through [`memory.fading`](../usage.md#tuning-the-curve-memoryfading). Replay applies the selected curve to the strength earned by the time being examined. Changing the cap affects the effective duration without overwriting recorded changes. These estimates guide retrieval and have no calibration as human recall probabilities.

| Initial importance | Example | Initial half-life | Strength after 30 days without reinforcement |
| --- | --- | ---: | ---: |
| 1–3 | A passing joke | 2 days | Below 0.01% |
| 4–6 | An ordinary conversation | 14 days | 23% |
| 7–8 | A significant shared experience | 90 days | 79% |
| 9–10 | A turning point in a relationship | 365 days | 94% |

## What strengthens a memory

Keep access statistics separate from reinforcement. A rewrite using the same evidence inherits the prior formation time, attenuation and reinforcement state. Deliberately retrieving a memory and using it in a decision can strengthen it a little. A new, independent experience supporting the same understanding can strengthen it more. Count the same evidence once, coalesce repeated mentions in a burst and apply at most one update per memory per thought. When use is uncertain, record only the access.

The first implementation counts a deliberate read when the Agent then cites it in a memory write during the same thought. Review alone gives no such credit. For confirmation, `remember.confirms` identifies an existing memory in `sources` alongside a newly observed external event. Only evidence presented in an accepted decision qualifies. A one-hour interval coalesces bursts. The Agent judges whether the new evidence supports the claim.

Automatic presentation, reranking, repeating one's own words, opening a management view and routine review confer no reinforcement. A review can recognize new evidence in what it reads. A retrieval withheld from the model, a rejected request or a retry cannot earn extra credit. Remembering something clearly gives it no extra authority as evidence.

An initial rule for [spaced reinforcement](https://pubmed.ncbi.nlm.nih.gov/19076480/) is `H' = min(3650, H × (1 + w × min(1, t/H)))`, with `w = 0.2` for deliberate use and `0.5` for independent confirmation. Start the next interval at that reinforcement. For example, confirmation on days 14 and 35 takes a 14-day half-life to 21 and then 31.5 days. Preserve formation time and effective reinforcement separately. For existing entries, start from their original time and importance where effective reinforcements are unknown. Older access counts alone cannot establish prior reinforcement.

## What comes to mind

Apply the same policy to vector and lexical candidates, reranked results, fallback and automatic impression presentation. Keep the existing relevance checks, social context, visibility rules and context budgets. For comparable relevance scores `Q` in the range 0–1, try ranking eligible candidates by `Q × (0.2 + 0.8 × R)`. A reranker can select fewer candidates. It cannot bypass eligibility or increase the detail shown.

| Retrievability | Spontaneous presentation |
| --- | --- |
| At least 0.65 | Full entry within budget |
| 0.30 to below 0.65 | Short account with people and approximate time |
| 0.08 to below 0.30 | A brief cue the Agent can investigate |
| Below 0.08 | Dormant. Omit even the title unless a specific cue brings it back. |

Use the title, description or a supported excerpt. Omit unavailable details. A distinctive quotation, a named shared episode or a precise combination of person, place and time may bring back **one** dormant cue per thought within the ordinary limit. The same speaker or room alone is insufficient. A cue leaves the stored entry intact. The Agent can deliberately look it up in full. For deliberate text search, let familiarity influence ordering while keeping dormant matches findable. Exact ID reads and explicit historical searches remain available under [ADR-0042](0042-revise-and-retire-memories-without-erasing-history.md).

Experiences and diary entries follow the curve. Understanding and ordinary impressions start with twice the half-life in the table. Mark impressions about ongoing boundaries and requests with `standing`. These stay available as time passes. The Agent revises personal habits through experience. A practice that has fallen out of use can lose priority and come up for review. Use ordinary [Memory Review](0012-self-maintained-development-alongside-the-operator-persona.md) to consolidate repeated experiences into lasting understanding.

Core persona, continuing state (including unfinished commitments, pursuits and scheduled wakes), and [unknown action outcomes](0008-preserve-unknown-action-outcomes.md) remain independent of this calculation. Fading changes future presentation. It leaves history, sources, indexes and existing exchanges intact.

Revision of 2027-01-01. Importance no longer stands in for a missing `standing` flag. Impressions of importance 9 or 10 saved without the flag were marked `standing` once, and every other impression without it follows the curve.
