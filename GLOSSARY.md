# Digital Life

Qiuyue OS is a local-first Digital Life Operating System that hosts a digital life with a unified identity, long-term memory, and continuing state across social, online-life, creative, and external environments—including chat platforms (such as Discord, Telegram, and QQ), private chats, content feeds, web tools, and custom Apps.

## Language

**Agent**:
The system's sole acting subject, with its own identity, persona, memory, and continuing state. Its experiences across group chats and connected Apps belong to the same subject.
_Avoid_: one Agent per group, group chatbot instance

**Kernel**:
The platform-neutral runtime of Qiuyue OS that hosts one Agent and keeps its identity, memory, attention, working context, and record of actions. It is the software the Agent lives on, not the character; each digital life runs its own instance.
_Avoid_: the character itself, a platform-specific bot core, a multi-Agent shared runtime

**Profile**:
The local state of one digital life, such as its configuration, persona, database, credentials, and App data. Each digital life has its own profile and runs apart from the others.
_Avoid_: a platform account, a person's impression page, a second Agent in the same database

**Attention**:
What the digital life currently prioritizes and focuses its thinking on; there is only one primary focus of attention at a time.
_Avoid_: independent thinking subject per group

**Thought**:
One run of the digital life's primary thinking, started by an observation, which may be a life wake. It may take several model calls and actions, and ends when there is nothing more to do or it is cut short. A memory review is not a thought.
_Avoid_: one model call, one reply, a chat session

**Engaged Conversation**:
A group or private chat that the digital life's current thought has acted in, or that an event starting the thought came from. A message addressed to the digital life there can stop the thought early, so the digital life decides again with that message in view.
_Avoid_: the current message awaiting a reply, a per-chat session

**Group Environment**:
An external social setting that the digital life perceives and participates in; each server channel, group chat, or forum thread is one such setting.
_Avoid_: group conversation, group session

**Environment Event**:
An external occurrence perceived by the digital life, including group and private messages, feedback on its own actions, notifications, social requests, and connection state changes. An event is not itself an instruction to reply or act.
_Avoid_: a request that must be answered

**Observation**:
A group of environment events that the digital life reads and understands together; it may include several occurrences over a period of time.
_Avoid_: one event necessarily requiring one independent thought

**Working Context**:
What the model reads in a thought: the instructions, the observations since the last compaction with the actions taken and their results, what the digital life noted when it ended a thought without acting, and a summary of what came before. It carries over between thoughts and restarts, and is separate from long-term memory.
_Avoid_: long-term memory, chat history, model session

**Media**:
Audio, video, or a document the digital life hears, watches, or reads for itself, as it sees an image, rather than through a transcript or description. It is in view for the thought that perceives it, and afterwards a note of what it was remains.
_Avoid_: attachment, file message, voice transcript

**Ambient Event**:
An environment event that carries little information on its own, such as a notice that someone is typing or an emoji reaction to a message. It is still perceived and read together with the next observation that other events bring about, but it does not start or steer thinking by itself; if nothing else arrives, it is eventually observed on its own.
_Avoid_: discarded noise, a connection heartbeat, an event that demands attention

**Quarantined Event** (已搁置的消息):
An environment event that failed again when tried on its own. The operator can retry or dismiss it. A successful clean-context trial can also return the preceding affected event to the queue. It has not been perceived.
_Avoid_: held, set aside (both refer to the rest backlog), processed

**Perception Gap**:
A period for which the digital life cannot confirm that it has received all environment events, indicating that its knowledge of the experience may be incomplete.
_Avoid_: fully recovered group chat history

**Long-term Memory**:
Past information the digital life can continue to use in later experiences. It belongs to the unified subject and retains the people, sources, and social contexts involved.
_Avoid_: separate memory per group

**Experience Record**:
A record of something the digital life perceived or participated in, preserving time, people, social context, and actual outcomes as a basis for later understanding. One record tells one thing that happened.
_Avoid_: verified world fact, final assessment of a person, a digest of everything in a stretch of chat

**Long-term Understanding**:
Knowledge, preferences, and impressions of relationships formed from experience, with traceable evidence and subject to revision through new experiences.
_Avoid_: permanently correct labels for people, raw chat logs

**Memory Importance**:
The significance of an experience to the digital life's own persona, relationships, interests, and current goals.
_Avoid_: usefulness to the operator

**Memory Consolidation**:
The digital life's own activity of reviewing experiences, selecting what merits long-term retention, and forming or revising long-term understanding.
_Avoid_: life judgments written by another subject

**Memory Review**:
The part of memory consolidation that reads back the chat record of each setting since its last review and revises personal habits, practices, and impressions. It runs apart from the conversations, in a working context of its own.
_Avoid_: compaction, a summary of the working context

**Memory Revisit**:
The part of memory consolidation that goes back over memories written earlier, with the record they rest on beside them: it corrects what the record contradicts, separates what tells several things, and keeps the lasting things they show about people and settings. It runs as a memory review does, apart from the conversations, and takes the memories written before an experience record told one thing.
_Avoid_: compaction, a rewrite from recollection alone, judgments written by another subject, a second pass over what a review has just written

**Spontaneous Recall**:
The emergence of relevant past experiences and understanding prompted by current people, topics, or activities.
_Avoid_: rereading all history every time

**Deliberate Recall**:
The digital life's intentional search for past experiences or existing understanding to make sense of the current situation.
_Avoid_: only waiting for others to repeat the background

**Fading**:
The gradual departure of trivial matters from everyday recall and compression of details of old experiences. It does not mean explicitly deleting experience records.
_Avoid_: automatic expiration of unfinished commitments, deletion of all old records

**Retrievability**:
How readily a memory comes to mind now. It falls as time passes, and deliberate use or independent confirmation makes it last longer. Habits and standing impressions do not fade with time.
_Avoid_: importance, confidence that the memory is true

**Dormant Memory**:
A memory that has faded so far that not even its title comes to mind unless a specific cue brings it back. It can still be looked up deliberately.
_Avoid_: deleted memory, retired memory

**Weakening**:
The operator's decision to make a memory come to mind less readily until it is next used or confirmed. The memory and its evidence stay as they are.
_Avoid_: natural fading, retirement, deletion

**Memory Revision**:
Replacing a memory with a corrected version while keeping the earlier versions and their sources.
_Avoid_: overwriting, rewriting history

**Retired Memory**:
A memory the digital life or the operator has taken out of everyday use. It no longer comes to mind, stays available with its history for explicit lookup, and can be restored by the operator.
_Avoid_: deleted memory, forgotten memory, dormant memory

**Social Context**:
The environment, participants, and original sharing scope of a social experience.
_Avoid_: a shared space where information may be retold across groups without conditions

**Continuing State**:
The digital life's own state that persists between experiences, including current activities, unfinished commitments, and self-directed wake-up arrangements. It does not switch to another subject's state when messages come from different group chats.
_Avoid_: group session state

**Current Activity**:
Something the digital life is pursuing or has not yet finished, as part of its continuing state.
_Avoid_: the current message awaiting a reply

**Pursuit**:
A current activity that continues across days, such as learning a song, following a series, or a hobby project, kept with where it stands now. It may advance, stall, finish, or be dropped, and it is actual or fictional daily life.
_Avoid_: a to-do list, a one-off life plan, an unfinished commitment

**Commitment**:
A future obligation the digital life has explicitly agreed to undertake in a social interaction; it belongs to continuing state while unfinished.
_Avoid_: a task automatically accepted when a group member proposes it

**Initial Persona**:
The identity, personality, and core values supplied by the operator as the starting point for the digital life's subsequent preferences, relationships, and habits.
_Avoid_: a role-playing instruction for one reply

**Core Persona**:
The identity, background, and core values set and controlled by the operator. The digital life may express a wish to change them.
_Avoid_: a temporary role description the Agent can rewrite itself

**Persona Development**:
Changes in the digital life's preferences, relationships, and habits through experience.
_Avoid_: a persona regenerated for each conversation

**Personal Habit**:
A way of behaving or expressing itself, including its own expression style, that the digital life has formed from experience and maintains itself. It refines life within the persona file and does not override it.
_Avoid_: an edit to the operator's persona file, a rule another person imposed

**Impression**:
The digital life's current, revisable understanding of a specific person and its relationship with them; a kind of long-term understanding with traceable evidence. It is made of the separate things known about the person, each resting on its own evidence and revised alone.
_Avoid_: a permanent label, an operator-facing user profile, one summary rewritten whole

**Practice**:
Know-how the digital life has formed about doing something in its environment, such as how the people in a group talk and act, using an interface, or following a group's norms. It is revised through use and fades when no longer observed.
_Avoid_: operator-written tool documentation

**External Evidence**:
A source the digital life did not produce itself, such as others' messages, reactions, and recalls; action receipts; or operator corrections. Personal habits and impressions must rest on it.
_Avoid_: its own messages, repeated recall of its own judgment

**Autonomous Life Mode**:
An optional mode that allows the digital life to pursue its own life according to its persona, which the operator can enable or disable.
_Avoid_: background life that must always be enabled

**Spontaneous Participation**:
The digital life's autonomous participation in an ongoing group conversation when it has not been directly asked or mentioned.
_Avoid_: replying only when asked

**Actual Experience**:
An experience the digital life actually perceived or participated in. Perceiving another person's claim does not verify its content.
_Avoid_: a daily life inferred from the persona

**Fictional Daily Life**:
A life narrative constructed from the persona, belonging to the character's experiences and not implying that corresponding real actions occurred.
_Avoid_: completed real action

**Self-directed Wake-up**:
A later time chosen by the digital life to reconsider or continue an activity.
_Avoid_: mechanical replies at a fixed frequency

**Life Wake**:
A thought started for the digital life's own life rather than by anything in its chats: at a self-directed wake-up it arranged, or as a free-time wake. It comes only while autonomous life mode is on.
_Avoid_: a reply trigger, a scheduled message

**Free-time Wake**:
A life wake the program offers when the digital life's chats have been quiet for a while and it is not resting. It says only that the time is free; the digital life may use it or rest.
_Avoid_: a fixed-frequency timer, a reminder to do a particular activity

**Rest**:
A period the digital life chooses, lasting until a planned activity. Free-time wakes stop and ordinary group chat waits to be read later, while being addressed, or something it chose to watch for, can still wake it in that conversation.
_Avoid_: quiet hours fixed by the operator, Agent pause

**Generated Image**:
An image the digital life creates from its own description, optionally guided by reference images, including a photorealistic photo, illustration, sticker, or diagram, as it likes or because someone asked and it chose to. It sees the result before deciding whether to send, post, or keep it.
_Avoid_: an image-generation service for group members, an automatic reply

**Gallery**:
The digital life's lasting collection of its own generated images, with their creation context, its descriptions and notes, and where it has used them. Archiving a work keeps it in the collection while setting it aside from ordinary browsing.
_Avoid_: a collection of other people's images, a separate gallery identity for each group, temporary chat attachments

**Life Chronicle**:
The management page's dated account of the digital life's days, drawn from stored records such as plans, social activity, diary entries, and drawings, with actual experience and fictional daily life marked apart.
_Avoid_: a separate memory store, the diagnostic log, the diary alone

**Action**:
An external behavior autonomously selected by the digital life, including sending messages, reacting with emoji, and poking someone.
_Avoid_: a mandatory reply

**Unknown Action Outcome**:
A state in which the digital life attempted an action but cannot confirm whether it actually completed.
_Avoid_: confirmed failure, safe to repeat immediately

**Silence**:
A normal behavioral choice in which the digital life takes no external action.
_Avoid_: reply failure

**Steering**:
The ability of newly arriving information to influence the digital life's next judgment while it is conducting an activity, potentially causing it to adjust or interrupt that activity.
_Avoid_: receiving messages only after a reply finishes

**Operator**:
The person responsible for administering Qiuyue OS and managing the resident digital life's operation, configuration, installed Apps, policies, and state through the local management shell (WebUI, TUI, or CLI). This management identity is distinct from their social identity in group chats and external environments.
_Avoid_: a group member whose every statement must be obeyed

**Linked Browser**:
Another browser the operator has paired to their own private chat. It can read that conversation and send as the same participant, without management access, until the access expires or is revoked.
_Avoid_: Limited Life session, a second participant, an operator login

**Agent Pause**:
An operational state in which the digital life stops thinking, self-directed wake-ups, and new external actions while continuing to receive and save environment events.
_Avoid_: disabling autonomous life mode, deleting memory, leaving a group

**Social Request**:
A request made by someone in a group or private chat that the digital life decides how to handle, including the operator's ordinary statements in those settings.
_Avoid_: an automatically effective management command

**App**:
A self-contained user-space platform or capability package running on Qiuyue OS, supplying tools, observations, media hooks, and lifecycle work to the digital life under one App SDK v3 contract. Pre-installed system singletons and operator-installed external packages follow the same contract with no privilege distinction, expressing operational differences through declarative traits rather than separate runtime categories.
_Avoid_: platform adapter, plugin, built-in driver, a model tool

**App Instance**:
A named configuration and running entity of an App. A multi-instance App may run several independent accounts or endpoints at once under separate instance identities and tool namespaces; a singleton App has one instance identified by its App ID.
_Avoid_: adapter instance, platform account, a separate Agent

**Platform Account**:
An external platform identity—across chat or online-life platforms—carried by an App Instance that declares the `account` trait. One Agent may participate through several platform accounts while retaining one persona, memory, and continuing state, and switching to another App implementation for the same platform does not change who the Agent or its contacts are.
_Avoid_: a separate Agent per account, transport identity, app instance

**Deferred Tool**:
A tool the instructions list by name and what it does, and that is declared to the model once it asks for it. It is enabled like any other and, once loaded, called by its own name; deferral changes what each model call carries, not what the Agent may do.
_Avoid_: disabled tool, unlocked tool, hidden tool

**Conversation**:
A social setting in which messages and other interactions take place, identified within a platform account. A conversation can be a private chat, group, channel, or thread; changing the App used to access it does not create a new social setting.
_Avoid_: model session, app instance

**Conversation Policy**:
The operator's limit on a conversation or an actor, which is to think about a conversation only when addressed, to observe it without sending, or to let an actor's events never wake thinking. The events concerned are still perceived and kept, and the core persona is unchanged.
_Avoid_: muting event perception, persona instruction to ignore a group

**Person Link**:
A reversible connection between two canonical person references that the Agent or operator recognizes as the same contact. Connected accounts share impressions and recall while each experience keeps its original actor, evidence, and social context.
_Avoid_: matching by display name alone, merging profiles, overwriting platform IDs

**Life Snapshot**:
A portable, integrity-checked backup of a digital life's local state, without its credentials, used to restore it or move it to another machine.
_Avoid_: a raw directory copy containing secrets, a database-only dump that omits App data or persona
