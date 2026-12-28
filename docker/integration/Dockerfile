ARG CODEX_IMAGE
ARG DESKTOP_IMAGE
FROM ${CODEX_IMAGE} AS codex
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS dependencies

ARG RUNNER_UID
ARG RUNNER_GID

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssh-client=1:9.2p1-2+deb12u10 gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/* \
    && test "$RUNNER_UID" -gt 0 && test "$RUNNER_GID" -gt 0 \
    && groupmod --gid "$RUNNER_GID" node \
    && usermod --uid "$RUNNER_UID" --gid node node \
    && install -d -m 0700 -o node -g node /home/node /output \
    && npm install --global --ignore-scripts --no-audit --no-fund --cache /tmp/pnpm-install-cache pnpm@10.24.0 \
    && rm -rf /tmp/pnpm-install-cache

WORKDIR /workspace
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts --store-dir=/tmp/pnpm-store \
    && rm -rf /tmp/pnpm-store

FROM ${DESKTOP_IMAGE}

USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssh-client=1:9.2p1-2+deb12u10 strace \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o node -g node /output \
    && chown root:root /workspace && chmod 755 /workspace \
    && mv /home/node/electron /opt/server-debugger-electron

COPY --from=codex /usr/lib/server-debugger/codex /usr/lib/server-debugger/codex
COPY --from=dependencies /workspace/package.json /workspace/pnpm-lock.yaml ./
COPY --from=dependencies /workspace/node_modules ./node_modules

ENV SD_OUT=/output TMPDIR=/tmp ELECTRON_OVERRIDE_DIST_PATH=/opt/server-debugger-electron/45.8.2
USER node:node
CMD ["sh"]
