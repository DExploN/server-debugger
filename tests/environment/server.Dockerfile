FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c

ARG RUNNER_UID
ARG RUNNER_GID

RUN test -x /usr/sbin/policy-rc.d \
    && apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends openssh-server=1:9.2p1-2+deb12u10 \
    && rm -f /etc/ssh/ssh_host_* \
    && rm -rf /var/lib/apt/lists/* \
    && test "$RUNNER_UID" -gt 0 && test "$RUNNER_GID" -gt 0 \
    && groupadd --gid "$RUNNER_GID" tester \
    && useradd --uid "$RUNNER_UID" --gid tester --create-home --shell /bin/sh tester \
    && passwd -d tester \
    && install -d -m 0755 /run/sshd \
    && install -d -o tester -g tester -m 0755 /etc/nginx /var/log/nginx \
    && install -m 0600 /dev/null /home/tester/root-only \
    && printf '%s\n' protected > /home/tester/root-only

COPY tests/environment/sshd_config /etc/ssh/server-debugger-sshd_config

ENV HOME=/home/tester
USER tester:tester
CMD ["sh"]
