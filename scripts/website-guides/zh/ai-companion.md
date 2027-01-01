# 在电脑上搭建自己的 AI 伙伴

[下载秋月 OS 桌面版](/?lang=zh#download)，给伙伴起个名字，接入能看图的模型，就能在「本地对话」里试聊。以后再接入订阅、影音或绘画应用，仍是同一个 TA。开启自主生活后，没人聊天时 TA 也能继续自己的兴趣。

## 先准备一个能看图的模型

桌面版自带运行环境，模型需要自己准备。云端服务通常需要 API Key，调用可能计费。想在本机推理，可以先在 Ollama 里部署支持图片输入的模型。主思考和复盘都需要看图能力，复盘默认沿用主模型。

![首次设置的第二步。选好模型服务商后，可以在保存前测试连接。](/assets/guides/start-zh.webp)

## 从安装到第一条消息

1. 选择 Windows、macOS 或 Linux 安装包。用 Mac 时在「关于本机」核对是 Apple 芯片还是 Intel。使用便携版时，先完整解压。
2. 在「初次见面」这一步选择语言，填名字，点「下一步」。想慢慢写人设，可以先保留默认设置。
3. 在「选择模型」这一步选服务商和模型，按需填入密钥。用 Ollama 时，先点「测试连接」通过看图测试，再点「保存并继续」。
4. 在「开启生活」点**启动并打开「此刻」**。进入「此刻」页后，在「最近对话」里发一句「我最近在学拍夜景」，试着附上一张照片。启动不成功时，到「运行总览 → 日志与追踪」查看原因。

本地对话不需要注册机器人账号。想让伙伴有东西可读，可以在「应用 → 应用市场」安装 RSS，添加[公开订阅源](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/online-life.zh.md#rss-订阅)，再去[生活记录](/guides/autonomous-life/)看看 TA 对什么感兴趣。

## 想让 TA 长期开着？

**用自己的电脑。** 关闭桌面窗口后，服务可以留在托盘里。要彻底退出，用托盘菜单。电脑关机后，本机上的伙伴也会停下来。

**在服务器或 NAS 上一键安装。** 准备好 Docker 和 curl，在主机的终端中运行下面的命令。[安装脚本](https://github.com/Qiuyue-OS/Qiuyue/blob/main/website/install.sh)会从 GitHub 容器镜像库（GHCR）自动拉取 `ghcr.io/qiuyue-os/qiuyue:latest`，支持 Linux amd64 和 arm64。

```sh
curl -fsSL https://qiuyue-os.github.io/install.sh | sh -s -- zh
```

管理页默认只在主机的 `127.0.0.1:8848` 开放。远程部署时，在自己的电脑上运行 `ssh -N -L 8848:127.0.0.1:8848 user@server`，将 `user@server` 换成自己的用户名和服务器地址，保持连接。

打开 `http://127.0.0.1:8848`，用终端里的令牌登录。按向导选好能看图的模型，按需填入密钥，点「启动并开始聊天」。配置和记忆保存在 `qiuyue-data` 卷，新装时，凭据库密钥保存在 `qiuyue-vault` 卷。请保留两个卷。容器重启后，可用 `docker logs qiuyue` 查看最新的登录提示。

首次安装时，如果端口 8848 已在使用，把命令末尾的 `| sh -s -- zh` 换成 `| QIUYUE_PORT=18848 sh -s -- zh`，按终端提示的地址和端口访问。再次运行安装命令会使用原来的容器和端口。

**手动用 Docker Compose 部署。** 如果希望将数据保存在主机目录中，可以改用这种方式。把[官方 Compose 文件](/docker-compose.yml)放进空目录，在该目录中运行以下命令。

```sh
docker pull ghcr.io/qiuyue-os/qiuyue:latest
QIUYUE_LANG=zh docker compose up -d qiuyue-webui
docker compose logs -f qiuyue-webui
```

复制本次启动的登录令牌，按 Ctrl+C 退出日志。按上面的方式登录管理页，保存模型和密钥后，回到同一目录运行 `docker compose up -d`。升级时保留 `./docker-data`、原 Compose 项目名称和对应的 `qiuyue-vault` 密钥卷。0.5.0 打不开 0.4.0 及更早版本的数据库，从这些版本升级前先看[升级指南](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/upgrading.zh.md)。

开发者可以按[源码部署步骤](https://github.com/Qiuyue-OS/Qiuyue/blob/main/README.zh.md#快速开始)选用仓库指定的 Node.js 版本，安装依赖、初始化并验证配置，再分别启动常驻进程和管理页。

**本地运行，聊天内容还会发出去吗？** 记忆保存在本机。使用云端模型时，发给模型的上下文会离开电脑。接入的外部应用也会与各自的平台通信。

查阅[桌面版向导](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/desktop.zh.md#三步快速上手)和[模型设置](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/usage.zh.md#模型)，或继续[接入 QQ 和 Discord](/guides/one-mind/)。
