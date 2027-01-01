# Upgrading and rolling back

[Back to README](../README.md) · [Operations manual](usage.md) · [简体中文](upgrading.zh.md)

How to move an installation to a newer release, and how to go back. Follow the section for the way you installed Qiuyue OS.

**Coming from 0.4.0?** Read [Upgrading from 0.4.0](#upgrading-from-040-to-the-next-release) first. Some of its steps have to happen before you replace the program.

- [Back up first](#back-up-first)
- [One-line Docker install](#one-line-docker-install)
- [Docker Compose](#docker-compose)
- [From source and systemd](#from-source-and-systemd)
- [Desktop](#desktop)
- [Rolling back](#rolling-back)
- [Upgrading from 0.4.0 to the next release](#upgrading-from-040-to-the-next-release)

## Back up first

Each recipe takes a backup with the version you are running. Going back needs:

- the configuration, persona, database and App data,
- the installed App packages,
- your credentials. A [Life Snapshot](usage.md#life-snapshot-backup-and-offline-restore) leaves out credentials and App code, so it is not enough on its own.

The copies contain secrets. Keep them private.

An upgrade normally keeps your data: the new version reads the same configuration and database. The release after 0.4.0 is the exception for the database, [described below](#upgrading-from-040-to-the-next-release). An upgrade does not update installed App packages, so each recipe does that as a separate step.

## One-line Docker install

The installer creates a container named `qiuyue` and a data volume `qiuyue-data`. Releases after 0.4.0 also use a key volume, `qiuyue-vault`. Running the installer again only starts the existing container, so an upgrade replaces the container and keeps the volumes.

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

2. Get the new version. Replace `docker-compose.yml` with the one attached to the new [release](https://github.com/Qiuyue-OS/Qiuyue/releases) and apply your own edits again. The release does not attach `docker-compose.vault.yml`; if you use the overlay, take it from the repository at the same tag. If you set `QIUYUE_IMAGE`, point it at the new version. Coming from 0.4.0, [encrypt the profile](#after-you-upgrade) between `pull` and `up -d`.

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

4. Start the units or processes again. If you use units from `service install` and changed the Node.js version, stop both units and [install them again](usage.md#unattended-linux-startup).

## Desktop

1. Quit from the tray.
2. Copy the data folder: `%APPDATA%\QiuyueOS` on Windows, `~/Library/Application Support/QiuyueOS` on macOS, `~/.local/share/qiuyue-os` on Linux, or `userdata/` for a portable build.
3. Install the new version as the [desktop guide](desktop.md#data-upgrades-and-multiple-lives) describes.
4. Open it, select **Update official apps** under **Apps → App marketplace**, and restart the service.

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

## Upgrading from 0.4.0 to the next release

These notes are for the release that follows 0.4.0. The [changelog](../CHANGELOG.md) lists everything that changed.

**A 0.4.0 database does not work with this release.** The release no longer adds the columns a 0.4.0 database lacks, and it no longer reads the older record formats in it. The daemon and the management page refuse to open it, naming its `user_version`. No conversion tool ships with the release, so stay on 0.4.0 or start with a new database. The steps below still apply to your configuration, credentials and Apps.

### Before you upgrade

Do these while 0.4.0 is still installed.

1. **Keep a plaintext copy of your credentials.** The new release can move them into an encrypted vault that 0.4.0 cannot read. The backup step of each recipe keeps such a copy.
2. **Set `timeZone` if `config.json` has none.** 0.4.0 then used `Asia/Shanghai`. The new release uses the host's time zone, which in a container is normally UTC. `init` in 0.4.0 wrote this key, so check files you wrote or trimmed yourself.
3. **Create one Life Snapshot** with `backup` or under **Backup & restore** in the WebUI. If 0.4.0 reports that forget cleanup is pending, an earlier `memory forget` has not finished deleting. Follow the message until the snapshot succeeds, because the new release does not retry that deletion. Under Docker:

   ```sh
   # One-line install
   docker exec qiuyue node dist/cli.js backup --config /data/config.json
   # Docker Compose
   docker compose run --rm --no-deps qiuyue-webui backup --config /data/config.json
   ```

4. **Check for symbolic links.** If the drawings folder or `appsDataDirectory` is a symbolic link, a 0.4.0 snapshot leaves out its files without saying so, and the new release refuses to back it up. Copy those files yourself and point the setting at the real folder.
5. **Shorten a very long `socket` path.** A path over 107 bytes on Linux, or 103 on macOS, is now refused at startup. By default the socket is `data/control.sock` beside the configuration.
6. **Coming from 0.1.3 or earlier, start 0.4.0 once.** Databases from those releases lack a column that 0.4.0 adds on startup and the new release does not, so sending messages and `health` fail with a `chat_action` column error. The new release also cannot restore snapshots made by 0.1.3 or earlier. Snapshots made by 0.4.0 restore, but their database has the limitation above.
7. **Convert installations older than 0.1.0**, as [described below](#installations-older-than-010).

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

**From source: nothing is required.** Credentials stay in plaintext until you enable a [credential vault](usage.md#credential-vault). If you want the units from [`service install`](usage.md#unattended-linux-startup), retire your own units first.

**All installations:**

- Update the official Apps; each recipe above includes the step. Until you do, the Bilibili and Xiaohongshu packages from 0.4.0 do not load, and Local Chat from 0.4.0 offers no chat in the WebUI.
- If `embedding.searchRerank.api` in `config.json` is `"standard"` or `"dashscope"`, rename it to `"flat"` or `"nested"` respectively. The new release does not start with the old names.
- If `config.json` has `systemPromptFile`, which saving the prompt in the 0.4.0 WebUI added, that full template still takes precedence and the page shows it read-only. To follow the built-in rules and edit only behavior preferences, open **Persona & prompt → Behavior** and select **Disable full template**.
- A model call now times out after 2 minutes without data, and an App tool call after 5 minutes. For a slow local model, raise [`limits.modelIdleTimeoutMs`](configuration.md#limits).
- The `/life` page is gone. Use **Now** and **Conversations** in the WebUI. Linked browsers open `/chat` and connect again.
- `memory forget`, `apps migrate` and `identities migrate` no longer exist. Update scripts that call them. To manage memories, use `memory weaken`, `retire`, `restore` or `correct`.
- Third-party Apps need to stop using `AdapterMediaAsset`, `PluginActionResult`, `history.latestConversationMessage` (use `latestMessageId`), `history.subscribeForgotten`, `history.legacySetting`, the `settings-over-default-token` credential precedence and the sticker fields of `AppSemanticsConfig`. A chat App has to declare every operation that sends a message in `ctx.messages`. A native query with `recordResult: false` cites nothing unless the App supplies [`querySources`](app-messages.md#record-sources-when-presenting-history).

### Installations older than 0.1.0

Every release since 0.1.0 uses the `apps` configuration (a database from 0.1.0–0.1.3 still needs step 6 above). Convert anything older with 0.4.0. The new release has no migration commands: it ignores the old top-level keys `adapters`, `plugins`, `extensions`, `web`, `drawing` and `snowluma`, and refuses an old database.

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

SnowLuma is a third-party App ([ADR-0035](adr/0035-remove-snowluma-and-add-official-qq-bot.md)). Before migrating a SnowLuma configuration, build `qiuyue-app-snowluma` as its README says and install its `dist/` folder with `apps install`. Conversation and person references, action kinds, and the Telegram and Discord cursors stay the same. SnowLuma history keeps `platform: "qq"` and can sit beside the official QQ Bot.
