# Desktop Client & One-Click Packages

Qiuyue OS ships a lightweight **Tauri v2 desktop client** and matching **portable bundles** for Windows, macOS, and Linux. Each package bundles Node.js 24 (including `npm`) and 11 pre-built zero-dependency official App packages so you can start chatting locally in minutes without touching a terminal.

## Downloads

Download the latest release from [GitHub Releases](https://github.com/Qiuyue-OS/Qiuyue/releases):

| Platform | Installer (Recommended) | Portable Archive |
| --- | --- | --- |
| **Windows (x64)** | `QiuyueOS-*-win-x64-setup.exe` | `QiuyueOS-*-win-x64-portable.zip` |
| **macOS (Apple Silicon)** | `QiuyueOS-*-macos-arm64.dmg` | `QiuyueOS-*-macos-arm64-portable.tar.gz` |
| **macOS (Intel)** | `QiuyueOS-*-macos-x64.dmg` | `QiuyueOS-*-macos-x64-portable.tar.gz` |
| **Linux (x64)** | `QiuyueOS-*-linux-x64.AppImage` / `.deb` | `QiuyueOS-*-linux-x64-portable.tar.gz` |

> **Windows one-click install:** Double-click `QiuyueOS-*-win-x64-setup.exe` to install directly into `%LOCALAPPDATA%\Qiuyue OS` with no UAC prompt or wizard steps—it creates Start Menu and Desktop shortcuts and launches Qiuyue OS automatically. Re-running a newer setup upgrades in place without touching memories or settings. Silent deployment flags (`/S`, `/D=<path>`, `/NS`, `/NOAUTORUN`, `/R`) remain supported.
>
> Extract portable archives completely into a regular folder before launching.

## Opening an unsigned build for the first time

Continue only if you trust the [official release](https://github.com/Qiuyue-OS/Qiuyue/releases) and the download matches `SHA256SUMS.txt`. Stop if the checksum differs or the system reports damage or malware.

Run the command for your platform in the download folder. Compare the SHA-256 value with the entry for the same filename in the release’s `SHA256SUMS.txt`.

| Platform | Command |
| --- | --- |
| Windows (PowerShell) | `Get-FileHash .\QiuyueOS-* -Algorithm SHA256` |
| macOS | `shasum -a 256 QiuyueOS-*` |
| Linux | `sha256sum QiuyueOS-*` |

![First launch on Windows SmartScreen (left) and macOS Privacy & Security (right)](assets/first-launch.svg)

- **Windows (SmartScreen)** — When “Windows protected your PC” appears, choose **More info**, check the app filename and select **Run anyway**.
- **macOS (Gatekeeper)** — Try opening `Qiuyue OS.app` once. If macOS cannot verify the developer, dismiss the warning. In **System Settings → Privacy & Security**, find Qiuyue OS, click **Open Anyway** and confirm. See [Apple Support](https://support.apple.com/en-us/102445).

## Three-Step First Run

1. **Language & Resident Identity:** Pick English or Chinese and name your digital life. Starter `config.json`, `persona.md`, `credentials.json`, and `local-chat` are prepared automatically.
2. **Vision-Capable Model & Key:** Onboarding dynamically loads **30+ vision-capable providers** from the embedded Pi model catalog (automatically updated with Pi) and verifies image input via **Test connection**:
   - **Global & unified gateways:** Google Gemini, OpenAI, Anthropic Claude, OpenRouter, OpenCode Zen / Go, xAI, Mistral, Groq, NVIDIA, Together, Fireworks, and more via **More built-in Pi providers**.
   - **Direct mainland China providers (no proxy needed):** DeepSeek, Moonshot AI (Kimi CN), Qwen Token Plan CN, Z.AI / Zhipu GLM (CN), MiniMax CN, and Xiaomi MiMo CN.
   - **Local & custom endpoints:** Local Ollama (`qwen2.5vl:7b` / `gemma3:12b`, zero API cost) or any custom OpenAI-compatible vision API (with quick-fill templates and one-click `/models` listing).
   - **System proxy:** The desktop app automatically inherits OS system proxies (such as Clash/v2rayN) while bypassing loopback (`127.0.0.1`, `localhost`). You can switch between Follow System, Manual Proxy, and Direct in onboarding or **Configuration**.
   - New management requests use the new proxy immediately. The desktop client waits up to 15 minutes for its running daemon to become idle before restarting it. You can cancel the wait in **Overview**. A stopped daemon stays stopped. If the wait expires or you cancel it, the daemon picks up the proxy on its next start.
3. **Wake Up & Chat:** Click **Wake up & start chatting** to start the managed background runtime and open Local Chat immediately.

## System Tray, Offline Apps & Upgrades

- **Close to tray:** Closing the window minimizes Qiuyue OS to the system tray so the digital life keeps running in the background. Right-click the tray icon to pause/resume, toggle launch-at-login (off by default), open the data folder, or quit cleanly.
- **Offline official packages:** Install any of the 11 bundled official packages (`local-chat`, `discord`, `telegram`, `qq-bot`, `rss`, `youtube`, `bilibili`, `xiaohongshu`, `music`, `voice-tts`, `mcp-bridge`) offline with one click under **Apps**, or install external `.tgz`/local packages using the bundled `npm`.
- **Optional `ffmpeg`:** Video clipping/stills remain optional; if `ffmpeg` is on your system `PATH` it is used automatically, otherwise chat, vision, memory, and drawing continue unaffected.
- **Safe upgrades & data paths:**
  - Installed builds store user data in `%APPDATA%\QiuyueOS` (Windows), `~/Library/Application Support/QiuyueOS` (macOS), or `~/.local/share/qiuyue-os` (Linux). Running a newer installer upgrades in place without touching memories or settings.
  - Portable builds detect `portable.flag` and store everything inside sibling `userdata/`.
  - Separate digital lives run in isolated directories via `--data-dir <path>` or separate portable folders ([ADR-0034](adr/0034-digital-life-operating-system-architecture.md)).
  - Launch at login is set separately for each isolated data directory. If you enabled it in an earlier preview, check the original login item before enabling it for a custom profile. Older entries without a directory argument still launch the default profile. Disable the old entry before moving a portable folder and enable it again from the new location.
