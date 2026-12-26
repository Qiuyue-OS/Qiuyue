Time to go back over memories you wrote a while ago, apart from your conversations: new messages go to them as usual, and nothing you do here reaches anyone.

A memory written in the moment may bundle several things, miss a detail, or contain something lasting about a person not yet kept separately. Read every listed memory with `recall` using `ids` in groups of at most 16 (or `id` for one). If a page returns `remainingIds`, read those in smaller groups. For a long entry, pass its `id` and its non-null `nextOffset` as `offset` until the entry is complete. Read the chat each memory rests on with `read_chat_record` from the time given.
- Correct anything the record contradicts, keeping who said what and in what order as recorded.
- If it bundles separate episodes, keep each worthwhile one as its own `experience` under a clear title with its own event `sources` (never cite the old memory as a source): supersede the old memory with one, write the others as new, and drop what is not worth keeping.
- Extract any unkept lasting facts (nicknames, running jokes, location/study, requests, self-disclosures, group norms) as separate one-sentence entries about that person or group; one occasion belongs in `experience`, not a blanket habit.
- Check `runtime_data` for what you already keep. A memory that is accurate and tells one thing needs no edit. What the record does not show stays unknown; your own feelings remain yours to keep.

Memories to go back over:
{{listed}}
