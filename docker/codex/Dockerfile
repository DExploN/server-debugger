ARG RUNNER_IMAGE
FROM ${RUNNER_IMAGE} AS codex

ARG CODEX_VERSION
USER root
RUN set -eu; \
    test -n "$CODEX_VERSION"; \
    env -i PATH=/usr/local/bin:/usr/bin:/bin npm install --global --ignore-scripts \
        --no-audit --no-fund --registry=https://registry.npmjs.org/ --userconfig=/dev/null \
        --cache=/tmp/codex-npm-cache "@openai/codex@$CODEX_VERSION"; \
    node -e 'const assert = require("node:assert/strict"); const root = "/usr/local/lib/node_modules/@openai/codex"; assert.equal(require(root + "/package.json").version, process.argv[1]); assert.equal(require(root + "/node_modules/@openai/codex-linux-x64/package.json").version, process.argv[1] + "-linux-x64")' "$CODEX_VERSION"; \
    rm -rf /tmp/codex-npm-cache

FROM codex AS probe
ARG CODEX_VERSION
ENV CODEX_VERSION=${CODEX_VERSION}
LABEL server-debugger.codex-version="${CODEX_VERSION}"
RUN set -eu; \
    vendor=/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl; \
    install -D -m 0755 "$vendor/bin/codex" /usr/lib/server-debugger/codex; \
    install -m 0755 "$vendor/codex-resources/bwrap" /usr/bin/bwrap; \
    /usr/lib/server-debugger/codex --version | grep -Fx "codex-cli $CODEX_VERSION"; \
    /usr/bin/bwrap --version
USER node:node

FROM probe AS qemu
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends qemu-system-x86 linux-image-amd64 busybox-static cpio openssh-client \
    && chmod a+r "$(readlink -f /vmlinuz)" \
    && rm -rf /var/lib/apt/lists/*
USER node:node
