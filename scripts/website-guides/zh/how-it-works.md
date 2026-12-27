# 秋月 OS 的工作原理

秋月 OS 的一个内核实例承载一位数字生命。聊天、阅读和绘画应用可以同时接收事件，同一个 TA 带着自己的经历在它们之间切换注意力。开启自主生活后，没人在聊天，内核也能唤醒 TA 继续自己的计划。

只想先聊聊，可以直接看[桌面上手步骤](/guides/ai-companion/)。下面跟着一条消息看内核怎么工作。

## 当阅读碰上群消息

1. **接收。** TA 正在读一篇文章。Discord 应用收到了几句话，内核仍能记录它们。短时间内到达的内容可以合在一起理解。
2. **判断。** 普通消息通常在下一次判断时进入视野。如果 TA 正在参与那个会话，直接点名或回复 TA 的新消息可能让这轮思考提前结束，带着新内容重新决定。
3. **行动。** TA 可以接着读、保持沉默，或调用应用工具回话。应用已经开始执行的动作有自己的结果，重新思考不会倒转已经发出的消息。

有个细节值得在[注意力设计记录](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/adr/0002-single-attention-with-continuous-perception.md)里看。新消息可以改变决定，但连续打断有上限，否则聊得越快，TA 越难说完一句话。

## 工程师从哪三层入手？

- **应用层**通过 [App SDK v3](https://github.com/Qiuyue-OS/Qiuyue/blob/main/sdk/app-sdk/README.md) 提交事件，提供工具。一个应用可以支持多个账号实例。会话标识包含平台账号，保留消息来自哪个群、频道或私聊。
- **内核**负责身份、注意力调度、记忆和行动记录。SQLite 在本地保存经历。模型每次读到的工作上下文容量有限，旧内容可以压缩，相关经历以后还能查阅。[回想逻辑](https://github.com/Qiuyue-OS/Qiuyue/blob/main/src/recall.ts)让已关联的人物标识共享一份印象篇幅预算。
- **管理层**包括 WebUI、终端界面和命令行。管理网页和常驻进程分别运行。暂停、恢复和修改核心人设都走管理界面。即使管理员在群里说「暂停」，也只是社交请求。

## 发送超时要重发吗？

先核实结果。平台可能已收下消息，只是回执没回来。内核保留[结果未知](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/adr/0008-preserve-unknown-action-outcomes.md)这一状态，便于核对目标会话和行动记录，避免重复发送。

**怎样限制群里的参与？** 用 `addressed-only` 让没点名的闲聊不触发思考，用 `observe-only` 禁止对该会话执行社交写操作。两种策略都保留感知记录，也不会把记忆分成两套。

继续阅读[三层架构决策](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/adr/0034-digital-life-operating-system-architecture.md)、[会话与人物标识](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/apps.zh.md#规范会话与人物标识)和[跨平台关联实操](/guides/one-mind/)。
