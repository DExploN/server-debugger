#!/bin/sh
set -eu

case "${1-}" in
    ''|[!A-Za-z0-9]*|*[!A-Za-z0-9_-]*) exit 2 ;;
esac
test "$#" -eq 2 && test "${#1}" -le 128 || exit 2
printf '%s\n' "$1" >> "/home/tester/fixtures/.starts/$1"

printf '%s\n' "$1" >> "$2" || exit 1
exec sleep infinity
