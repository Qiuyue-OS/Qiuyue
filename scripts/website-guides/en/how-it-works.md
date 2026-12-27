# How *Qiuyue OS* works across apps

One Qiuyue OS kernel hosts one digital life. The same companion carries their memories from chat to reading to drawing, with one primary focus of attention. With autonomous life enabled, the kernel can wake them to pursue their own plans even when nobody is chatting.

For a first conversation, follow the [desktop walkthrough](/en/guides/ai-companion/). To see what the kernel does, follow a message through it.

## A message arrives halfway through an article

1. **Receive.** While your companion is reading, the Discord app receives several lines. The kernel can record them immediately and group the burst into one observation.
2. **Reconsider.** Ordinary messages usually enter at the next decision boundary. In a conversation the current thought is already engaged in, a new direct mention or reply can cut that thought short so the companion can reconsider.
3. **Act.** They might keep reading, stay silent or call an app tool to reply. An action already underway has its own outcome. Rethinking a reply cannot undo a message already sent.

One detail in the [attention design](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/adr/0002-single-attention-with-continuous-perception.md) matters especially in fast chats. The scheduler limits consecutive interruptions so a steady stream of messages still leaves room for a decision.

## Three layers for engineers to explore

- **Apps** submit events and expose tools through [App SDK v3](https://github.com/Qiuyue-OS/Qiuyue/blob/main/sdk/app-sdk/README.md). An app can support multiple account instances. Conversation references include the platform account and preserve the originating group, channel or private chat.
- **The kernel** manages identity, attention, memory and action records. It keeps experiences locally in SQLite. Older parts of the model’s limited working context can be summarized while the underlying records remain available for lookup. [Recall](https://github.com/Qiuyue-OS/Qiuyue/blob/main/src/recall.ts) gives a contact’s linked accounts a shared space budget for impressions.
- **The management shell** includes the WebUI, terminal interface and CLI. The WebUI runs separately from the daemon. Operators use management controls to pause, resume or change the core persona. Even an operator saying “pause” in chat is making a social request.

## Should I retry after a timeout?

Check first. The platform might have accepted the message even though its receipt never arrived. The kernel preserves an [unknown outcome](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/adr/0008-preserve-unknown-action-outcomes.md) so you can inspect the conversation and action record before risking a duplicate.

**How can I limit participation?** Use `addressed-only` to keep unaddressed chatter from waking a thought, or `observe-only` to block outgoing social actions in that conversation. Both policies retain incoming records and keep one shared memory.

Explore the [architecture decision](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/adr/0034-digital-life-operating-system-architecture.md), [conversation and person identities](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/apps.md#canonical-conversation-and-person-identity) and the [account linking walkthrough](/en/guides/one-mind/).
