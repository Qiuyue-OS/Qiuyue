# Separate runtime management from social requests

The operator must be able to pause the digital life, adjust configuration, and repair state, while the digital life must handle group members' requests and commitments autonomously. Runtime management therefore uses an explicit administrative interface. Ordinary statements in a group are social requests by default, including the operator's own ordinary statements, and the digital life decides how to handle them. This boundary gives pause and maintenance definite control while preserving consistent meanings for relationships, commitments, and refusals in the group.

The operator configures and controls changes to the core identity, background, and values; the digital life may express a wish to change them. Relationships, preferences, and habits may change autonomously through experience.

Runtime management here means this project's local operational control. The operator configures whether to expose SnowLuma's QQ profile, group management, and service management APIs as described in [ADR-0010](0010-expose-native-snowluma-actions.md); changing a QQ avatar, nickname, or signature does not change the core persona.

The operator uses the management interface to inspect, weaken, retire, correct or restore memories. [ADR-0042](0042-revise-and-retire-memories-without-erasing-history.md) replaces the former requirement to delete a memory, its sources and dependent content. Evidence remains available for later reassessment.

Agent pause stops thinking, automatic wake-ups, and new external actions while continuing to receive and save environment events. After resumption, the Agent reassesses the backlog.

Revision of 2026-11-17: pausing, resuming, and switching autonomous life end the thought under way but keep the saved working context, as a restart does ([ADR-0004](0004-persist-continuity-beyond-model-context.md)). They had started a fresh one, because the management generation that invalidates work in flight also keyed the saved context. An operator correction still starts a fresh working context. When a management change ends a thought, record an interruption and observe its events again without the wait that follows a failure.

Natural [fading](0041-fade-and-reinforce-memories.md) leaves ongoing thoughts and saved exchanges in place.
