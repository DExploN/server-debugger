.DEFAULT_GOAL := check
.PHONY: prepare prepare-desktop check check-desktop

RUNNER_UID := $(shell id -u)
RUNNER_GID := $(shell id -g)
RUNNER_IMAGE := server-debugger-runner:$(RUNNER_UID)-$(RUNNER_GID)
DESKTOP_IMAGE := server-debugger-desktop:$(RUNNER_UID)-$(RUNNER_GID)
PNPM_CACHE := server-debugger-pnpm-10.24.0-$(RUNNER_UID)-$(RUNNER_GID)
LOCKFILE := pnpm-lock.yaml
CHECK_INPUTS := src scripts tests package.json $(LOCKFILE) \
	tsconfig.base.json tsconfig.core.json tsconfig.host.json tsconfig.main.json \
	tsconfig.preload.json tsconfig.renderer.json tsconfig.tests.json \
	.oxlintrc.json .oxfmtrc.json vite.config.ts vitest.config.ts playwright.config.ts
export CHECK_COMMAND ?= pnpm build && node --test tests/contracts/build.test.mjs tests/contracts/outputs.test.mjs && pnpm check

# Keep Docker and Buildx from reading the user's contexts or builder settings.
override local_docker = cli_home=$$(mktemp -d) && trap 'rm -rf -- "$$cli_home"' EXIT && \
	env -i PATH="$$PATH" HOME="$$cli_home" CHECK_COMMAND="$$CHECK_COMMAND" \
	DOCKER_BUILDKIT=1 docker --host=unix:///var/run/docker.sock

bind_ro = --mount "type=bind,source=$(CURDIR)/$(1),target=/workspace/$(1),readonly,bind-recursive=disabled"
# The image already gives node ownership of this mount point.
store_mount := --mount type=volume,source=$(PNPM_CACHE),target=/home/node/tmp --env TMPDIR=/tmp
tmpfs_options := rw,exec,mode=0700,uid=$(RUNNER_UID),gid=$(RUNNER_GID)

prepare:
	$(local_docker) build --builder default --build-arg RUNNER_UID=$(RUNNER_UID) --build-arg RUNNER_GID=$(RUNNER_GID) \
		--tag $(RUNNER_IMAGE) - < tests/environment/runner.Dockerfile
	$(local_docker) run --rm --pull=never $(store_mount) $(call bind_ro,$(LOCKFILE)) \
		$(RUNNER_IMAGE) pnpm fetch --ignore-scripts --store-dir=/home/node/tmp

prepare-desktop: prepare
	$(local_docker) build --builder default --build-arg RUNNER_IMAGE=$(RUNNER_IMAGE) \
		--tag $(DESKTOP_IMAGE) - < tests/environment/desktop.Dockerfile

check-desktop: export CHECK_COMMAND = pnpm build && pnpm test:e2e
check-desktop:
	$(MAKE) check RUNNER_IMAGE=$(DESKTOP_IMAGE) CHECK_PREFIX='xvfb-run -a env SD_E2E_CONTAINER=1'

# Xvfb signals readiness to xvfb-run, which must run below PID 1.
check:
	$(local_docker) run --rm --pull=never --network=none $(if $(CHECK_PREFIX),--init) $(store_mount) --env CHECK_COMMAND \
		$(foreach input,$(CHECK_INPUTS),$(call bind_ro,$(input))) \
		--tmpfs /workspace/node_modules:$(tmpfs_options) --tmpfs /home/node/out:$(tmpfs_options) \
		$(RUNNER_IMAGE) sh -ec 'pnpm install --offline --frozen-lockfile --ignore-scripts --store-dir=/home/node/tmp && exec $(if $(CHECK_PREFIX),$(CHECK_PREFIX) )sh -ec "$$CHECK_COMMAND"'
