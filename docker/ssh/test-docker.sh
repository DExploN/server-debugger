#!/bin/sh
set -eu

case "$#:$*" in
    '1:ps')
        printf 'synthetic docker uid=%s\n' "$(/usr/bin/id -u)"
        ;;
    '2:ps -a')
        printf 'synthetic docker started uid=%s\n' "$(/usr/bin/id -u)"
        /usr/bin/timeout 15 /usr/bin/cat /opt/server-debugger-test/docker-release >/dev/null
        printf 'synthetic docker finished\n'
        ;;
    *) exit 64 ;;
esac
