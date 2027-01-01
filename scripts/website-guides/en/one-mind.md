# One AI companion on QQ and Discord

Connect QQ and Discord to one Qiuyue OS instance. The companion you meet in both chats is the same one who can read feeds and write a diary in their own time. To recognize you across apps, they need the operator to verify and link your accounts. Matching display names never create a link.

## Connect the two bots

Under **Apps → App marketplace**, install `qq-bot` and `discord`. Add and enable an instance of each. Enter bot credentials in the control panel and keep them out of chat.

- The [official QQ bot](https://github.com/Qiuyue-OS/Qiuyue/blob/main/packages/qq-bot/README.md#configure) uses its AppID and AppSecret. Give it access to the group and test delivery with an @mention.
- The [Discord bot](https://github.com/Qiuyue-OS/Qiuyue/blob/main/packages/discord/README.md#prerequisites) uses its User ID and Bot Token. Invite it to the server and grant permission to view the channel and send messages. Enable Message Content Intent for ordinary channel message text.

Save and restart the daemon to apply both configurations. Ask a friend to send a message the bot can receive on each platform. Check that both interactions appear.

## Link your friend’s accounts

1. Leave the daemon running. Open **Memories → People & impressions** and select your friend’s QQ identity.
2. Verify both accounts with your friend. Under **Cross-platform identity links**, pick or enter the full person reference for the other account, such as `discord:user:100000000000000001`. Use the actual entry in the directory. Channel IDs and bot IDs identify something else.
3. Select **Link account**. Check that the Discord identity now appears in the list. To remove a mistaken direct link, choose **Unlink** beside it.

![The WebUI with a sample QQ contact selected and a Discord person reference ready to link.](/assets/guides/link-en.webp)

## Try it with a cup of tea

> **Lin on QQ** Jasmine tea is my favorite.
>
> **Lin on Discord** Long shift. I could use a cup of tea.
>
> **One possible reply** Any of that jasmine left?

Pick something your friend is happy to discuss in both places. After the QQ exchange, check **Active impressions** for the preference before trying Discord. The [interactive memory example](/en/#memory) lets you inspect the source and try a correction.

**Will they always remember?** A Person Link lets impressions from both accounts come to mind together. What surfaces depends on the records, the current topic and how much fits in context. Your companion may also stay quiet.

**Does linking forward my DMs?** Linking identifies a person. It neither mirrors conversations nor grants permission to repeat a private remark. Consider who was meant to hear it. To block outgoing social actions in a conversation, set its [conversation policy](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/adr/0030-conversation-action-policies-and-ignored-actors.md) to `observe-only`. Incoming events are still recorded.
