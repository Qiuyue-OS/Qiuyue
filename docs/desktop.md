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

> Double-click the **Windows installer** to launch a zero-wizard compact progress window (no UAC prompt), installing for the current user into `%LOCALAPPDATA%\Qiuyue OS`, then automatically closing and opening Qiuyue OS. If a shortcut or automatic launch fails, a dialog shows the exact path to `qiuyue-os-desktop.exe`.
>
> Updates reuse the existing install folder and keep the files in `%APPDATA%\QiuyueOS` (0.5.0 [does not open a database from 0.4.0 or earlier](#data-upgrades-and-multiple-lives)); interactive uninstall asks before removing `%APPDATA%\QiuyueOS` (defaulting to Keep). The installer embeds the WebView2 bootstrapper for older Windows 10 systems without WebView2; any error pops up an explicit message instead of closing silently.
>
> Extract portable archives completely into a regular folder before launching.

### System requirements

| Platform | Requirements |
| --- | --- |
| **Windows** | Windows 10 or later, x64. The app needs the Microsoft Edge WebView2 runtime. The installer downloads it if it is missing. The portable archive does not. |
| **macOS** | macOS 13.5 or later, Apple Silicon or Intel. |
| **Linux** | x64 with WebKitGTK 4.1. Packages are built on Ubuntu 22.04, so older distributions may not run them. |

Node.js is included. You do not need to install it.

### Installing on Linux

Run the commands in the download folder.

For the `.deb` package on Debian, Ubuntu and related distributions, install it and then start **Qiuyue OS** from the application menu.

```sh
sudo apt install ./QiuyueOS-*-linux-x64.deb
```

For the AppImage, make it executable and run it.

```sh
chmod +x QiuyueOS-*-linux-x64.AppImage
./QiuyueOS-*-linux-x64.AppImage
```

For the portable archive, unpack it and run `qiuyue-os` inside the folder.

```sh
tar -xzf QiuyueOS-*-linux-x64-portable.tar.gz
./QiuyueOS-*-linux-x64-portable/qiuyue-os
```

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

The desktop client starts the local management service and signs in automatically. Ready profiles with Local Chat open in **Now**. Select **Manage** for the runtime overview. To start there instead, change the launch preference in **Configuration → Desktop**. If startup or sign-in is interrupted, select **Retry** or **Retry sign-in**. The startup screen also offers technical details.

On first launch the installed edition protects credentials with the system account. The portable edition asks for a vault password. Confirm migration for existing plaintext credentials. Lost passwords cannot be recovered. [Export credentials separately](usage.md#credential-vault) before moving to another computer. Life Snapshots exclude credentials.

Desktop launch items run after login. A password vault waits for input and the tray shows its locked state. A Linux login keyring may also require unlocking. For Linux installations that need to run before login, use [user services](usage.md#unattended-linux-startup).

1. Choose a language, persona and name. Write your own persona, preview an imported card or text file, or choose **Open backups** to move an existing life from a snapshot made by 0.5.0 or later. **Continue** prepares starter files and Local Chat, preserving existing credentials and persona files.
2. In **Model**, sign in with DeepSeek or ChatGPT, or use [device sign-in for GitHub Copilot, Grok or Kimi Code](usage.md#github-copilot-grok-and-kimi-code). Open the verification link and confirm the code in your browser. Pi may enable additional Copilot models in your GitHub account. For API keys and local servers, select **Custom endpoint** to reveal **Online services**, **Local models**, and **Custom**. The manual form opens first. Check the URL and API format before entering your key. **Fetch models** reads the endpoint’s list. Switching endpoints clears an unsaved key. Choose a model with image input and select **Save & continue**. Local models must first pass **Test connection** to verify image input.
3. In **Start**, check the name, model and service status. **Start & open Now** checks both service readiness and Local Chat availability. Retry if needed, or use **Overview → Logs & trace** for diagnostics. **Open panel** goes directly to the panel.

Setup resumes from the saved files. After **Set up later**, use **Overview** to continue. Repair damaged configuration under **Configuration → Raw JSON**. For a damaged credential file, open the data folder and repair it, or correct the `credentialsFile` path. Keep the original credentials.

### Proxy and startup

- Use setup or **Configuration → Desktop** to follow the system proxy, enter a manual proxy, or connect directly. Loopback addresses bypass the proxy. New management requests use the applied proxy immediately. The client waits up to 15 minutes to restart its managed service when idle. Cancel the wait in **Overview**. A stopped service stays stopped.
- **Open Qiuyue OS at login** controls the OS login item. **Start the service when Qiuyue OS opens** controls the managed service and takes effect after **Save desktop settings**.
- Windows setup accepts `/S` for silent mode, `/P` for passive mode, `/NS` to skip shortcuts and `/NOAUTORUN` to suppress automatic launch after interactive installation. Silent and passive modes only request launch with `/R`. Put `/D=<path>` last to select a folder.

## Everyday Use and the Tray

- Select **Desk companion and alerts** in the top bar of the main window. **Desk companion** pins the current window in compact mode. Press Escape or use the restore button to return. [Private message alerts](usage.md#private-chat) require opt-in and omit names and message text. **Toggle Mini Chat** in the tray opens your primary private chat in a separate window. Pinning and delivery depend on the window manager, permissions and installation.
- **Close to tray:** Closing the window hides Qiuyue OS in the system tray, and the digital life keeps running. A notice says so the first time. Click the tray icon to reopen the window. The tray menu shows the current state and lets you open the window or Mini Chat, pause or resume thinking, toggle launch at login (off by default), open the data folder and quit.
- The Linux tray icon uses the StatusNotifierItem protocol. If your desktop does not support it, no icon appears. With an installed build, start Qiuyue OS again to bring a closed window back.
- The startup screen, tray and Mini Chat use the profile’s interface language. They follow the system language if the setting is missing or unreadable. Quit from the tray and reopen the app to apply a language change.
- If the tray says **Model unavailable**, open the workbench and check the model settings. **Model temporarily unavailable** means the app will retry automatically. **Daily budget exhausted** means thinking will resume when the daily allowance resets.
- **Offline official packages:** Install any of the 11 bundled official packages (`local-chat`, `discord`, `telegram`, `qq-bot`, `rss`, `youtube`, `bilibili`, `xiaohongshu`, `music`, `voice-tts`, `mcp-bridge`) offline with one click under **Apps → App marketplace**, or install external `.tgz`/local packages using the bundled `npm`.
- **Optional `ffmpeg`:** Video clipping and stills are optional. The client does not include `ffmpeg`. If it is on your system `PATH` it is used automatically. Without it, chat, vision, memory and drawing work as usual.

## Data, Upgrades and Multiple Lives

- **Installed builds** store user data in `%APPDATA%\QiuyueOS` (Windows), `~/Library/Application Support/QiuyueOS` (macOS) or `~/.local/share/qiuyue-os` (Linux).
- **Portable builds** detect `portable.flag` and store everything inside the sibling `userdata/` folder.
- **Upgrading:** Read [Upgrading](upgrading.md#desktop) before you replace the program. Quit from the tray and copy your data folder so that you can go back. An installed build upgrades in place: run the newer installer on Windows, replace the app on macOS, or install the newer `.deb` or AppImage on Linux. The data folder stays where it is. 0.5.0 cannot open a database made by 0.4.0 or earlier: its pages show `Unsupported database format` and the service does not start. Settings, persona and credentials carry over, but memories and chat history do not, so either keep your old version or [start with a new database](upgrading.md#start-with-a-new-database). For a portable build, extract the new version into a new folder and move `userdata/` into it after the old app has exited. Then select **Update official apps** under **Apps → App marketplace**.
- **Update checks:** When the panel loads, the app asks GitHub for the latest release and shows a download link if there is a newer one. You can also select **Check for updates** under **Configuration → Desktop**. The app does not install updates itself.
- **Moving to another computer:** Quit and copy the whole portable folder, or create a Life Snapshot with **Maintenance → Backup & restore → Hot backup…** and [restore it](usage.md#life-snapshot-backup-and-offline-restore) on the other computer. Snapshots leave out credentials and App packages, so [export your credentials](usage.md#credential-vault) separately and reinstall your Apps there.
- **Multiple digital lives** run in isolated directories through `--data-dir <path>` or separate portable folders ([ADR-0034](adr/0034-digital-life-operating-system-architecture.md)).
- Launch at login is set separately for each isolated data directory. If you enabled it in an earlier preview, check the original login item before enabling it for a custom profile. Older entries without a directory argument still launch the default profile. Disable the old entry before moving a portable folder and enable it again from the new location.
