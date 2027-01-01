# Upgrading and rolling back

[Back to README](../README.md) · [Operations manual](usage.md) · [简体中文](upgrading.zh.md)

How to move an installation to a newer release, and how to go back. Follow the section for the way you installed Qiuyue OS.

**Coming from 0.4.0 or earlier?** 0.5.0 does not open your existing database. Read [Upgrading from 0.4.0 or earlier](#upgrading-from-040-or-earlier-to-050) before you start. Each recipe below sets the old database aside after the backup and before the new version first runs.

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

The copies contain secrets. Keep them private. The backup commands stop if the backup folder already exists, so that a second run cannot replace the copy you would go back to. Rename an earlier backup before you upgrade again.

An upgrade normally keeps your data: the new version reads the same configuration and database. Upgrading from 0.4.0 or earlier to 0.5.0 is the exception: 0.5.0 [refuses the old database](#upgrading-from-040-or-earlier-to-050). An upgrade does not update installed App packages, so each recipe does that as a separate step.

## One-line Docker install

The installer creates a container named `qiuyue` and a data volume `qiuyue-data`. Releases since 0.5.0 also use a key volume, `qiuyue-vault`. Running the installer again only starts the existing container, so an upgrade replaces the container and keeps the volumes.

1. Download the new image, keep the current one under a second name, and stop the container. Run this step once: after the container has been replaced, it would give the new image the name `qiuyue:previous`.

   ```sh
   docker pull ghcr.io/qiuyue-os/qiuyue:latest
   docker tag "$(docker inspect -f '{{.Image}}' qiuyue)" qiuyue:previous
   docker stop qiuyue
   ```

2. Back up the data volume.

   ```sh
   mkdir -m 700 qiuyue-backup &&
     docker run --rm --network none --volumes-from qiuyue --entrypoint tar qiuyue:previous -C /data -cf - . > qiuyue-backup/data.tar
   ```

   A container from 0.5.0 or later also mounts the `qiuyue-vault` volume. Copy the key too and store it apart from `data.tar`. Do not create that volume by hand, because the installer refuses a volume it did not create. A 0.4.0 container has no key to copy.

   ```sh
   docker run --rm --network none --volumes-from qiuyue --entrypoint tar qiuyue:previous -C /run/qiuyue-vault -cf - . > qiuyue-backup/vault.tar
   ```

3. Coming from 0.4.0 or earlier, [set the old database aside](#start-with-a-new-database) now. Do not start the old version after this: it would create a database in the old format, and its Local Chat deletes the pictures that database does not mention. If you give up on the upgrade, [move the files back](#start-with-a-new-database) first.

   ```sh
   docker run --rm --network none -v qiuyue-data:/data --entrypoint sh ghcr.io/qiuyue-os/qiuyue:latest -c 'mkdir /data/data/before-0.5.0 && mv /data/data/life.sqlite* /data/data/before-0.5.0/'
   ```

4. Remove the container and run the installer again. It creates a new container on the same volumes.

   ```sh
   docker rm qiuyue
   curl -fsSL https://qiuyue-os.github.io/install.sh | sh
   ```

   Coming from 0.4.0 or earlier, run this in place of the second line. It [encrypts the profile](#after-you-upgrade). Then back up the new key volume with the `vault.tar` command from step 2.

   ```sh
   curl -fsSL https://qiuyue-os.github.io/install.sh | sh -s -- en migrate
   ```

   For Chinese, end the commands with `sh -s -- zh` and `sh -s -- zh migrate`. If you chose a port with `QIUYUE_PORT`, set it again on either command (`| QIUYUE_PORT=9000 sh -s -- en migrate`). Changes you made to the old container by hand are not carried over.

5. Update the installed Apps and restart.

   ```sh
   docker exec qiuyue node dist/cli.js apps upgrade all --config /data/config.json
   docker restart qiuyue
   ```

   You can also select **Update official apps** under **Apps → App marketplace** and then restart. Without a saved `WEBUI_TOKEN`, each start prints a new login token in `docker logs qiuyue`.

## Docker Compose

Run these in the folder that holds `docker-compose.yml`, so that the project name stays the same. If you use the [key overlay](../docker-compose.vault.yml), add `-f docker-compose.yml -f docker-compose.vault.yml` to every `docker compose` command.

1. Stop the services and back up.

   ```sh
   docker compose stop qiuyue-webui qiuyue-daemon
   mkdir -m 700 ../qiuyue-backup &&
     cp docker-compose.yml ../qiuyue-backup/ &&
     docker compose run --rm -T --no-deps --entrypoint tar qiuyue-webui -C /data -cf - . > ../qiuyue-backup/data.tar
   ```

   If your Compose file mounts a `qiuyue-vault` volume, as it does since 0.5.0, copy the key and store it apart from `data.tar`. With the overlay, back up your own key file instead.

   ```sh
   docker compose run --rm -T --no-deps --entrypoint tar qiuyue-webui -C /run/qiuyue-vault -cf - . > ../qiuyue-backup/vault.tar
   ```

   If you build from a checkout, add the line `git rev-parse HEAD > ../qiuyue-backup/commit &&` after the `mkdir` line, to record where to return to.

2. Coming from 0.4.0 or earlier, [set the old database aside](#start-with-a-new-database) now, while your current Compose file is still in place. Do not start the old version after this: it would create a database in the old format, and its Local Chat deletes the pictures that database does not mention. If you give up on the upgrade, [move the files back](#start-with-a-new-database) first.

   ```sh
   docker compose run --rm --no-deps --entrypoint sh qiuyue-webui -c 'mkdir /data/data/before-0.5.0 && mv /data/data/life.sqlite* /data/data/before-0.5.0/'
   ```

3. Get the new version. Replace `docker-compose.yml` with the one attached to the new [release](https://github.com/Qiuyue-OS/Qiuyue/releases) and apply your own edits again. The release does not attach `docker-compose.vault.yml`; if you use the overlay, take it from the repository at the same tag. If you set `QIUYUE_IMAGE`, point it at the new version. Then download the image and start the services:

   ```sh
   docker compose pull && docker compose up -d
   ```

   Coming from 0.4.0 or earlier, run this instead. It [encrypts the profile](#after-you-upgrade) before the services start:

   ```sh
   docker compose pull &&
     docker compose run --rm --no-deps qiuyue-init migrate &&
     docker compose up -d
   ```

   Then back up the new key volume with the `vault.tar` command from step 1. If you build from a checkout, write `git pull && docker compose build` in place of `docker compose pull`. If a command fails, stop there. Run nothing further, including step 4 and `docker compose restart`, `start` or `up`: with the old image still in place, they start the old version on the emptied data. Fix the cause and run step 3 again, or [move the files back](#start-with-a-new-database).

4. Update the installed Apps and restart.

   ```sh
   docker compose run --rm --no-deps qiuyue-webui apps upgrade all --config /data/config.json
   docker compose restart qiuyue-daemon qiuyue-webui
   ```

## From source and systemd

Run these in your checkout. The commands assume that `config.json`, the credential files and `apps/` are at their default places in it.

1. Stop the daemon and the management page. For units made by `service install`, `node dist/cli.js service status --config config.json` shows their names; run `systemctl --user stop <daemon-unit> <webui-unit>`. Otherwise stop your own units or processes.

2. Back up with the current build. Note the snapshot folder that `backup` prints.

   ```sh
   mkdir -m 700 ../qiuyue-backup &&
     git rev-parse HEAD > ../qiuyue-backup/commit &&
     npm start -- backup --config config.json &&
     cp -p config.json credentials*.json ../qiuyue-backup/ &&
     cp -a apps ../qiuyue-backup/
   ```

   Also copy the files that `config.json` names in `personaFile`, `systemPromptFile` and `systemPolicyFile`. `init` installs Local Chat into `apps/`, so skip the last command only if there is no such folder. If `credentialsFile` or `appsDirectory` point elsewhere, copy those instead.

3. Update and build. To install a particular release, replace `git pull` with `git fetch --tags && git checkout v<version>`. After a rollback, run `git switch main` first, because the checkout is on the old commit rather than a branch. [`.nvmrc`](../.nvmrc) names the Node.js version. If this fails, your data is still as it was. The build may be half replaced, so to use the old version meanwhile, run `git checkout "$(cat ../qiuyue-backup/commit)" && npm ci && npm run build`.

   ```sh
   git pull && npm ci && npm run build
   ```

4. Coming from 0.4.0 or earlier, [set the old database aside](#start-with-a-new-database) now. Do not check out and start the old build after this: it would create a database in the old format, and its Local Chat deletes the pictures that database does not mention. If you give up on the upgrade, [move the files back](#start-with-a-new-database) first.

   ```sh
   mkdir data/before-0.5.0 && mv data/life.sqlite* data/before-0.5.0/
   ```

5. Upgrade the installed Apps and check the result.

   ```sh
   npm start -- apps upgrade all --config config.json && npm start -- validate --config config.json
   ```

   `apps upgrade all` reinstalls each package from where it was installed and lists any that failed. The daemon does not start while `config.json` names an App that is neither built in nor installed, even on a disabled instance. For an official package, the error names the command that installs it.

6. Start the units or processes again. If you use units from `service install` and changed the Node.js version, stop both units and [install them again](usage.md#unattended-linux-startup).

## Desktop

1. Quit from the tray.
2. Copy the data folder: `%APPDATA%\QiuyueOS` on Windows, `~/Library/Application Support/QiuyueOS` on macOS, `~/.local/share/qiuyue-os` on Linux, or `userdata/` for a portable build.
3. Download the new version, but do not install or open it yet.
4. Coming from 0.4.0 or earlier, [set the old database aside](#start-with-a-new-database) now: open the `data` folder inside the data folder and move every file whose name starts with `life.sqlite` into a new `before-0.5.0` folder there. Do not open the old version after this: it would create a database in the old format, and its Local Chat deletes the pictures that database does not mention. If you give up on the upgrade, [move the files back](#start-with-a-new-database) first.
5. Install the new version as the [desktop guide](desktop.md#data-upgrades-and-multiple-lives) describes.
6. Open the app. Coming from 0.4.0 or earlier, confirm the credential migration, select **Update official apps** under **Apps → App marketplace**, and restart the service.

## Rolling back

Install the previous version and restore the backup you took before the upgrade. Do not run the old version on upgraded data. Everything since the backup is lost, so archive the current data under another name first if you may need it.

Releases before 0.5.0 cannot read a credential vault. If you encrypted the credentials and have no plaintext copy from before, delete `credentials.json`, `credentials.vault.json` and, if present, `credentials.oauth.json` beside `config.json`, then enter your keys and sign in again.

If the Apps had already been updated by the newer release when you took your backup, the old one cannot load some of them. After going back, reinstall them once with the old release:

```sh
# One-line install
docker exec qiuyue node dist/cli.js apps upgrade all --config /data/config.json && docker restart qiuyue
# Docker Compose
docker compose run --rm --no-deps qiuyue-webui apps upgrade all --config /data/config.json && docker compose restart qiuyue-daemon qiuyue-webui
# From source, then start it again
npm start -- apps upgrade all --config config.json
```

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

These options are for going back to 0.4.0. When you go back to a later release, add `-v qiuyue-vault:/run/qiuyue-vault:ro -e CREDENTIALS_DIRECTORY=/run/qiuyue-vault -e QIUYUE_PUBLISHED_ON_LOOPBACK=1` before the image name. Use your own port if it is not 8848.

If you removed the container without doing step 1, there is no `qiuyue:previous`. Use the image of the release you were on, such as `ghcr.io/qiuyue-os/qiuyue:0.4.0`, in its place. If you also have no `data.tar` and never ran `migrate`, your data is still in the volume: leave out the second command, and if you set the database aside, move it back first:

```sh
docker run --rm --network none -v qiuyue-data:/data --entrypoint sh ghcr.io/qiuyue-os/qiuyue:0.4.0 -c 'mv /data/data/before-0.5.0/life.sqlite* /data/data/ && rmdir /data/data/before-0.5.0'
```

### Docker Compose

Name the version to return to, restore the old Compose file and the data, and start. The third command replaces the contents of `docker-data`. Never add `-v` to `down`.

```sh
echo 'QIUYUE_IMAGE=ghcr.io/qiuyue-os/qiuyue:0.4.0' >> .env
docker compose down
cp ../qiuyue-backup/docker-compose.yml .
tar -tf ../qiuyue-backup/data.tar > /dev/null && docker compose run --rm -T --no-deps --entrypoint sh qiuyue-webui -c 'find /data -mindepth 1 -delete && tar -C /data -xf -' < ../qiuyue-backup/data.tar
docker compose up -d
```

The line in `.env` keeps later `docker compose` commands on that version. Remove it when you upgrade again.

If you build from a checkout, run these instead. They return to the commit you recorded in step 1 and rebuild it. Run `git switch main` before you upgrade again.

```sh
docker compose down
git checkout "$(cat ../qiuyue-backup/commit)"
docker compose build
tar -tf ../qiuyue-backup/data.tar > /dev/null && docker compose run --rm -T --no-deps --entrypoint sh qiuyue-webui -c 'find /data -mindepth 1 -delete && tar -C /data -xf -' < ../qiuyue-backup/data.tar
docker compose up -d
```

### From source and systemd

Stop everything, then build the old commit and put back the Apps and credentials. Preview the restore before you apply it, using the snapshot from step 2. Leave out the `mv` and `cp -a` lines if there is no `apps/` folder.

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

If you enabled a credential vault after the backup, move `credentials.vault.json` out of the folder too. Then start the services. Rename `data/before-0.5.0` before you upgrade again.

`restore` writes only inside the folder that holds `config.json` and not through symbolic links, so it refuses a database, drawings folder or `appsDataDirectory` that lies elsewhere or is a link. Coming from 0.4.0 or earlier, your old database is still in `before-0.5.0`, so you can put it back by hand. Run these in place of the two `restore` commands, one at a time, then copy back the persona and prompt files you saved in step 2. Drawings and App data stay where they are.

```sh
ls data/before-0.5.0/life.sqlite
mkdir data/from-0.5.0
mv data/life.sqlite* data/from-0.5.0/
mv data/before-0.5.0/life.sqlite* data/
cp -p ../qiuyue-backup/config.json .
```

Stop if the first command finds no file. Rename an earlier `data/from-0.5.0` before the second. The third reports an error if 0.5.0 never created a database; carry on. If `database` names another file, use its folder in place of `data` and its name in place of `life.sqlite`. Start nothing until the old database is back.

### Desktop

Quit from the tray and install the previous version from [GitHub Releases](https://github.com/Qiuyue-OS/Qiuyue/releases). Move the current data folder aside, put your copy back, and start the app. For a portable build, put the copied `userdata/` into the old program folder.

<a id="upgrading-from-040-to-the-next-release"></a>

## Upgrading from 0.4.0 or earlier to 0.5.0

The [changelog](../CHANGELOG.md) lists everything that changed.

**0.5.0 does not open a database made by 0.4.0 or any earlier release.** Those databases have `user_version` 2 or lower, and 0.5.0 opens only 3. The daemon does not start, and commands that read the database, such as `status`, `memory` and `backup`, stop with this error (for a version 2 database):

```text
Unsupported database format (user_version 2). This release opens only user_version 3.
```

From source, the management page then shows only this error, in place of all its pages. Under Docker, a profile that is not yet encrypted does not start at all, and the installer or `qiuyue-init` says why. On desktop, the refusal appears when you confirm the credential migration. `validate` does not open the database, so it does not report this. The data in the old database is left as it was, and no tool converts it. Starting an older release first makes no difference.

You can:

- **Stay on your current version** and keep using your memories and history.
- **Move to 0.5.0 with a new database.** Your configuration, persona, behavior preferences, credentials, installed Apps and App data folders carry over once you have done the steps of your recipe. What the old database holds stays there, and the new one starts empty:
  - memories, what it knows about people, chat history, plans, pursuits and the gallery,
  - activity and model usage records,
  - what Apps saved: bookmarks and their notes, reading and listening history, the Voice TTS clip library and Local Chat groups.

  Files in the drawings and App data folders stay on disk, such as voice clips and the pictures sent in Local Chat, but only the old database lists them.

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

**Docker: the profile is encrypted.** With the new installer or Compose file, a Docker profile with plaintext credentials does not start until the `migrate` command in your recipe has encrypted it. The unlock key goes into a separate `qiuyue-vault` volume that you must keep ([Docker key storage](usage.md#docker-key-storage)). `migrate` refuses while the old database is still in place, because older releases cannot read encrypted credentials and the encryption cannot be undone for them.

**Desktop: confirm the credential migration** when the app asks. The installed edition protects the vault with your system account. The portable edition asks for a password of at least 12 characters, and a lost password cannot be recovered.

**From source: no credential step is required.** Credentials stay in plaintext until you enable a [credential vault](usage.md#credential-vault). If you want the units from [`service install`](usage.md#unattended-linux-startup), retire your own units first.

**All installations:**

- Update the official Apps; each recipe above includes the step. Until you do, the Bilibili, Xiaohongshu and Local Chat packages from 0.4.0 do not load, and the daemon does not start while `config.json` names one of them.
- If `embedding.searchRerank.api` in `config.json` is `"standard"` or `"dashscope"`, rename it to `"flat"` or `"nested"` respectively. The new release does not start with the old names.
- If `config.json` has `systemPromptFile`, which saving the prompt in the 0.4.0 WebUI added, that full template still takes precedence and the page shows it read-only. To follow the built-in rules and edit only behavior preferences, open **Persona & prompt → Behavior** and select **Disable full template**.
- A model call now times out after 2 minutes without data, and an App tool call after 5 minutes. For a slow local model, raise [`limits.modelIdleTimeoutMs`](configuration.md#limits).
- The `/life` page is gone. Use **Now** and **Conversations** in the WebUI. Linked browsers open `/chat` and connect again.
- `memory forget`, `apps migrate` and `identities migrate` no longer exist. Update scripts that call them. To manage memories, use `memory weaken`, `retire`, `restore` or `correct`.
- Third-party Apps need to stop using `AdapterMediaAsset`, `PluginActionResult`, `history.latestConversationMessage` (use `latestMessageId`), `history.subscribeForgotten`, `history.legacySetting`, the `settings-over-default-token` credential precedence and the sticker fields of `AppSemanticsConfig`. A chat App has to declare every operation that sends a message in `ctx.messages`. A native query with `recordResult: false` cites nothing unless the App supplies [`querySources`](app-messages.md#record-sources-when-presenting-history).

### Start with a new database

Each recipe above does this after the backup, before the new version first runs. The command moves `life.sqlite`, together with its `-wal`, `-shm` and lock files, into a `before-0.5.0` folder beside it, and 0.5.0 then creates an empty database. Keep that folder: it holds your history, which your old version can still open. If `database` in `config.json` names another file, move that file and the ones beside it with the same prefix instead. If you give up on the upgrade before the new version has run, move the files back out of `before-0.5.0` and delete the empty folder before you start the old version.

If you installed 0.5.0 first, your data is as it was: 0.5.0 refuses the old database, and `migrate` refuses while that database is there. Stop Qiuyue and back up before you go on. Your old version's `backup` command is gone, and encrypting credentials cannot be undone for older releases, so copy the files:

- One-line Docker install: if the installer got as far as creating the container, run `docker stop qiuyue`. Run this in place of step 2, then continue with steps 3 to 5, using `migrate` in step 4.

  ```sh
  mkdir -m 700 qiuyue-backup &&
    docker run --rm --network none -v qiuyue-data:/data --entrypoint tar ghcr.io/qiuyue-os/qiuyue:0.4.0 -C /data -cf - . > qiuyue-backup/data.tar
  ```

  There is no `qiuyue:previous` on this path, so after step 4 copy the new key with this command in place of the one in step 2:

  ```sh
  docker run --rm --network none --volumes-from qiuyue --entrypoint tar ghcr.io/qiuyue-os/qiuyue:latest -C /run/qiuyue-vault -cf - . > qiuyue-backup/vault.tar
  ```

- Docker Compose: do steps 1 to 4. The `docker-compose.yml` that step 1 copies is then the new one, so to roll back, take the one attached to the release you came from. If you build from a checkout, find the commit you came from in `git reflog` and write it into `../qiuyue-backup/commit`.
- From source: stop the daemon and management page and copy the files:

  ```sh
  mkdir -m 700 ../qiuyue-backup &&
    cp -a data apps ../qiuyue-backup/ &&
    cp -p config.json credentials*.json ../qiuyue-backup/
  git reflog
  ```

  Copy your persona and prompt files there too, and write the commit you came from into `../qiuyue-backup/commit`. Then continue with steps 4 to 6. There is no Life Snapshot on this path, so to roll back, use the by-hand commands in place of the two `restore` commands.
- Desktop: quit from the tray, do step 2, then continue with steps 4 and 6.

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
