# Set up *an AI companion* on your computer

[Download Qiuyue OS for desktop](/en/#download), name your AI companion and connect a vision model to start in Local Chat. Add feeds, video or drawing apps later. With autonomous life on, that same companion can pursue interests between conversations.

## Bring a model that can see images

The desktop app bundles the runtime. You supply the model. Cloud providers generally require an API key and may charge for calls. For local inference, first install a vision model in Ollama. Both everyday thinking and memory review need image input. Review uses the main model by default.

![Step two of the first-run wizard, with a provider picker, model list and Test connection button.](/assets/guides/start-en.webp)

## Send your first message

1. Choose the installer for Windows, macOS or Linux. On a Mac, check **About This Mac** for Apple silicon or Intel. If you prefer a portable build, extract the whole archive first.
2. Open **Identity**, choose a language, enter a name and select **Continue**. You can edit the persona later.
3. In **Model**, choose a provider and model and enter a key if required. For Ollama, pass the image check with **Test connection** before you select **Save & continue**.
4. Under **Start**, choose **Start & open Now**. In **Recent chat** on the Now page, send “I’m learning to take photos at night” with a picture you took. If startup fails, check **Overview → Logs & trace**.

Local Chat needs no bot account. To give your companion something to read, install RSS under **Apps → App marketplace**, add a [public feed](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/online-life.md#rss-subscriptions) and check [Life chronicle](/en/guides/autonomous-life/) later to see what caught their attention.

## Where should it run overnight?

**On your computer.** Closing the desktop window leaves the service in the system tray. Quit from the tray to stop it. Turning off the computer stops the local service too.

**Install on a server or NAS with one command.** Run this in a shell on a host with Docker and curl. The [installer](https://github.com/Qiuyue-OS/Qiuyue/blob/main/website/install.sh) pulls `ghcr.io/qiuyue-os/qiuyue:latest` from GitHub Container Registry (GHCR) for Linux amd64 or arm64.

```sh
curl -fsSL https://qiuyue-os.github.io/install.sh | sh
```

By default the WebUI listens only on the host’s `127.0.0.1:8848`. For remote access, run `ssh -N -L 8848:127.0.0.1:8848 user@server` on your computer with your username and server address. Keep the tunnel open.

Open `http://127.0.0.1:8848` and sign in with the printed token. Choose a vision model, enter a key if required and select **Wake up & start chatting**. Keep both Docker volumes. `qiuyue-data` stores configuration and memories, and `qiuyue-vault` stores the unlock key for new installations. After a container restart, use `docker logs qiuyue` to see the latest sign-in instructions.

If port 8848 is busy on first install, replace the final `| sh` with `| QIUYUE_PORT=18848 sh` and use the address and port printed in the terminal. Running the installer again reuses the existing container and port.

**Deploy manually with Docker Compose.** To store data in a host directory, use this method instead. Save the [official Compose file](/docker-compose.yml) in an empty directory and run these commands there.

```sh
docker pull ghcr.io/qiuyue-os/qiuyue:latest
docker compose up -d qiuyue-webui
docker compose logs -f qiuyue-webui
```

Copy the current token and press Ctrl+C to leave the logs. Sign in as above, save your model and key and run `docker compose up -d` in the same directory. Keep `./docker-data`, the Compose project name and its `qiuyue-vault` volume when upgrading. 0.5.0 cannot open a database from 0.4.0 or earlier, so read [Upgrading](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/upgrading.md) before moving from one of those.

Developers can [run from source](https://github.com/Qiuyue-OS/Qiuyue/blob/main/README.md#quick-start) with the repository’s Node.js version. Install dependencies, initialize and validate the configuration, then start the daemon and WebUI separately.

**Does running locally keep every message on my computer?** Memories live on disk. When you use a cloud model, the context sent to that model leaves your computer. External apps also communicate with their platforms.

See the [desktop walkthrough](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/desktop.md#three-step-first-run) and [model settings](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/usage.md#models), or [connect QQ and Discord](/en/guides/one-mind/).
