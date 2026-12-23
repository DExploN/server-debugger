FROM server-debugger-codex:probe AS probe
USER root
RUN set -eu; \
    vendor=/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl; \
    install -D -m 0755 "$vendor/bin/codex" /usr/lib/server-debugger/codex; \
    install -m 0755 "$vendor/codex-resources/bwrap" /usr/bin/bwrap; \
    /usr/lib/server-debugger/codex --version | grep -Fx 'codex-cli 0.179.0'; \
    /usr/bin/bwrap --version
USER 1000:1000

FROM probe AS qemu
USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
    qemu-system-x86 linux-image-amd64 busybox-static cpio
USER 1000:1000
