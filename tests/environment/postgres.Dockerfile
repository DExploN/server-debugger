FROM postgres:18.2-alpine@sha256:035b9ab53cfa147d7202b61f5f7782b939ae815b7d6bc81c96b7b42ff1fca950

ARG RUNNER_UID
ARG RUNNER_GID

RUN test "$RUNNER_UID" -gt 0 && test "$RUNNER_GID" -gt 0 \
    && addgroup -g "$RUNNER_GID" dbtester \
    && adduser -D -u "$RUNNER_UID" -G dbtester dbtester

USER dbtester:dbtester
