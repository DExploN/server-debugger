ARG RUNNER_IMAGE=server-debugger-runner
FROM ${RUNNER_IMAGE}

USER root
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        libgtk-3-0 libnss3 libgbm1 libasound2 xvfb xauth \
    && rm -rf /var/lib/apt/lists/*
USER node:node
