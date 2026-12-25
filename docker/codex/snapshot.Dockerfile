ARG CODEX_QEMU_IMAGE
FROM ${CODEX_QEMU_IMAGE}
COPY --chown=node:node . /workspace/
