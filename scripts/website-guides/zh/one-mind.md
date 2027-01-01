# 在 QQ 和 Discord *遇见同一个 AI 伙伴*

把 QQ 和 Discord 接入同一个秋月 OS 实例，两边和你聊天的，都是那位在空闲时读订阅、写日记的伙伴。要让 TA 认出两边的你，还需要管理员核实并关联你的两个账号。昵称相同不会自动关联。

## 先让伙伴接入两个平台

在同一个管理页打开「应用 → 应用市场」，安装 `qq-bot` 和 `discord`，分别添加并启用实例。密钥只填在管理界面，别发到聊天里。

- [QQ 官方机器人](https://github.com/Qiuyue-OS/Qiuyue/blob/main/packages/qq-bot/README.zh.md#配置)用 AppID 和 AppSecret。确认机器人获准进入目标群，先在群里 @ 它，检查能否收到消息。
- [Discord 机器人](https://github.com/Qiuyue-OS/Qiuyue/blob/main/packages/discord/README.zh.md#前置准备)用机器人的 User ID 和 Bot Token。邀请到服务器，授权查看目标频道和发言。要读取普通频道消息正文，还需开启 Message Content Intent。

保存后重启常驻进程，使两个应用的设置生效。请同一位朋友分别发一条能送达机器人的消息，确认两边都留下了互动记录。

## 再关联朋友的两个账号

1. 保持常驻进程运行，打开「记忆 → 人物与印象」。在列表中选中朋友的 QQ 身份。
2. 和本人核对两边的身份。在「跨平台身份关联」中选择或输入另一边完整的人物标识，例如 `discord:user:100000000000000001`。请使用列表里的真实标识，别填频道号或机器人 ID。
3. 点「关联账号」，检查列表中出现了对应的 Discord 身份。关联错了，可以在这条直接关联旁点「解除关联」。

![管理页实拍。选中演示用 QQ 身份后，在跨平台身份关联中填入 Discord 人物标识。](/assets/guides/link-zh.webp)

## 用一杯茶试试

> **QQ · 小林** 我最爱喝茉莉花茶。
>
> **Discord · 小林** 今天加班好累，想泡杯茶。
>
> **一种可能的回应** 那包茉莉花茶还有吗？

用双方都同意谈起的话题来试。在 QQ 聊过以后，先看「当前印象」里有没有这条偏好，再换到 Discord 试一次。你也可以在[首页的记忆演示](/?lang=zh#memory)里查看原话、修正印象。

**关联了就一定会想起吗？** 关联让两边的印象可以一起参与回想。当下话题、已有记录和可用篇幅都会影响结果，TA 也可能没接话。

**私聊会跟着转到群里吗？** 关联只确认身份，不会同步聊天记录，也不授予转述私聊的许可。能回想起来和适合说出口是两回事。需要禁止在某个会话发言时，设置[只观察策略](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/adr/0030-conversation-action-policies-and-ignored-actors.md) `observe-only`。该会话的事件仍会保存。
