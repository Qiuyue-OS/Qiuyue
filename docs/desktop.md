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
> Updates reuse the existing install folder and preserve `%APPDATA%\QiuyueOS`; interactive uninstall asks before removing `%APPDATA%\QiuyueOS` (defaulting to Keep). The installer embeds the WebView2 bootstrapper for older Windows 10 systems without WebView2; any error pops up an explicit message instead of closing silently.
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

The desktop client starts the local management service and signs in automatically. Ready profiles with Local Chat open in **Now**. Select **Manage** for the runtime overview. To start there instead, change the launch preference in **Configuration → Desktop settings**. If startup or sign-in is interrupted, select **Retry** or **Retry sign-in**. The startup screen also offers technical details.

On first launch the installed edition protects credentials with the system account. The portable edition asks for a vault password. Confirm migration for existing plaintext credentials. Lost passwords cannot be recovered. [Export credentials separately](usage.md#credential-vault) before moving to another computer. Life Snapshots exclude credentials.

Desktop launch items run after login. A password vault waits for input and the tray shows its locked state. A Linux login keyring may also require unlocking. For Linux installations that need to run before login, use [user services](usage.md#unattended-linux-startup).

1. Choose a language, persona and name. Write your own persona, preview an imported card or text file, or choose **Open backups** to migrate an existing life. **Continue** prepares starter files and Local Chat, preserving existing credentials and persona files.
2. In **Model**, sign in with DeepSeek or ChatGPT. For API keys and local servers, select **Custom endpoint** to reveal **Online services**, **Local models**, and **Custom**. The manual form opens first. Check the URL and API format before entering your key. **Fetch models** reads the endpoint’s list. Switching endpoints clears an unsaved key. Choose a model with image input and select **Save & continue**. Local models must first pass **Test connection** to verify image input.
3. In **Start**, check the name, model and service status. **Start & open Now** checks both service readiness and Local Chat availability. Retry if needed, or use **Overview → Logs & trace** for diagnostics. **Open panel** goes directly to the panel.

Setup resumes from the saved files. After **Set up later**, use **Overview** to continue. Repair damaged configuration under **Configuration → Raw JSON**. For a damaged credential file, open the data folder and repair it, or correct the `credentialsFile` path. Keep the original credentials.

### Proxy and startup

- Use setup or **Configuration → Desktop** to follow the system proxy, enter a manual proxy, or connect directly. Loopback addresses bypass the proxy. New management requests use the applied proxy immediately. The client waits up to 15 minutes to restart its managed service when idle. Cancel the wait in **Overview**. A stopped service stays stopped.
- **Open Qiuyue OS at login** controls the OS login item. **Start the service when Qiuyue OS opens** controls the managed service and takes effect after **Save desktop settings**.
- Windows setup accepts `/S` for silent mode, `/P` for passive mode, `/NS` to skip shortcuts and `/NOAUTORUN` to suppress automatic launch after interactive installation. Silent and passive modes only request launch with `/R`. Put `/D=<path>` last to select a folder.

## System Tray, Offline Apps & Upgrades

- Select **Desk companion and alerts** in the top bar of the main window. **Desk companion** pins the current window in compact mode. Press Escape or use the restore button to return. [Private message alerts](usage.md#private-chat) require opt-in and omit names and message text. **Mini Chat** in the tray opens your primary private chat in a separate window. Pinning and delivery depend on the window manager, permissions and installation.

- **Close to tray:** Closing the window minimizes Qiuyue OS to the system tray so the digital life keeps running in the background. Right-click the tray icon to pause/resume, toggle launch-at-login (off by default), open the data folder, or quit cleanly.
- The startup screen, tray and Mini Chat use the profile’s interface language. They follow the system language if the setting is missing or unreadable. Quit from the tray and reopen the app to apply a language change.
- If the tray says **Model unavailable**, open the workbench and check the model settings. **Model temporarily unavailable** means the app will retry automatically. **Daily budget exhausted** means thinking will resume when the daily allowance resets.
- **Offline official packages:** Install any of the 11 bundled official packages (`local-chat`, `discord`, `telegram`, `qq-bot`, `rss`, `youtube`, `bilibili`, `xiaohongshu`, `music`, `voice-tts`, `mcp-bridge`) offline with one click under **Apps → App marketplace**, or install external `.tgz`/local packages using the bundled `npm`.
- **Optional `ffmpeg`:** Video clipping/stills remain optional; if `ffmpeg` is on your system `PATH` it is used automatically, otherwise chat, vision, memory, and drawing continue unaffected.
- Before upgrading from 0.1, create and verify a [Life Snapshot](usage.md#life-snapshot-backup-and-offline-restore). Keep the old program and credentials separately. Quit from the tray before upgrading. Extract portable builds to a new folder and move `userdata/` only after exiting the old version. For a rollback, preserve a copy of current data, stop the management service and daemon, then use the previous version to restore the pre-upgrade snapshot and credentials in a separate directory.
- **Safe upgrades & data paths:**
  - Installed builds store user data in `%APPDATA%\QiuyueOS` (Windows), `~/Library/Application Support/QiuyueOS` (macOS), or `~/.local/share/qiuyue-os` (Linux). Running a newer installer upgrades in place without touching memories or settings.
  - Portable builds detect `portable.flag` and store everything inside sibling `userdata/`.
  - Separate digital lives run in isolated directories via `--data-dir <path>` or separate portable folders ([ADR-0034](adr/0034-digital-life-operating-system-architecture.md)).
  - Launch at login is set separately for each isolated data directory. If you enabled it in an earlier preview, check the original login item before enabling it for a custom profile. Older entries without a directory argument still launch the default profile. Disable the old entry before moving a portable folder and enable it again from the new location.
