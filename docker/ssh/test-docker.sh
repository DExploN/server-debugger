#!/bin/sh
set -eu

uid=$(/usr/bin/id -u)
instance=$(printf '%064d' "$uid")
case "$#:$*" in
    '4:container inspect -- nginx')
        printf '[{"Name":"/nginx","Id":"%s"}]\n' "$instance"
        ;;
    "3:logs -- $instance")
        printf 'nginx uid=%s\n' "$uid"
        ;;
    '1:ps')
        printf 'synthetic docker uid=%s nginx\n' "$uid"
        ;;
    '2:ps -a')
        printf 'synthetic docker started uid=%s\n' "$uid"
        /usr/bin/timeout 15 /usr/bin/cat /opt/server-debugger-test/docker-release >/dev/null
        printf 'synthetic docker finished\n'
        ;;
    *) exit 64 ;;
esac
