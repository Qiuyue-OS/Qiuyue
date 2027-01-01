# Make autonomous life configurable and distinguish actual experience from fictional daily life

To support different lifestyles for different personas, the operator can enable or disable autonomous life mode. When enabled, the digital life pursues its own life according to its persona. A separate switch controls whether the Agent may include fictional daily life. Memory distinguishes the two types of experience; fictional narratives cannot become records of successful tool execution. This distinction allows character narratives to develop while providing a reliable basis for actual actions and their outcomes.

When autonomous life mode is disabled, full group perception, spontaneous participation, persona, and memory remain, and accepted social commitments and memory consolidation continue; only the initiation and pursuit of autonomous life are disabled. When enabled, the digital life chooses its next activity and self-directed wake-up time, while the program handles timing and enforces configurable frequency and usage limits. It may rest when nothing is pending. See [ADR-0003](0003-separate-runtime-control-from-social-requests.md) for Agent pause.

See also: [ADR-0015](0015-offer-free-time-when-chats-go-quiet-and-let-rest-be-chosen.md) departs from this where the program offers a free-time wake the digital life did not arrange.

Revision of 2026-12-25: autonomous life (`life.enabled`) and fictional daily life (`life.allowFiction`) now default to enabled so fresh installations using character personas (including the bundled example personas) can keep fictional pursuits and diary entries out of the box. Both switches remain operator-configurable: setting `life.allowFiction` to `false` disables fictional pursuits and fictional memories as before, existing configurations with an explicit `allowFiction: false` keep their saved setting, and the provenance boundaries between actual experience and fictional daily life remain unchanged.

## Fiction as provenance

The kind of a memory describes what it holds. An episode is an `experience` and a diary entry is a `note`. Either can describe fictional daily life. The Agent marks such content with `fictional: true`. This avoids making the Agent choose between recording an episode and disclosing that it was imagined. The same flag supports a single reality filter across memory kinds.

A memory inherits the flag from any fictional source and from any version it replaces. Turning off fictional daily life prevents the Agent from saving fictional records or revisions that retain fictional content. Existing records remain readable and follow the same [fading](0041-fade-and-reinforce-memories.md) and [revision rules](0042-revise-and-retire-memories-without-erasing-history.md) as other memories. Fictional episodes stay out of chat review and the one-time revisit of old experience digests.

Only notes count as diary entries.

Revision of 2027-01-01. The separate `fiction` memory kind is no longer accepted or read. Stored rows of that kind were converted in place to experiences with `fictional: true`, keeping their IDs, content and provenance, so the chronicle no longer shows them as diary cards.
