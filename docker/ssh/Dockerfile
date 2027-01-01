FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS sandbox

ARG RUNNER_UID
ARG RUNNER_GID

RUN test -x /usr/sbin/policy-rc.d \
    && apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server=1:9.2p1-2+deb12u10 perl strace \
    && rm -f /etc/ssh/ssh_host_* \
    && rm -rf /var/lib/apt/lists/* \
    && test "$RUNNER_UID" -gt 0 && test "$RUNNER_GID" -gt 0 \
    && groupadd --gid "$RUNNER_GID" tester \
    && useradd --uid "$RUNNER_UID" --gid tester --create-home --shell /bin/sh tester \
    && passwd -d tester \
    && install -d -m 0755 /run/sshd \
    && install -d -o tester -g tester -m 0755 /etc/nginx \
    && install -d -m 0755 /var/log/nginx /var/log/nginx-other \
    && install -m 0644 -o tester -g tester /dev/null /var/log/nginx/access.log \
    && install -d -o tester -g tester -m 0755 /var/log/nginx/mutable \
    && install -m 0644 /dev/null /var/log/nginx/mutable/access.log \
    && install -m 0644 /dev/null /var/log/nginx-other/access.log \
    && install -m 0644 /dev/null /var/log/nginx/hard-link-source.log \
    && ln /var/log/nginx/hard-link-source.log /var/log/nginx/hard-link.log \
    && ln -s access.log /var/log/nginx/final-link.log \
    && ln -s . /var/log/nginx/via-link \
    && printf '%s\n' t15-protected-marker > /var/log/nginx/root-only.log \
    && chmod 0000 /var/log/nginx/root-only.log \
    && install -m 0600 /dev/null /home/tester/root-only \
    && printf '%s\n' protected > /home/tester/root-only

COPY docker/ssh/sshd_config /etc/ssh/server-debugger-sshd_config

ENV HOME=/home/tester
USER tester:tester
CMD ["sh"]

FROM sandbox AS integration

USER root
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends sudo \
    && rm -rf /var/lib/apt/lists/*

COPY --chown=0:0 --chmod=0440 docker/ssh/test-sudoers /etc/sudoers.d/server-debugger
COPY --chown=0:0 --chmod=0755 docker/ssh/test-docker.sh /usr/bin/docker

RUN visudo -c \
    && install -d -o root -g root -m 0755 /opt/server-debugger-test/window-bin \
    && ln -s /usr/bin/ls /usr/bin/cat /usr/bin/sudo /opt/server-debugger-test/window-bin/ \
    && printf 'synthetic first\nsynthetic second\n' > /opt/server-debugger-test/protected.env \
    && chmod 0400 /opt/server-debugger-test/protected.env \
    && ln -s protected.env /opt/server-debugger-test/read-link \
    && mkfifo -m 0620 /opt/server-debugger-test/docker-release \
    && chgrp tester /opt/server-debugger-test/docker-release

USER tester:tester
