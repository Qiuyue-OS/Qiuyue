# 升级与回退

[返回 README](../README.zh.md) · [操作手册](usage.zh.md) · [English](upgrading.md)

本页说明怎样把现有安装升级到新版本，以及怎样退回去。按你当初的安装方式看对应章节。

**从 0.4.0 及更早版本升级？** 0.5.0 打不开你现有的数据库。动手之前先看[从 0.4.0 及更早版本升级](#从-040-及更早版本升级到-050)。下面每套步骤都在备份之后、新版本第一次运行之前移开旧数据库。

- [先备份](#先备份)
- [一键 Docker 安装](#一键-docker-安装)
- [Docker Compose](#docker-compose)
- [源码与 systemd](#源码与-systemd)
- [桌面端](#桌面端)
- [回退](#回退)
- [从 0.4.0 及更早版本升级到 0.5.0](#从-040-及更早版本升级到-050)

## 先备份

下面每套步骤都先用当前版本做备份。回退时需要这些东西：

- 配置、人设、数据库和应用数据；
- 已安装的应用包；
- 凭据。[生命快照](usage.zh.md#生命快照备份与离线恢复)不含凭据和应用代码，只有快照是不够的。

备份里有密钥，请妥善保管。备份目录已经存在时，备份命令会停下，免得第二次运行盖掉你要退回去的那一份。下次升级前，先给上一次的备份改名。

升级通常不会丢数据，新版本沿用原来的配置和数据库。从 0.4.0 及更早版本升到 0.5.0 是例外：0.5.0 [拒绝打开旧数据库](#从-040-及更早版本升级到-050)。已安装的应用包不会跟着升级，所以每套步骤都单独有一步更新应用。

## 一键 Docker 安装

安装脚本创建的是名为 `qiuyue` 的容器和数据卷 `qiuyue-data`；0.5.0 起还有一个密钥卷 `qiuyue-vault`。再次运行安装脚本只会启动原来的容器，所以升级要换掉容器、保留数据卷。

1. 下载新镜像，给当前镜像另起一个名字，然后停掉容器。这一步只做一次：容器换过之后再做，`qiuyue:previous` 指向的会是新镜像。

   ```sh
   docker pull ghcr.io/qiuyue-os/qiuyue:latest
   docker tag "$(docker inspect -f '{{.Image}}' qiuyue)" qiuyue:previous
   docker stop qiuyue
   ```

2. 备份数据卷。

   ```sh
   mkdir -m 700 qiuyue-backup &&
     docker run --rm --network none --volumes-from qiuyue --entrypoint tar qiuyue:previous -C /data -cf - . > qiuyue-backup/data.tar
   ```

   0.5.0 及以后版本建的容器还挂载着 `qiuyue-vault` 卷，把密钥也备份出来，和 `data.tar` 分开存放。不要手动创建这个卷，安装脚本会拒绝使用不是它创建的卷。0.4.0 的容器没有密钥可复制。

   ```sh
   docker run --rm --network none --volumes-from qiuyue --entrypoint tar qiuyue:previous -C /run/qiuyue-vault -cf - . > qiuyue-backup/vault.tar
   ```

3. 从 0.4.0 及更早版本升级的，现在[移开旧数据库](#换一个新数据库)。这一步之后不要再启动旧版本：它会建一个旧格式的数据库，它的本地对话会删掉这个数据库里没有记录的图片。如果放弃升级，先[把文件移回去](#换一个新数据库)。

   ```sh
   docker run --rm --network none -v qiuyue-data:/data --entrypoint sh ghcr.io/qiuyue-os/qiuyue:latest -c 'mkdir /data/data/before-0.5.0 && mv /data/data/life.sqlite* /data/data/before-0.5.0/'
   ```

4. 删除容器，重新运行安装脚本。它会用原来的数据卷创建新容器。

   ```sh
   docker rm qiuyue
   curl -fsSL https://qiuyue-os.github.io/install.sh | sh -s -- zh
   ```

   从 0.4.0 及更早版本升级的，第二行换成下面这条。它会[加密实例](#升级之后)。完成后用第 2 步生成 `vault.tar` 的命令备份新的密钥卷。

   ```sh
   curl -fsSL https://qiuyue-os.github.io/install.sh | sh -s -- zh migrate
   ```

   如果当初用 `QIUYUE_PORT` 指定过端口，两条命令都要带上（`| QIUYUE_PORT=9000 sh -s -- zh migrate`）。手动改过旧容器的地方不会带到新容器。

5. 更新已安装的应用并重启。

   ```sh
   docker exec qiuyue node dist/cli.js apps upgrade all --config /data/config.json
   docker restart qiuyue
   ```

   也可以在**应用 → 应用市场**点**更新官方应用**，然后重启。没有保存 `WEBUI_TOKEN` 时，每次启动都会在 `docker logs qiuyue` 里打印新的登录令牌。

## Docker Compose

在 `docker-compose.yml` 所在目录执行，项目名才不会变。如果用了[密钥扩展配置](../docker-compose.vault.yml)，每条 `docker compose` 命令都要加上 `-f docker-compose.yml -f docker-compose.vault.yml`。

1. 停止服务并备份。

   ```sh
   docker compose stop qiuyue-webui qiuyue-daemon
   mkdir -m 700 ../qiuyue-backup &&
     cp docker-compose.yml ../qiuyue-backup/ &&
     docker compose run --rm -T --no-deps --entrypoint tar qiuyue-webui -C /data -cf - . > ../qiuyue-backup/data.tar
   ```

   如果 Compose 文件挂载了 `qiuyue-vault` 卷（0.5.0 起就是这样），把密钥备份出来，和 `data.tar` 分开存放。用了扩展配置的，改为备份你自己的密钥文件。

   ```sh
   docker compose run --rm -T --no-deps --entrypoint tar qiuyue-webui -C /run/qiuyue-vault -cf - . > ../qiuyue-backup/vault.tar
   ```

   从源码目录构建的，在 `mkdir` 那行后面加一行 `git rev-parse HEAD > ../qiuyue-backup/commit &&`，记下回退时要回到的提交。

2. 从 0.4.0 及更早版本升级的，趁现在的 Compose 文件还在，现在[移开旧数据库](#换一个新数据库)。这一步之后不要再启动旧版本：它会建一个旧格式的数据库，它的本地对话会删掉这个数据库里没有记录的图片。如果放弃升级，先[把文件移回去](#换一个新数据库)。

   ```sh
   docker compose run --rm --no-deps --entrypoint sh qiuyue-webui -c 'mkdir /data/data/before-0.5.0 && mv /data/data/life.sqlite* /data/data/before-0.5.0/'
   ```

3. 换成新版本。把 `docker-compose.yml` 换成新版[发布页](https://github.com/Qiuyue-OS/Qiuyue/releases)附带的那份，再补上你自己的改动。发布页不附带 `docker-compose.vault.yml`，用了扩展配置的，从仓库同一标签处取。如果设过 `QIUYUE_IMAGE`，改成新版本。然后下载镜像并启动服务：

   ```sh
   docker compose pull && docker compose up -d
   ```

   从 0.4.0 及更早版本升级的，改为执行下面这组命令，它会在服务启动前[加密实例](#升级之后)：

   ```sh
   docker compose pull &&
     docker compose run --rm --no-deps qiuyue-init migrate &&
     docker compose up -d
   ```

   完成后用第 1 步生成 `vault.tar` 的命令备份新的密钥卷。从源码目录构建的，把 `docker compose pull` 换成 `git pull && docker compose build`。某条命令失败时就停在那里，后面什么都不要执行，包括第 4 步和 `docker compose restart`、`start`、`up`：本地还是旧镜像时，它们会在清空的数据上启动旧版本。排除原因后重新做第 3 步，或者[把文件移回去](#换一个新数据库)。

4. 更新已安装的应用并重启。

   ```sh
   docker compose run --rm --no-deps qiuyue-webui apps upgrade all --config /data/config.json
   docker compose restart qiuyue-daemon qiuyue-webui
   ```

## 源码与 systemd

在源码目录执行。下面的命令假定 `config.json`、凭据文件和 `apps/` 都在源码目录的默认位置。

1. 停掉常驻进程和管理页。用 `service install` 装的服务，可以用 `node dist/cli.js service status --config config.json` 查到服务名，再执行 `systemctl --user stop <daemon-unit> <webui-unit>`。否则停掉你自己的服务或进程。

2. 用当前构建做备份，记下 `backup` 打印的快照目录。

   ```sh
   mkdir -m 700 ../qiuyue-backup &&
     git rev-parse HEAD > ../qiuyue-backup/commit &&
     npm start -- backup --config config.json &&
     cp -p config.json credentials*.json ../qiuyue-backup/ &&
     cp -a apps ../qiuyue-backup/
   ```

   `config.json` 里 `personaFile`、`systemPromptFile`、`systemPolicyFile` 指向的文件也复制过去。`init` 会把本地对话装进 `apps/`，所以只有这个目录不存在时才跳过最后一条。如果 `credentialsFile` 或 `appsDirectory` 指向别处，复制那些位置。

3. 更新代码并构建。要装某个发布版本，把 `git pull` 换成 `git fetch --tags && git checkout v<版本号>`。回退过的目录停在旧提交上、不在任何分支，先执行 `git switch main`。所需的 Node.js 版本见 [`.nvmrc`](../.nvmrc)。这一步失败时，数据仍是原样。构建产物可能只换了一半，这期间要继续用旧版本，先执行 `git checkout "$(cat ../qiuyue-backup/commit)" && npm ci && npm run build`。

   ```sh
   git pull && npm ci && npm run build
   ```

4. 从 0.4.0 及更早版本升级的，现在[移开旧数据库](#换一个新数据库)。这一步之后不要再切回旧构建启动：它会建一个旧格式的数据库，它的本地对话会删掉这个数据库里没有记录的图片。如果放弃升级，先[把文件移回去](#换一个新数据库)。

   ```sh
   mkdir data/before-0.5.0 && mv data/life.sqlite* data/before-0.5.0/
   ```

5. 升级已安装的应用，再检查一遍。

   ```sh
   npm start -- apps upgrade all --config config.json && npm start -- validate --config config.json
   ```

   `apps upgrade all` 按各应用包当初的安装来源重新安装，失败的会列出来。只要 `config.json` 里有实例指向既非内置、也未安装的应用（停用的实例也算），常驻进程就不会启动，缺的是官方应用包时，报错里给出安装命令。

6. 重新启动服务或进程。如果用的是 `service install` 装的服务，又换了 Node.js 版本，要先停掉两个服务再[重新安装](usage.zh.md#linux-无人值守启动)。

## 桌面端

1. 从托盘退出。
2. 复制数据目录：Windows 是 `%APPDATA%\QiuyueOS`，macOS 是 `~/Library/Application Support/QiuyueOS`，Linux 是 `~/.local/share/qiuyue-os`，便携版是 `userdata/`。
3. 下载新版本，先不要安装或打开。
4. 从 0.4.0 及更早版本升级的，现在[移开旧数据库](#换一个新数据库)：打开数据目录里的 `data` 文件夹，把名字以 `life.sqlite` 开头的文件都移进那里新建的 `before-0.5.0` 文件夹。这一步之后不要再打开旧版本：它会建一个旧格式的数据库，它的本地对话会删掉这个数据库里没有记录的图片。如果放弃升级，先[把文件移回去](#换一个新数据库)。
5. 按[桌面端指南](desktop.zh.md#数据存放升级与多数字生命)安装新版本。
6. 打开应用。从 0.4.0 及更早版本升级的，确认迁移凭据，在**应用 → 应用市场**点**更新官方应用**，然后重启服务。

## 回退

装回旧版本，再恢复升级前做的备份。不要让旧版本直接读升级过的数据。备份之后产生的内容会全部丢失，如果以后可能用得上，先换个名字把当前数据也备份一份。

0.5.0 之前的版本读不了凭据库。加密过凭据、手里又没有加密前的明文时，删掉 `config.json` 旁边的 `credentials.json`、`credentials.vault.json` 和 `credentials.oauth.json`（如果有），再重新填写密钥、重新登录。

做备份时应用已经被新版本更新过的，旧版本加载不了其中一些。退回后用旧版本重新装一次应用：

```sh
# 一键安装
docker exec qiuyue node dist/cli.js apps upgrade all --config /data/config.json && docker restart qiuyue
# Docker Compose
docker compose run --rm --no-deps qiuyue-webui apps upgrade all --config /data/config.json && docker compose restart qiuyue-daemon qiuyue-webui
# 源码安装，装完再启动
npm start -- apps upgrade all --config config.json
```

### 一键 Docker 安装

安装脚本总是装最新版，所以要自己用 `qiuyue:previous` 创建容器。第二条命令会替换数据卷里的内容，备份文件能正常读取时才执行。

```sh
docker stop qiuyue && docker rm qiuyue
tar -tf qiuyue-backup/data.tar > /dev/null && docker run --rm -i --network none -v qiuyue-data:/data --entrypoint sh qiuyue:previous -c 'find /data -mindepth 1 -delete && tar -C /data -xf -' < qiuyue-backup/data.tar
docker create --name qiuyue --label io.github.qiuyue-os.installer=1 --restart unless-stopped \
  --stop-timeout 30 -p 127.0.0.1:8848:8848 -v qiuyue-data:/data \
  qiuyue:previous webui --config /data/config.json --host 0.0.0.0 --managed --auto-start
docker start qiuyue
```

上面的参数用于退回 0.4.0。退回更晚的版本时，在镜像名前加上 `-v qiuyue-vault:/run/qiuyue-vault:ro -e CREDENTIALS_DIRECTORY=/run/qiuyue-vault -e QIUYUE_PUBLISHED_ON_LOOPBACK=1`。端口不是 8848 的，换成你自己的。

没做第 1 步就删了容器的，没有 `qiuyue:previous`，用原来那个版本的镜像代替，例如 `ghcr.io/qiuyue-os/qiuyue:0.4.0`。如果连 `data.tar` 也没有，并且从未运行过 `migrate`，数据还在卷里：跳过第二条命令；移开过数据库的，先移回来：

```sh
docker run --rm --network none -v qiuyue-data:/data --entrypoint sh ghcr.io/qiuyue-os/qiuyue:0.4.0 -c 'mv /data/data/before-0.5.0/life.sqlite* /data/data/ && rmdir /data/data/before-0.5.0'
```

### Docker Compose

写明要退回的版本，换回旧的 Compose 文件和数据，然后启动。第三条命令会替换 `docker-data` 里的内容。`down` 不要加 `-v`。

```sh
echo 'QIUYUE_IMAGE=ghcr.io/qiuyue-os/qiuyue:0.4.0' >> .env
docker compose down
cp ../qiuyue-backup/docker-compose.yml .
tar -tf ../qiuyue-backup/data.tar > /dev/null && docker compose run --rm -T --no-deps --entrypoint sh qiuyue-webui -c 'find /data -mindepth 1 -delete && tar -C /data -xf -' < ../qiuyue-backup/data.tar
docker compose up -d
```

`.env` 里的这一行让以后的 `docker compose` 命令一直用这个版本，再次升级时删掉。

从源码目录构建的，改为执行下面这组命令，回到第 1 步记下的提交并重新构建。下次升级前先执行 `git switch main`。

```sh
docker compose down
git checkout "$(cat ../qiuyue-backup/commit)"
docker compose build
tar -tf ../qiuyue-backup/data.tar > /dev/null && docker compose run --rm -T --no-deps --entrypoint sh qiuyue-webui -c 'find /data -mindepth 1 -delete && tar -C /data -xf -' < ../qiuyue-backup/data.tar
docker compose up -d
```

### 源码与 systemd

全部停掉后，构建旧提交，放回应用和凭据。用第 2 步的快照恢复，先预览再执行。没有 `apps/` 目录的，去掉 `mv` 和 `cp -a` 两行。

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

如果备份之后启用过凭据库，把 `credentials.vault.json` 也移出目录。然后启动服务。下次升级前给 `data/before-0.5.0` 改名。

`restore` 只写 `config.json` 所在目录里面的位置，也不经过符号链接写入，所以数据库、画作目录或 `appsDataDirectory` 在别处或是链接时，它会拒绝。从 0.4.0 及更早版本升级的，旧数据库还在 `before-0.5.0` 里，可以手动放回去。用下面的命令代替两条 `restore`，一条一条执行，再把第 2 步保存的人设和提示词文件复制回来。画作和应用数据原地不动。

```sh
ls data/before-0.5.0/life.sqlite
mkdir data/from-0.5.0
mv data/life.sqlite* data/from-0.5.0/
mv data/before-0.5.0/life.sqlite* data/
cp -p ../qiuyue-backup/config.json .
```

第一条找不到文件就停下。以前留下的 `data/from-0.5.0` 先改名，再执行第二条。0.5.0 从没建出数据库时，第三条会报错，接着往下做即可。`database` 指向别的文件时，把 `data` 换成那个文件所在的目录，把 `life.sqlite` 换成它的文件名。旧数据库放回原处之前，什么都不要启动。

### 桌面端

从托盘退出，从 [GitHub Releases](https://github.com/Qiuyue-OS/Qiuyue/releases) 装回上一个版本。把当前数据目录挪开，放回之前复制的那份，再启动应用。便携版则把复制的 `userdata/` 放进旧程序目录。

## 从 0.4.0 及更早版本升级到 0.5.0

全部变更见[更新日志](../CHANGELOG.md)。

**0.5.0 打不开 0.4.0 及更早任何版本建的数据库。** 这些数据库的 `user_version` 是 2 或更低，0.5.0 只打开 3。常驻进程不会启动，`status`、`memory`、`backup` 这类要读数据库的命令会报下面的错误（版本 2 的数据库）后退出：

```text
Unsupported database format (user_version 2). This release opens only user_version 3.
```

源码安装下，这时管理页只显示这条错误，代替它的所有页面。Docker 下，尚未加密的实例根本启动不了，安装脚本或 `qiuyue-init` 会说明原因。桌面端在确认迁移凭据时看到这条拒绝。`validate` 不打开数据库，所以不会报告这个问题。旧数据库里的内容不会被改动，也没有任何转换工具。先用某个旧版本启动一次同样没有用。

你可以：

- **留在现在的版本**，记忆和历史照常使用。
- **换一个新数据库升到 0.5.0。** 做完你那套步骤后，配置、人设、行为偏好、凭据、已安装的应用和应用数据目录都能沿用。旧数据库里的内容仍留在那里，新数据库从空白开始：
  - 记忆、对人的认识、聊天记录、计划、长期追求和画廊；
  - 活动和模型用量记录；
  - 应用存下的内容：收藏和备注、阅读与收听记录、Voice TTS 的语音库、本地对话的群聊。

  画作目录和应用数据目录里的文件仍在磁盘上，例如语音片段和本地对话里发过的图片，但只有旧数据库列得出它们。

### 升级之前

趁现在的版本还装着时做完。

1. **留一份明文凭据。** 0.5.0 可以把凭据移进加密的凭据库，旧版本读不了加密后的文件。各套步骤里的备份已经包含这一份。
2. **`config.json` 里没有 `timeZone` 的，补上。** 没写时旧版本按 `Asia/Shanghai` 处理，0.5.0 改用宿主机时区，容器里通常是 UTC。`init` 会写入这个键，手写或删改过的配置要检查一下。
3. **做一次生命快照**，用 `backup` 命令或 WebUI 的**备份与恢复**页。它是回退用的：0.5.0 既不能备份旧数据库，也用不了快照里的旧数据库。如果备份时报告遗忘清理尚未完成（forget cleanup is pending），说明以前某次 `memory forget` 还没删完。按提示处理到快照能做成为止，因为应用数据目录会沿用，而 0.5.0 不会再重试这次删除。Docker 下的命令：

   ```sh
   # 一键安装
   docker exec qiuyue node dist/cli.js backup --config /data/config.json
   # Docker Compose
   docker compose run --rm --no-deps qiuyue-webui backup --config /data/config.json
   ```

4. **检查符号链接。** 如果画作目录或 `appsDataDirectory` 是符号链接，0.4.0 及更早版本的快照会漏掉里面的文件且不提示，0.5.0 则拒绝备份。自己复制一份这些文件，再把配置改为真实目录。
5. **`socket` 路径很长的要改短。** 超过 107 字节（Linux）或 103 字节（macOS）的路径，现在启动时会被拒绝。默认位置是配置文件旁的 `data/control.sock`。
6. **早于 0.1.0 的安装想保留配置的，先做转换**，见[下文](#早于-010-的安装)。

### 升级之后

**Docker：实例已加密。** 用新的安装脚本或 Compose 文件时，凭据还是明文的 Docker 实例，要等步骤里的 `migrate` 命令加密之后才能启动。解锁密钥存在单独的 `qiuyue-vault` 卷里，必须保留（见 [Docker 密钥存储](usage.zh.md#docker-密钥存储)）。旧数据库还在原处时 `migrate` 会拒绝，因为旧版本读不了加密后的凭据，对旧版本来说加密无法撤销。

**桌面端：按提示确认迁移凭据。** 安装版用系统账户保护凭据库；便携版要求设置至少 12 个字符的密码，忘记后无法找回。

**源码安装：凭据不需要处理。** 启用[凭据库](usage.zh.md#凭据库)之前，凭据仍是明文。想改用 [`service install`](usage.zh.md#linux-无人值守启动) 生成的服务，先停用自己写的服务。

**所有安装方式：**

- 更新官方应用，上面每套步骤里都有这一步。更新之前，0.4.0 的哔哩哔哩、小红书和本地对话应用包无法加载，`config.json` 里引用了其中任何一个时，常驻进程不会启动。
- `config.json` 里的 `embedding.searchRerank.api` 如果是 `"standard"` 或 `"dashscope"`，分别改成 `"flat"` 或 `"nested"`。用旧名称时新版本无法启动。
- 如果 `config.json` 里有 `systemPromptFile`（在 0.4.0 的 WebUI 里保存过提示词就会有），这份完整模板仍然优先，页面上只读。想跟随内置规则、只改行为偏好，打开**人格与提示词 → 行为偏好**，选择**停用完整模板**。
- 模型调用连续 2 分钟收不到数据、应用工具调用超过 5 分钟，现在会超时。本地模型较慢的，调大 [`limits.modelIdleTimeoutMs`](configuration.zh.md#limits)。
- `/life` 页面已移除，请用 WebUI 的**此刻**和**对话**。已配对的浏览器打开 `/chat` 重新连接。
- `memory forget`、`apps migrate`、`identities migrate` 已移除，调用它们的脚本要改。管理记忆改用 `memory weaken`、`retire`、`restore` 或 `correct`。
- 第三方应用不能再使用 `AdapterMediaAsset`、`PluginActionResult`、`history.latestConversationMessage`（改用 `latestMessageId`）、`history.subscribeForgotten`、`history.legacySetting`、`settings-over-default-token` 凭据优先级和 `AppSemanticsConfig` 的贴纸字段。聊天应用要在 `ctx.messages` 里声明每一个发送消息的操作。`recordResult: false` 的原生查询，应用不提供 [`querySources`](app-messages.md#record-sources-when-presenting-history) 就不会引用任何来源。

### 换一个新数据库

上面每套步骤都在备份之后、新版本第一次运行之前做这一步。命令把 `life.sqlite` 连同它的 `-wal`、`-shm` 和锁文件移进旁边的 `before-0.5.0` 目录，0.5.0 随后会建一个空数据库。这个目录要留好：你的历史在里面，旧版本仍能打开。`config.json` 的 `database` 指向别的文件时，改为移走那个文件和旁边同名开头的几个文件。新版本运行之前就放弃升级的，把文件从 `before-0.5.0` 移回原处并删掉这个空目录，再启动旧版本。

如果先装了 0.5.0，数据仍是原样：0.5.0 拒绝打开旧数据库，旧数据库还在时 `migrate` 也会拒绝。继续之前先停掉秋月并备份。旧版本的 `backup` 命令已经不在了，而凭据加密后对旧版本来说无法撤销，所以直接复制文件：

- 一键 Docker 安装：安装脚本已经建出容器的，先执行 `docker stop qiuyue`。用下面这条代替第 2 步，然后做第 3 到第 5 步，第 4 步带 `migrate`。

  ```sh
  mkdir -m 700 qiuyue-backup &&
    docker run --rm --network none -v qiuyue-data:/data --entrypoint tar ghcr.io/qiuyue-os/qiuyue:0.4.0 -C /data -cf - . > qiuyue-backup/data.tar
  ```

  这条路径上没有 `qiuyue:previous`，第 4 步之后改用下面这条复制新密钥，代替第 2 步里的那条：

  ```sh
  docker run --rm --network none --volumes-from qiuyue --entrypoint tar ghcr.io/qiuyue-os/qiuyue:latest -C /run/qiuyue-vault -cf - . > qiuyue-backup/vault.tar
  ```

- Docker Compose：做第 1 到第 4 步。这时第 1 步复制到的 `docker-compose.yml` 已经是新版，回退时要用你原来版本发布页附带的那份。从源码目录构建的，从 `git reflog` 里找到原来的提交，写进 `../qiuyue-backup/commit`。
- 源码：停掉常驻进程和管理页，复制文件：

  ```sh
  mkdir -m 700 ../qiuyue-backup &&
    cp -a data apps ../qiuyue-backup/ &&
    cp -p config.json credentials*.json ../qiuyue-backup/
  git reflog
  ```

  人设和提示词文件也复制过去，把原来的提交写进 `../qiuyue-backup/commit`。然后做第 4 到第 6 步。这条路径上没有生命快照，回退时用手动放回的命令代替两条 `restore`。
- 桌面端：从托盘退出，做第 2 步，然后做第 4 步和第 6 步。

暂停状态和自主生活开关存在数据库里，所以新数据库起来时没有暂停，自主生活按 `config.json` 的 `life.enabled` 设置（默认开启）。到**管理 → 概览**确认一下。

### 0.4.0 及更早版本的快照

0.5.0 不会恢复它们。`restore` 及其预演会拒绝 0.4.0 生成的快照，报出它的 `user_version`，不做任何改动。0.1.3 及更早版本生成的快照会被直接拒绝。要读旧快照，用生成它的版本恢复。

### 早于 0.1.0 的安装

0.1.0 起的所有发布版本都使用 `apps` 配置结构。更早的安装想保留设置，先用 0.4.0 转换。0.5.0 没有迁移命令，旧的顶层键 `adapters`、`plugins`、`extensions`、`web`、`drawing`、`snowluma` 会被忽略，它们配置的东西会不声不响地缺失。转换不会让数据库变得能用：仍然要[换一个新数据库](#换一个新数据库)。

停掉常驻进程和管理页，做好备份，在 `v0.4.0` 的源码目录执行。聊天应用包只装配置里用到的；应用目录不是 `apps/` 的，加上 `--dir <appsDirectory>`。

```sh
git checkout v0.4.0
npm ci
npm run build
npm run app:install -- discord telegram qq-bot
npm start -- identities migrate --config config.json   # 仅 user_version 为 1 的数据库需要
npm start -- apps migrate --dry-run --config config.json
npm start -- apps migrate --config config.json
npm start -- validate --config config.json
```

SnowLuma 是第三方应用（[ADR-0035](adr/0035-remove-snowluma-and-add-official-qq-bot.md)）。迁移 SnowLuma 配置前，按 `qiuyue-app-snowluma` 仓库的 README 构建，再用 `apps install` 安装它的 `dist/` 目录。会话与人物标识不变，配置里引用它们的地方照常生效；SnowLuma 仍是 `platform: "qq"`，可以和官方 QQ Bot 并存。
