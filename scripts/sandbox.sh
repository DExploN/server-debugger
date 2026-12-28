#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { echo "$*" >&2; exit 1; }
action=${1:-}
case "$action" in up|status|down) ;; *) fail "Expected up, status or down" ;; esac
gid=$(id -g)
(( UID && gid )) || fail "Run as an unprivileged user"
if [[ -e .env || -L .env ]]; then
    [[ -f .env && ! -L .env ]] || fail "Expected a regular .env file"
    [[ $(stat -c %h .env) == 1 && $(stat -c %s .env) -le 65536 ]] || fail "Invalid .env file"
    declare -A ids=()
    while IFS= read -r line || [[ -n $line ]]; do
        [[ $line =~ ^[[:space:]]*HOST_(UID|GID)([[:space:]]|=|$) ]] || continue
        [[ $line =~ ^[[:space:]]*HOST_(UID|GID)[[:space:]]*=[[:space:]]*([0-9]+)[[:space:]]*$ ]] ||
            fail "Invalid HOST_UID or HOST_GID in .env"
        name=${BASH_REMATCH[1]}
        [[ ! -v ids[$name] ]] || fail "Duplicate HOST_$name in .env"
        ids[$name]=${BASH_REMATCH[2]}
    done < .env
    [[ ${#ids[@]} == 0 || ${ids[UID]-}:${ids[GID]-} == "$UID:$gid" ]] ||
        fail "Set both HOST_UID and HOST_GID to the current user in .env"
fi

common=$(git rev-parse --path-format=absolute --git-common-dir)
base=${common%/*}/.local
dir=$base/sandbox
[[ $dir =~ ^/[a-zA-Z0-9_./-]+$ ]] || fail "Unsupported SSH config path"
for path in "$base" "$dir"; do
    mkdir -p "$path"
    [[ -d $path && -O $path && ! -L $path ]] || fail "Invalid directory: $path"
    mode=$(stat -c %a "$path")
    (( (8#$mode & 0022) == 0 )) || fail "Unsafe permissions on $path"
done
(( (8#$mode & 0077) == 0 )) || fail "Expected a private sandbox directory (0700)"
config=$dir/config
identity=$dir/id_ed25519
image=server-debugger-ssh-sandbox:$UID-$gid

docker_cli() {
    env -i PATH=/usr/bin:/bin HOME="$dir" SD_SSH_IMAGE="$image" SD_USER="$UID:$gid" \
        docker --host=unix:///var/run/docker.sock "$@"
}
compose() {
    docker_cli compose --env-file /dev/null -p "sd-sandbox-$UID-$gid" -f docker/ssh/sandbox.yaml "$@"
}
profile() {
    cat <<CONFIG
Host sd-local
    Port 2222
    UserKnownHostsFile $dir/sd-local.known_hosts

Host sd-stage
    Port 2223
    UserKnownHostsFile $dir/sd-stage.known_hosts

Host sd-local sd-stage
    HostName 127.0.0.1
    User tester
    IdentityFile $identity
    IdentitiesOnly yes
    IdentityAgent none
    BatchMode yes
    StrictHostKeyChecking yes
    GlobalKnownHostsFile /dev/null
    UpdateHostKeys no
    ForwardAgent no
    ControlPath none
    ConnectTimeout 5
CONFIG
}

start_server() (
    service=$1 alias=$2 port=$3 fixture=$4
    existing=$(compose ps -aq "$service")
    if [[ -z $existing ]]; then
        trap 'compose rm -sf "$service"' EXIT
    else
        trap 'compose stop "$service"' EXIT
    fi
    compose up -d --no-recreate "$service"
    remote=(exec -T "$service")
    if [[ -z $existing ]]; then
        compose "${remote[@]}" sh -s -- "$fixture" < tests/environment/seed.sh
        /usr/bin/ssh-keygen -y -P '' -f "$identity" | compose "${remote[@]}" sh -ec '
            umask 077
            cd "$HOME"
            mkdir .ssh
            cat > .ssh/authorized_keys
            /usr/bin/ssh-keygen -q -t ed25519 -N "" -f .ssh/ssh_host_ed25519_key
        '
        key=$(compose "${remote[@]}" cat /home/tester/.ssh/ssh_host_ed25519_key.pub)
        [[ $key =~ ^(ssh-ed25519\ [A-Za-z0-9+/]{68})([[:space:]]|$) ]] || fail "Invalid host key"
        printf '[127.0.0.1]:%s %s\n' "$port" "${BASH_REMATCH[1]}" > "$dir/$alias.known_hosts"
    fi
    compose "${remote[@]}" /usr/sbin/sshd -f /etc/ssh/server-debugger-sshd_config
    trap - EXIT
)

if [[ $action == down ]]; then
    compose stop
    exit
fi
echo "Include $config"
running=$(compose ps --status running --services)
if [[ $action == up ]]; then
    if ! docker_cli image inspect "$image" >/dev/null 2>&1; then
        env -u TAR_OPTIONS tar --no-recursion -cf - docker/ssh/Dockerfile docker/ssh/sshd_config docker/ssh/test-sudoers docker/ssh/test-docker.sh |
            docker_cli build --build-arg RUNNER_UID="$UID" --build-arg RUNNER_GID="$gid" \
                --target sandbox -f docker/ssh/Dockerfile -t "$image" -
    fi
    [[ -f $identity ]] || /usr/bin/ssh-keygen -q -t ed25519 -N '' -f "$identity"
    profile > "$config.tmp"
    mv -f "$config.tmp" "$config"
fi

check_server() {
    local service=$1 alias=$2 port=$3 hostname
    if ! grep -Fxq "$service" <<< "$running"; then
        if [[ $action == status ]]; then
            echo "$alias stopped"
            return
        fi
        start_server "$@"
    fi
    profile | cmp -s - "$config" || fail "Unexpected sandbox SSH config"
    hostname=$(timeout 10 /usr/bin/ssh -F "$config" -T "$alias" /usr/bin/hostname)
    [[ $hostname == "$alias" ]] || fail "Unexpected hostname for $alias"
    echo "$alias ready (tester@127.0.0.1:$port)"
}
check_server server-1 sd-local 2222 test-prod
check_server server-2 sd-stage 2223 test-stage
