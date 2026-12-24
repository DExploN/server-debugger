FROM server-debugger-codex:probe AS probe
ARG RUNNER_UID=1000
ARG RUNNER_GID=1000
USER root
RUN set -eu; \
    vendor=/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl; \
    install -D -m 0755 "$vendor/bin/codex" /usr/lib/server-debugger/codex; \
    install -m 0755 "$vendor/codex-resources/bwrap" /usr/bin/bwrap; \
    /usr/lib/server-debugger/codex --version | grep -Fx 'codex-cli 0.179.0'; \
    /usr/bin/bwrap --version
USER ${RUNNER_UID}:${RUNNER_GID}

FROM probe AS qemu
ARG RUNNER_UID=1000
ARG RUNNER_GID=1000
USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
    qemu-system-x86 linux-image-amd64 busybox-static cpio
USER ${RUNNER_UID}:${RUNNER_GID}
