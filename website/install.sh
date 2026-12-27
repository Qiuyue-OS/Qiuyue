#!/bin/sh
# Qiuyue OS for Docker. Keep the entry point last for curl | sh.
set -eu

say() {
    if [ "$lang" = zh ]; then printf '%s\n' "$1"; else printf '%s\n' "$2"; fi
}

fail() {
    say "$@" >&2
    exit 1
}

install_qiuyue() {
    image=ghcr.io/qiuyue-os/qiuyue:latest
    mount=qiuyue-data:/data

    docker pull "$image"
    docker volume create --label "$label=1" qiuyue-data >/dev/null
    owner=$(docker volume inspect -f "{{index .Labels \"$label\"}}" qiuyue-data)
    [ "$owner" = 1 ] || fail '已有同名数据卷 qiuyue-data，未修改。' 'Volume qiuyue-data is already in use. Left it untouched.'

    # The image owns /data as node. Only initialize a new profile.
    docker run --rm --network none -v "$mount" --entrypoint sh "$image" -ec '
        if [ ! -f /data/config.json ]; then
            exec node dist/cli.js init --config /data/config.json --lang "$1"
        fi
    ' sh "$lang" >/dev/null

    container=$(docker create --name qiuyue --label "$label=1" --restart unless-stopped \
        --stop-timeout 30 -p "127.0.0.1:$port:8848" -v "$mount" "$image" \
        webui --config /data/config.json --host 0.0.0.0 --managed --auto-start)
    if ! docker start "$container" >/dev/null; then
        # A failed port bind leaves the name reserved. Release only the new,
        # never-started container, keeping its data volume for another attempt.
        if [ "$(docker container inspect -f '{{.State.Status}}' "$container")" = created ]; then
            docker rm "$container" >/dev/null
        fi
        fail "启动失败。如果端口 $port 已占用，请设置 QIUYUE_PORT 后重试。" \
             "Startup failed. If port $port is busy, set QIUYUE_PORT and retry."
    fi
}

show_login() {
    # Ignore tokens from earlier starts. Never put a credential in the URL.
    started=$(docker container inspect -f '{{.State.StartedAt}}' qiuyue)
    address=$(docker port qiuyue 8848/tcp)
    tries=0
    while [ "$tries" -lt 30 ]; do
        login=$(docker logs --since "$started" qiuyue | \
            grep -E '访问令牌：|的值登录|access token:|Sign in with the value of' | tail -n 1)
        if [ -n "$login" ]; then
            printf '\n%s\n' "$login"
            say '远程部署时，在自己的电脑上建立 SSH 隧道（替换 user@server）。' 'For a remote host, open an SSH tunnel on your computer (replace user@server).'
            printf 'ssh -N -L %s:%s user@server\n' "${address##*:}" "$address"
            say "打开 http://$address 按向导配置视觉模型并启动。" "Open http://$address to set up a vision model and start."
            return
        fi
        tries=$((tries + 1))
        sleep 1
    done
    fail '未能确认管理页已就绪，请查看 docker logs qiuyue' 'Could not confirm WebUI startup. Check docker logs qiuyue'
}

main() {
    lang=${1:-en}
    case "$lang" in zh|en) ;; *) fail '用法：sh install.sh [zh|en]' 'Usage: sh install.sh [zh|en]' ;; esac
    port=${QIUYUE_PORT:-8848}
    case "$port" in *[!0-9]*|0*) fail 'QIUYUE_PORT 应为端口号。' 'QIUYUE_PORT must be a port number.' ;; esac
    [ "$port" -le 65535 ] || fail 'QIUYUE_PORT 超出范围。' 'QIUYUE_PORT is out of range.'
    command -v docker >/dev/null || fail '请先安装 Docker。' 'Install Docker first.'
    docker info >/dev/null || fail '请启动 Docker 并确认当前用户有访问权限。' 'Start Docker and check your user has access.'

    label=io.github.qiuyue-os.installer
    if owner=$(docker container inspect -f "{{index .Config.Labels \"$label\"}}" qiuyue 2>/dev/null); then
        [ "$owner" = 1 ] || fail '已有同名容器 qiuyue，未修改。' 'Container qiuyue is already in use. Left it untouched.'
        docker start qiuyue >/dev/null
    else
        install_qiuyue
    fi
    show_login
}

main "$@"
