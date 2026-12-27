# 在电脑上搭建自己的 AI 伙伴

[下载秋月 OS 桌面版](/?lang=zh#download)，给伙伴起个名字，接入能看图的模型，就能在「本地对话」里试聊。以后再接入订阅、影音或绘画应用，仍是同一个 TA。开启自主生活后，没人聊天时 TA 也能继续自己的兴趣。

## 先准备一个能看图的模型

桌面版自带运行环境，模型需要自己准备。云端服务通常需要 API Key，调用可能计费。想在本机推理，可以先在 Ollama 里部署支持图片输入的模型。主思考和复盘都需要看图能力，复盘默认沿用主模型。

![首次设置的第二步。选好模型服务商后，可以在保存前测试连接。](/assets/guides/start-zh.webp)

## 从安装到第一条消息

1. 选择 Windows、macOS 或 Linux 安装包。用 Mac 时在「关于本机」核对是 Apple 芯片还是 Intel。使用便携版时，先完整解压。
2. 打开「语言与角色」，选择语言，填名字，按「下一步」。想慢慢写人设，可以先保留默认设置。
3. 在「模型与密钥」选服务商和模型，按需填入密钥。用 Ollama 时，先点「测试连接」通过看图测试，再点「保存并继续」。
4. 在「启动与对话」选「启动并打开本地对话」。发一句「我最近在学拍夜景」，试着附上一张照片。没能打开对话时，到「运行总览 → 日志与追踪」查看原因。

本地对话不需要注册机器人账号。想让伙伴有东西可读，可以在「应用与账号」安装 RSS，添加[公开订阅源](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/online-life.zh.md#rss-订阅)，再去[生活记录](/guides/autonomous-life/)看看 TA 对什么感兴趣。

## 想让 TA 长期开着？

**用自己的电脑。** 关闭桌面窗口后，服务可以留在托盘里。要彻底退出，用托盘菜单。电脑关机后，本机上的伙伴也会停下来。

**用服务器或 NAS。** 把[官方 Compose 文件](/docker-compose.yml)放进空目录，先启动管理页并查看登录令牌。

```sh
QIUYUE_LANG=zh docker compose up -d qiuyue-webui
docker compose logs -f qiuyue-webui
```

按 Ctrl+C 退出日志。管理页在主机的 `127.0.0.1:8848`，远程访问用 SSH 隧道。用令牌登录，在「模型与凭据」保存视觉模型和密钥，再运行 `docker compose up -d`。升级时保留 `./docker-data`。

开发者可以按[源码部署步骤](https://github.com/Qiuyue-OS/Qiuyue/blob/main/README.zh.md#快速开始)选用仓库指定的 Node.js 版本，安装依赖、初始化并验证配置，再分别启动常驻进程和管理页。

**本地运行，聊天内容还会发出去吗？** 记忆保存在本机。使用云端模型时，发给模型的上下文会离开电脑。接入的外部应用也会与各自的平台通信。

查阅[桌面版向导](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/desktop.zh.md#三步快速上手)和[模型设置](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/usage.zh.md#模型)，或继续[接入 QQ 和 Discord](/guides/one-mind/)。
