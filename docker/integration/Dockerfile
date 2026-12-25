FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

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

ENV HOME=/home/node SD_OUT=/output
USER node:node
CMD ["sh"]
