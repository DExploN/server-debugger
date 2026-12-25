ARG RUNNER_IMAGE
FROM ${RUNNER_IMAGE}
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends qemu-system-x86 linux-image-amd64 busybox-static cpio \
    && chmod a+r "$(readlink -f /vmlinuz)" \
    && rm -rf /var/lib/apt/lists/*
USER node:node
