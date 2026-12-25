FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS base
FROM docker.io/library/docker:28.5.2-cli@sha256:625d9431a9f54c5a2bc90f24f0e1c3d55b1349fd857dd85035f98c2c9acbdd4d AS cli

FROM base AS electron

ARG TARGETARCH

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl unzip \
    && rm -rf /var/lib/apt/lists/*

# SHA-256 values are from Electron v45.8.2's published SHASUMS256.txt.
RUN set -eu; \
    case "$TARGETARCH" in \
        amd64) arch=x64; sha256=fac4e412c83c71d4fe78c098aba46486db84e76e7511bce28dfe914ee2c737a3 ;; \
        arm64) arch=arm64; sha256=95495383472fad0dd0ad369db46ec53b59ec74b47ce44efc3f67011b8b31eecc ;; \
        *) echo "Electron archive is not pinned for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl --fail --silent --show-error --location --retry 3 \
        "https://github.com/electron/electron/releases/download/v45.8.2/electron-v45.8.2-linux-$arch.zip" \
        --output /tmp/electron.zip; \
    printf '%s  %s\n' "$sha256" /tmp/electron.zip | sha256sum --check; \
    unzip -q /tmp/electron.zip -d /electron; \
    test -x /electron/electron; \
    rm /tmp/electron.zip

FROM base AS runner

RUN apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/*

ARG RUNNER_UID=1000
ARG RUNNER_GID=1000
LABEL server-debugger.runner-user="${RUNNER_UID}:${RUNNER_GID}"

ENV HOME=/home/node \
    SD_OUT=/home/node/out \
    TMPDIR=/home/node/tmp \
    ELECTRON_OVERRIDE_DIST_PATH=/home/node/electron/45.8.2

RUN test "$RUNNER_UID" -gt 0 && test "$RUNNER_GID" -gt 0 \
    && groupmod --gid "$RUNNER_GID" node \
    && usermod --uid "$RUNNER_UID" --gid node node \
    && install -d -m 0700 -o node -g node "$HOME" "$SD_OUT" "$TMPDIR" /workspace \
    && npm install --global --ignore-scripts --no-audit --no-fund --cache /tmp/pnpm-install-cache pnpm@10.24.0 \
    && rm -rf /tmp/pnpm-install-cache

COPY --from=electron /electron/ ${ELECTRON_OVERRIDE_DIST_PATH}/

WORKDIR /workspace
USER node:node
CMD ["sh"]

FROM runner AS topology
COPY --from=cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
FROM runner
