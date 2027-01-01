# Upgrading and rolling back

[Back to README](../README.md) · [Operations manual](usage.md) · [简体中文](upgrading.zh.md)

How to move an installation to a newer release, and how to go back. Follow the section for the way you installed Qiuyue OS.

**Coming from 0.4.0 or earlier?** 0.5.0 does not open your existing database. Read [Upgrading from 0.4.0 or earlier](#upgrading-from-040-or-earlier-to-050) before you replace the program.

- [Back up first](#back-up-first)
- [One-line Docker install](#one-line-docker-install)
- [Docker Compose](#docker-compose)
- [From source and systemd](#from-source-and-systemd)
- [Desktop](#desktop)
- [Rolling back](#rolling-back)
- [Upgrading from 0.4.0 or earlier to 0.5.0](#upgrading-from-040-or-earlier-to-050)

## Back up first

Each recipe takes a backup with the version you are running. Going back needs:

- the configuration, persona, database and App data,
- the installed App packages,
- your credentials. A [Life Snapshot](usage.md#life-snapshot-backup-and-offline-restore) leaves out credentials and App code, so it is not enough on its own.

The copies contain secrets. Keep them private.

An upgrade normally keeps your data: the new version reads the same configuration and database. Upgrading from 0.4.0 or earlier to 0.5.0 is the exception: 0.5.0 [refuses the old database](#upgrading-from-040-or-earlier-to-050). An upgrade does not update installed App packages, so each recipe does that as a separate step.

## One-line Docker install

The installer creates a container named `qiuyue` and a data volume `qiuyue-data`. Releases since 0.5.0 also use a key volume, `qiuyue-vault`. Running the installer again only starts the existing container, so an upgrade replaces the container and keeps the volumes.

1. Download the new image, keep the current one under a second name, and stop the container.

   ```sh
   docker pull ghcr.io/qiuyue-os/qiuyue:latest
   docker tag "$(docker inspect -f '{{.Image}}' qiuyue)" qiuyue:previous
   docker stop qiuyue
   ```

2. Back up the data volume.

   ```sh
   mkdir -m 700 qiuyue-backup
   docker run --rm --network none --volumes-from qiuyue --entrypoint tar qiuyue:previous -C /data -cf - . > qiuyue-backup/data.tar
   ```

   If the install has a `qiuyue-vault` volume, copy the key too and store it apart from `data.tar`. Do not create that volume by hand, because the installer refuses a volume it did not create.

   ```sh
   docker run --rm --network none --volumes-from qiuyue --entrypoint tar qiuyue:previous -C /run/qiuyue-vault -cf - . > qiuyue-backup/vault.tar
   ```

3. Remove the container and run the installer again. It creates a new container on the same volumes.

   ```sh
   docker rm qiuyue
   curl -fsSL https://qiuyue-os.github.io/install.sh | sh
   ```

   For Chinese, end the command with `sh -s -- zh`. If you chose a port with `QIUYUE_PORT`, set it again (`| QIUYUE_PORT=9000 sh`). Changes you made to the old container by hand are not carried over. If the installer says the profile is not encrypted, see [After you upgrade](#after-you-upgrade).

4. Update the installed Apps and restart.

   ```sh
   docker exec qiuyue node dist/cli.js apps upgrade all --config /data/config.json
   docker restart qiuyue
   ```

   You can also select **Update official apps** under **Apps → App marketplace** and then restart. Without a saved `WEBUI_TOKEN`, each start prints a new login token in `docker logs qiuyue`.

## Docker Compose

Run these in the folder that holds `docker-compose.yml`, so that the project name stays the same. If you use the [key overlay](../docker-compose.vault.yml), add `-f docker-compose.yml -f docker-compose.vault.yml` to every `docker compose` command.

1. Stop the services and back up.

   ```sh
   mkdir -m 700 ../qiuyue-backup
   cp docker-compose.yml ../qiuyue-backup/
   docker compose stop qiuyue-webui qiuyue-daemon
   docker compose run --rm -T --no-deps --entrypoint tar qiuyue-webui -C /data -cf - . > ../qiuyue-backup/data.tar
   ```

   If the project has a `qiuyue-vault` volume, copy the key and store it apart from `data.tar`. With the overlay, back up your own key file instead.

   ```sh
   docker compose run --rm -T --no-deps --entrypoint tar qiuyue-webui -C /run/qiuyue-vault -cf - . > ../qiuyue-backup/vault.tar
   ```

2. Get the new version. Replace `docker-compose.yml` with the one attached to the new [release](https://github.com/Qiuyue-OS/Qiuyue/releases) and apply your own edits again. The release does not attach `docker-compose.vault.yml`; if you use the overlay, take it from the repository at the same tag. If you set `QIUYUE_IMAGE`, point it at the new version. Coming from 0.4.0 or earlier, [encrypt the profile](#after-you-upgrade) between `pull` and `up -d`.

   ```sh
   docker compose pull
   docker compose up -d
   ```

   If you build from a checkout, run `git pull` and then `docker compose up -d --build`.

3. Update the installed Apps and restart.

   ```sh
   docker compose run --rm --no-deps qiuyue-webui apps upgrade all --config /data/config.json
   docker compose restart qiuyue-daemon qiuyue-webui
   ```

## From source and systemd

Run these in your checkout. The commands assume that `config.json`, the credential files and `apps/` are at their default places in it.

1. Stop the daemon and the management page. For units made by `service install`, `node dist/cli.js service status --config config.json` shows their names; run `systemctl --user stop <daemon-unit> <webui-unit>`. Otherwise stop your own units or processes.

2. Back up with the current build. Note the snapshot folder that `backup` prints.

   ```sh
   mkdir -m 700 ../qiuyue-backup
   git rev-parse HEAD > ../qiuyue-backup/commit
   npm start -- backup --config config.json
   cp -p credentials*.json ../qiuyue-backup/
   cp -a apps ../qiuyue-backup/
   ```

   Skip the last command if you have installed no Apps. If `credentialsFile` or `appsDirectory` point elsewhere, copy those instead.

3. Update, build, upgrade the installed Apps and check the result. To install a particular release, replace `git pull` with `git fetch --tags && git checkout v<version>`. [`.nvmrc`](../.nvmrc) names the Node.js version.

   ```sh
   git pull
   npm ci
   npm run build
   npm start -- apps upgrade all --config config.json
   npm start -- validate --config config.json
   ```

   `apps upgrade all` reinstalls each package from where it was installed and lists any that failed. The daemon does not start while `config.json` names an App that is neither built in nor installed, even on a disabled instance. For an official package, the error names the command that installs it.

4. Coming from 0.4.0 or earlier, [start with a new database](#start-with-a-new-database) first. Start the units or processes again. If you use units from `service install` and changed the Node.js version, stop both units and [install them again](usage.md#unattended-linux-startup).

## Desktop

1. Quit from the tray.
2. Copy the data folder: `%APPDATA%\QiuyueOS` on Windows, `~/Library/Application Support/QiuyueOS` on macOS, `~/.local/share/qiuyue-os` on Linux, or `userdata/` for a portable build.
3. Install the new version as the [desktop guide](desktop.md#data-upgrades-and-multiple-lives) describes.
4. Coming from 0.4.0 or earlier, [start with a new database](#start-with-a-new-database). Open the app, select **Update official apps** under **Apps → App marketplace**, and restart the service.

## Rolling back

Install the previous version and restore the backup you took before the upgrade. Do not run the old version on upgraded data. Everything since the backup is lost, so archive the current data under another name first if you may need it.

### One-line Docker install

The installer always installs the latest release, so create the container yourself from `qiuyue:previous`. The second command replaces the contents of the data volume, and runs only if the archive can be read.

```sh
docker stop qiuyue && docker rm qiuyue
tar -tf qiuyue-backup/data.tar > /dev/null && docker run --rm -i --network none -v qiuyue-data:/data --entrypoint sh qiuyue:previous -c 'find /data -mindepth 1 -delete && tar -C /data -xf -' < qiuyue-backup/data.tar
docker create --name qiuyue --label io.github.qiuyue-os.installer=1 --restart unless-stopped \
  --stop-timeout 30 -p 127.0.0.1:8848:8848 -v qiuyue-data:/data \
  qiuyue:previous webui --config /data/config.json --host 0.0.0.0 --managed --auto-start
docker start qiuyue
```

These options are for going back to 0.4.0. When you go back to a later release, add `-v qiuyue-vault:/run/qiuyue-vault:ro -e CREDENTIALS_DIRECTORY=/run/qiuyue-vault` before the image name. Use your own port if it is not 8848.

### Docker Compose

Set the version to return to, restore the old Compose file and the data, and start. Put `QIUYUE_IMAGE` in a `.env` file beside `docker-compose.yml` to keep it. The third command replaces the contents of `docker-data`. Never add `-v` to `down`.

```sh
export QIUYUE_IMAGE=ghcr.io/qiuyue-os/qiuyue:0.4.0
docker compose down
cp ../qiuyue-backup/docker-compose.yml .
tar -tf ../qiuyue-backup/data.tar > /dev/null && docker compose run --rm -T --no-deps --entrypoint sh qiuyue-webui -c 'find /data -mindepth 1 -delete && tar -C /data -xf -' < ../qiuyue-backup/data.tar
docker compose up -d
```

If you build from a checkout, check out the old commit and rebuild instead of setting `QIUYUE_IMAGE`.

### From source and systemd

Stop everything, then build the old commit and put back the Apps and credentials. Preview the restore before you apply it, using the snapshot from step 2. Leave out the `mv` and `cp -a` lines if you have installed no Apps.

```sh
git checkout "$(cat ../qiuyue-backup/commit)"
npm ci
npm run build
mv apps ../qiuyue-backup/apps-newer
cp -a ../qiuyue-backup/apps .
cp -p ../qiuyue-backup/credentials*.json .
npm start -- restore data/backups/<snapshot-dir> --dry-run --config config.json
npm start -- restore data/backups/<snapshot-dir> --yes --config config.json
```

If you enabled a credential vault after the backup, move `credentials.vault.json` out of the folder too. Then start the services.

### Desktop

Quit from the tray and install the previous version from [GitHub Releases](https://github.com/Qiuyue-OS/Qiuyue/releases). Move the current data folder aside, put your copy back, and start the app. For a portable build, put the copied `userdata/` into the old program folder.

<a id="upgrading-from-040-to-the-next-release"></a>

## Upgrading from 0.4.0 or earlier to 0.5.0

The [changelog](../CHANGELOG.md) lists everything that changed.

**0.5.0 does not open a database made by 0.4.0 or any earlier release.** Those databases have `user_version` 2 or lower, and 0.5.0 opens only 3. The daemon does not start, and commands that read the database, such as `status`, `memory` and `backup`, stop with this error (for a version 2 database):

```text
Unsupported database format (user_version 2). This release opens only user_version 3.
```

The management page still opens, and its overview, memory and life chronicle pages show the same error. `validate` does not open the database, so it still passes. The data in the old database is left as it was, and no tool converts it. Starting an older release first makes no difference.

You can:

- **Stay on your current version** and keep using your memories and history.
- **Move to 0.5.0 with a new database.** Your configuration, persona, behavior preferences, credentials, installed Apps and App data folders carry over once you have done the steps below. Memories, what it knows about people, chat history, plans and the gallery stay in the old database, and the new one starts empty.

### Before you upgrade

Do these while your current version is still installed.

1. **Keep a plaintext copy of your credentials.** 0.5.0 can move them into an encrypted vault that older releases cannot read. The backup step of each recipe keeps such a copy.
2. **Set `timeZone` if `config.json` has none.** Earlier releases then used `Asia/Shanghai`. 0.5.0 uses the host's time zone, which in a container is normally UTC. `init` wrote this key, so check files you wrote or trimmed yourself.
3. **Create one Life Snapshot** with `backup` or under **Backup & restore** in the WebUI. It is for going back: 0.5.0 can neither back up the old database nor use it from a snapshot. If the backup reports that forget cleanup is pending, an earlier `memory forget` has not finished deleting. Follow the message until the snapshot succeeds, because App data folders carry over and 0.5.0 does not retry that deletion. Under Docker:

   ```sh
   # One-line install
   docker exec qiuyue node dist/cli.js backup --config /data/config.json
   # Docker Compose
   docker compose run --rm --no-deps qiuyue-webui backup --config /data/config.json
   ```

4. **Check for symbolic links.** If the drawings folder or `appsDataDirectory` is a symbolic link, a snapshot from 0.4.0 or earlier leaves out its files without saying so, and 0.5.0 refuses to back it up. Copy those files yourself and point the setting at the real folder.
5. **Shorten a very long `socket` path.** A path over 107 bytes on Linux, or 103 on macOS, is now refused at startup. By default the socket is `data/control.sock` beside the configuration.
6. **To keep the configuration of an installation older than 0.1.0, convert it** as [described below](#installations-older-than-010).

### After you upgrade

**Docker: encrypt the profile.** With the new installer or Compose file, a Docker profile with plaintext credentials does not start until you encrypt it. The unlock key goes into a separate `qiuyue-vault` volume that you must keep ([Docker key storage](usage.md#docker-key-storage)).

- One-line install: in step 3, run this after `docker rm qiuyue`. If you already ran the installer without `migrate`, it stopped before creating a container, so run this now. Use `zh` in place of `en` for Chinese.

  ```sh
  curl -fsSL https://qiuyue-os.github.io/install.sh | sh -s -- en migrate
  ```

- Docker Compose: in step 2, run this between `pull` and `up -d`. For a checkout build, run `docker compose build`, then this, then `docker compose up -d`.

  ```sh
  docker compose run --rm --no-deps qiuyue-init migrate
  ```

Then back up the key volume with the `vault.tar` command from your recipe.

**Desktop: confirm the credential migration** when the app asks. The installed edition protects the vault with your system account. The portable edition asks for a password of at least 12 characters, and a lost password cannot be recovered.

**From source: no credential step is required.** Credentials stay in plaintext until you enable a [credential vault](usage.md#credential-vault). If you want the units from [`service install`](usage.md#unattended-linux-startup), retire your own units first.

**All installations:**

- [Start with a new database](#start-with-a-new-database). The daemon does not start while the old one is in place.
- Update the official Apps; each recipe above includes the step. Until you do, the Bilibili and Xiaohongshu packages from 0.4.0 do not load, and Local Chat from 0.4.0 offers no chat in the WebUI.
- If `embedding.searchRerank.api` in `config.json` is `"standard"` or `"dashscope"`, rename it to `"flat"` or `"nested"` respectively. The new release does not start with the old names.
- If `config.json` has `systemPromptFile`, which saving the prompt in the 0.4.0 WebUI added, that full template still takes precedence and the page shows it read-only. To follow the built-in rules and edit only behavior preferences, open **Persona & prompt → Behavior** and select **Disable full template**.
- A model call now times out after 2 minutes without data, and an App tool call after 5 minutes. For a slow local model, raise [`limits.modelIdleTimeoutMs`](configuration.md#limits).
- The `/life` page is gone. Use **Now** and **Conversations** in the WebUI. Linked browsers open `/chat` and connect again.
- `memory forget`, `apps migrate` and `identities migrate` no longer exist. Update scripts that call them. To manage memories, use `memory weaken`, `retire`, `restore` or `correct`.
- Third-party Apps need to stop using `AdapterMediaAsset`, `PluginActionResult`, `history.latestConversationMessage` (use `latestMessageId`), `history.subscribeForgotten`, `history.legacySetting`, the `settings-over-default-token` credential precedence and the sticker fields of `AppSemanticsConfig`. A chat App has to declare every operation that sends a message in `ctx.messages`. A native query with `recordResult: false` cites nothing unless the App supplies [`querySources`](app-messages.md#record-sources-when-presenting-history).

### Start with a new database

Do this once 0.5.0 is installed. The commands move `life.sqlite`, together with its `-wal`, `-shm` and lock files, into a `before-0.5.0` folder beside it, and 0.5.0 then creates an empty database. Keep that folder: it holds your history, which your old version can still open. If `database` in `config.json` names another file, move that file and the ones beside it with the same prefix.

- One-line Docker install, after step 4:

  ```sh
  docker exec qiuyue sh -c 'mkdir /data/data/before-0.5.0 && mv /data/data/life.sqlite* /data/data/before-0.5.0/'
  docker restart qiuyue
  ```

- Docker Compose, after step 3:

  ```sh
  docker compose stop qiuyue-webui qiuyue-daemon
  docker compose run --rm --no-deps --entrypoint sh qiuyue-webui -c 'mkdir /data/data/before-0.5.0 && mv /data/data/life.sqlite* /data/data/before-0.5.0/'
  docker compose up -d
  ```

- From source, in your checkout, with the daemon and management page stopped (between steps 3 and 4):

  ```sh
  mkdir data/before-0.5.0 && mv data/life.sqlite* data/before-0.5.0/
  ```

- Desktop: quit from the tray, open the `data` folder inside your [data folder](#desktop), move every file whose name starts with `life.sqlite` into a new `before-0.5.0` folder there, and open the app again.

Pause and autonomous life are stored in the database, so the new one starts unpaused, with autonomous life set by `life.enabled` in `config.json` (on by default). Check them under **Manage → Overview**.

### Snapshots from 0.4.0 and earlier

0.5.0 does not restore them. `restore` and its dry run refuse a snapshot made by 0.4.0, naming its `user_version`, and change nothing. Snapshots made by 0.1.3 or earlier are rejected outright. To read an old snapshot, restore it with the release that made it.

### Installations older than 0.1.0

Every release since 0.1.0 uses the `apps` configuration. Convert anything older with 0.4.0 if you want to keep its settings. 0.5.0 has no migration commands and ignores the old top-level keys `adapters`, `plugins`, `extensions`, `web`, `drawing` and `snowluma`, so what they set up is silently missing. The conversion does not make the database usable by 0.5.0: you still [start with a new one](#start-with-a-new-database).

Stop the daemon and management page, back up, and run the following in a checkout of `v0.4.0`. Install only the chat packages your configuration uses, adding `--dir <appsDirectory>` if your Apps folder is not `apps/`.

```sh
git checkout v0.4.0
npm ci
npm run build
npm run app:install -- discord telegram qq-bot
npm start -- identities migrate --config config.json   # only for a database with user_version 1
npm start -- apps migrate --dry-run --config config.json
npm start -- apps migrate --config config.json
npm start -- validate --config config.json
```

SnowLuma is a third-party App ([ADR-0035](adr/0035-remove-snowluma-and-add-official-qq-bot.md)). Before migrating a SnowLuma configuration, build `qiuyue-app-snowluma` as its README says and install its `dist/` folder with `apps install`. Conversation and person references stay the same, so settings that name them still apply, and SnowLuma keeps `platform: "qq"`, beside the official QQ Bot.
