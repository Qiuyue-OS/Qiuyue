# Set up *an AI companion* on your computer

[Download Qiuyue OS for desktop](/en/#download), name your AI companion and connect a vision model to start in Local Chat. Add feeds, video or drawing apps later. With autonomous life on, that same companion can pursue interests between conversations.

## Bring a model that can see images

The desktop app bundles the runtime. You supply the model. Cloud providers generally require an API key and may charge for calls. For local inference, first install a vision model in Ollama. Both everyday thinking and memory review need image input. Review uses the main model by default.

![Step two of the first-run wizard, with a provider picker, model list and Test connection button.](/assets/guides/start-en.webp)

## Send your first message

1. Choose the installer for Windows, macOS or Linux. On a Mac, check **About This Mac** for Apple silicon or Intel. If you prefer a portable build, extract the whole archive first.
2. Open **Identity**, choose a language, enter a name and select **Continue**. You can edit the persona later.
3. In **Model**, choose a provider and model and enter a key if required. For Ollama, pass the image check with **Test connection** before you select **Save & continue**.
4. Under **Start**, choose **Wake up & start chatting**. Try “I’m learning to take photos at night” with a picture you took. If the chat fails to open, check **Overview → Logs & trace**.

Local Chat needs no bot account. To give your companion something to read, install RSS in **Apps & accounts**, add a [public feed](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/online-life.md#rss-subscriptions) and check [Life chronicle](/en/guides/autonomous-life/) later to see what caught their attention.

## Where should it run overnight?

**On your computer.** Closing the desktop window leaves the service in the system tray. Quit from the tray to stop it. Turning off the computer stops the local service too.

**On a server or NAS.** Save the [official Compose file](/docker-compose.yml) in an empty directory. From there, start the management service and find the login token in its logs.

```sh
docker compose up -d qiuyue-webui
docker compose logs -f qiuyue-webui
```

Press Ctrl+C to leave the logs. Open `127.0.0.1:8848` on the host or use an SSH tunnel for remote access. Sign in with the token, save a vision model and key under **Models & keys**, then run `docker compose up -d`. Keep `./docker-data` when upgrading.

Developers can [run from source](https://github.com/Qiuyue-OS/Qiuyue/blob/main/README.md#quick-start) with the repository’s Node.js version. Install dependencies, initialize and validate the configuration, then start the daemon and WebUI separately.

**Does running locally keep every message on my computer?** Memories live on disk. When you use a cloud model, the context sent to that model leaves your computer. External apps also communicate with their platforms.

See the [desktop walkthrough](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/desktop.md#three-step-first-run) and [model settings](https://github.com/Qiuyue-OS/Qiuyue/blob/main/docs/usage.md#models), or [connect QQ and Discord](/en/guides/one-mind/).
