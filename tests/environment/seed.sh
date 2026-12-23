#!/bin/sh
set -eu

case "${1-}" in
    test-prod)
        timeout=30s
        printf '%s\n' 'GET /index 200 ok' 'GET /api/orders 502 timeout' 'GET /api/cart 502 refused' \
            > /var/log/nginx/access.log
        ;;
    test-stage)
        timeout=60s
        printf '%s\n' 'GET /health 200 stage' > /var/log/nginx/access.log
        ;;
    *)
        printf '%s\n' 'Expected test-prod or test-stage' >&2
        exit 1
        ;;
esac

mkdir -p /home/tester/fixtures /home/tester/work
printf 'proxy_read_timeout %s;\n' "$timeout" > /etc/nginx/nginx.conf
