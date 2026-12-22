# 桌面客户端与小白一键包指南

秋月 OS 提供面向 Windows、macOS 与 Linux 的轻量 **Tauri 桌面客户端** 与 **免安装便携一键包**。内嵌 Node.js 24 运行时与 11 个零依赖官方应用包，无需安装命令行环境，双击即可在 3 分钟内唤醒你的本地数字生命。

## 下载版本选择

前往 [GitHub Releases](https://github.com/dixiatielu/Qiuyue/releases) 下载对应平台的产物：

| 平台 | 标准安装包（推荐） | 免安装便携版（U 盘 / 无安装权限） |
| --- | --- | --- |
| **Windows (x64)** | `QiuyueOS-*-win-x64-setup.exe` | `QiuyueOS-*-win-x64-portable.zip` |
| **macOS (Apple Silicon / M 系列)** | `QiuyueOS-*-macos-arm64.dmg` | `QiuyueOS-*-macos-arm64-portable.tar.gz` |
| **macOS (Intel)** | `QiuyueOS-*-macos-x64.dmg` | `QiuyueOS-*-macos-x64-portable.tar.gz` |
| **Linux (x64)** | `QiuyueOS-*-linux-x64.AppImage` / `.deb` | `QiuyueOS-*-linux-x64-portable.tar.gz` |

> 使用便携版压缩包时，请先**完整解压到普通文件夹**再双击启动，不要在压缩软件预览窗口内直接打开。

## 首次打开的系统安全提示（预览版未签名说明）

当前开源版本尚未配置商业代码签名证书，首次安装或打开时操作系统会弹出常规安全确认，可按以下方式放行：

- **Windows（Microsoft Defender SmartScreen）**：
  1. 弹出蓝色「Windows 已保护你的电脑」提示时，点击左侧的 **更多信息（More info）**。
  2. 点击下方出现的 **仍要运行（Run anyway）** 即可正常安装或启动。
- **macOS（Gatekeeper，含 macOS 15 Sequoia 及以上）**：
  1. 双击打开若提示「无法验证开发者」或「已损坏」，先点击 **完成 / 好** 关闭弹窗。
  2. 打开 **系统设置 → 隐私与安全性**，向下滚动到安全提示处点击 **仍要打开（Open Anyway）** 并输入密码确认（较早版本 macOS 也可直接在访达右键 `Qiuyue OS.app` → **打开**）。
  3. 或在终端执行一条命令移除隔离属性：
     ```bash
     xattr -dr com.apple.quarantine "/Applications/Qiuyue OS.app"
     ```
- **校验下载完整性（推荐）**：每个正式 Release 都附带 `SHA256SUMS.txt`，可在终端核对哈希值：
  - Linux：`sha256sum -c SHA256SUMS.txt --ignore-missing`
  - macOS：`shasum -a 256 -c SHA256SUMS.txt --ignore-missing`
  - Windows PowerShell：`Get-FileHash .\QiuyueOS-*.exe -Algorithm SHA256`

## 三步快速上手

首次启动后会自动进入极简 3 步引导向导：

1. **选择语言与角色名**：选择简体中文或 English，给你的数字生命起名（也可先沿用内置示例人设）；向导会自动创建配置、受限权限的凭据文件并启用内置 **本地对话（`local-chat`）**。
2. **连接支持视觉的模型与密钥**：向导动态读取内置 Pi 模型目录中的 **30+ 家视觉供应商**（随底层目录自动更新），选择支持图片输入的模型并点击 **测试连接**：
   - **国内免代理直连**：内置 **DeepSeek**、**月之暗面 Kimi（国内）**、**通义千问（国内）**、**智谱 Z.AI（国内）**、**MiniMax（国内）**、**小米 MiMo（国内）** 等官方目录。
   - **海外与统一网关**：内置 **Google Gemini**、**OpenAI**、**Anthropic Claude**、**OpenRouter**、**OpenCode Zen / Go**、**xAI**、**Mistral**、**Groq**、**NVIDIA** 等，展开「更多内置供应商」即可直接切换。
   - **本地与自定义兼容接口**：内置 **本地 Ollama**（如 `qwen2.5vl:7b` / `gemma3:12b`，免费零接口费用）以及 **自定义 OpenAI 兼容视觉接口**（内置阿里云百炼/智谱/硅基流动快捷填入，并支持一键拉取远端 `/models` 模型列表）。
   - **国内网络代理**：使用海外模型时，客户端默认自动读取系统代理（如 Clash / v2rayN 的系统代理模式）并自动跳过本地地址；如遇超时，可直接在向导内切换「跟随系统 / 手动代理 / 直连」。
   - 切换代理后，管理页的新请求立即生效。客户端会等待自己启动的常驻进程空闲后再重启，最多等待 15 分钟。已停止的进程保持停止。可在「总览」取消等待。取消或超时后，常驻进程将在下次启动时使用新代理。
3. **唤醒并开始聊天**：点击 **唤醒 TA 并开始对话**，后台内核自动启动并直接进入本地双房间聊天界面。

## 日常使用与托盘常驻

- **关闭窗口不断线**：点击右上角 `×` 会将窗口最小化到系统托盘，数字生命仍在后台安静运行（首次关闭时会弹一次轻提示）。
- **系统托盘菜单**：单击托盘图标重新打开界面；右键可查看运行状态、**暂停/恢复思考**、开关 **开机自动启动**（默认关闭）、**打开数据目录**，或点击 **退出秋月 OS** 优雅停止后台进程。
- **离线一键扩展应用**：在 **应用与账号** 页面可直接零网络一键安装预置的 11 个官方应用包（`local-chat`、`discord`、`telegram`、`qq-bot`、`rss`、`youtube`、`bilibili`、`xiaohongshu`、`music`、`voice-tts`、`mcp-bridge`），也支持在同页面安装外部 `.tgz` 或本地目录应用包（内置精简 `npm`，零开发环境也能装外部包依赖）。
- **关于 `ffmpeg`**：视频切片与抽帧为可选功能，客户端不内置 `ffmpeg` 以保持轻巧。如系统 `PATH` 中已安装 `ffmpeg` 会自动启用，未安装不影响聊天、看图、画画与记忆。

## 数据存放、升级与多数字生命

- **标准安装版数据目录**：
  - Windows：`%APPDATA%\QiuyueOS`
  - macOS：`~/Library/Application Support/QiuyueOS`
  - Linux：`~/.local/share/qiuyue-os`

  下载新版安装包直接覆盖安装即可完成升级，**所有记忆、配置、人设与凭据都会完整保留**。客户端也会定期温和检查 GitHub Releases 新版本。
- **便携版数据目录**：同目录检测到 `portable.flag` 时，全部数据保存在同目录 `userdata/` 下。整个文件夹拷走即可迁移；升级时保留 `userdata/` 替换程序文件即可。
- **多数字生命隔离**：按 [ADR-0034](adr/0034-digital-life-operating-system-architecture.md)，如需同时维护多个独立数字生命，可复制多份便携版目录，或用启动参数 `--data-dir <路径>` 指定独立目录；日常迁移也可使用 **评测与诊断 → 生命快照** 备份恢复（快照严格不含密钥）。
- **开机自启动**按独立数据目录分别设置。若用过早期预览版，请在给自定义目录开启自启动前检查旧启动项，旧版未指定目录的启动项仍会打开默认实例。移动便携版文件夹前先关闭自启动，移动后再从新位置开启。
