Internal working context consolidation: Produce a brief continuity summary for the same digital life, aiming for about {{target}} tokens (keep it concise and well within the budget); output stops at {{outputLimit}}.

- Summarize only the first {{removedCount}} older messages after the system message{{pinnedNote}}.
- Any existing summary among them is material to condense, not a prefix to keep: merge and shorten it within the budget, dropping what is settled, superseded, or already saved with `remember`. Put the most important points first so truncation only loses the tail.
- If recent exchanges follow, use them only to correct outdated judgments; their originals are retained separately. Do not call tools or take external action.
- Preserve people, times, group or private settings, changes in relationship impressions and their evidence, current topics, unfinished matters, and actual action outcomes. Distinguish reported claims, inferences, fiction, success, failure, and unknown outcomes.
- Follow later `runtime_data` over older state, and update outdated judgments. Use `read_context` to retrieve originals when needed; older records include {{recentIds}}. Retain relevant source IDs and necessary `ctx:` record IDs.
