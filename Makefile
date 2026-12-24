.DEFAULT_GOAL := check
.PHONY: prepare prepare-desktop prepare-integration check check-desktop check-topology check-images

RUNNER_UID := $(shell id -u)
RUNNER_GID := $(shell id -g)
RUNNER_IMAGE := server-debugger-runner:$(RUNNER_UID)-$(RUNNER_GID)
DESKTOP_IMAGE := server-debugger-desktop:$(RUNNER_UID)-$(RUNNER_GID)
TOPOLOGY_IMAGE := server-debugger-topology:$(RUNNER_UID)-$(RUNNER_GID)
INTEGRATION_IMAGE := server-debugger-integration:local
SSH_IMAGE := server-debugger-ssh:local
POSTGRES_IMAGE := server-debugger-postgres:18.2-local
CLICKHOUSE_IMAGE := server-debugger-clickhouse:26.2.4-local
MYSQL_IMAGE := server-debugger-mysql:8.4-local
MARIADB_IMAGE := server-debugger-mariadb:11.4-local
override IMAGE_PINS := tests/environment/images.json
override IMAGE_STATE := .run/images.json
override ENGINE_STATE := .run/engine.json
override ENGINE_ENDPOINT := unix:///var/run/docker.sock
PNPM_CACHE := server-debugger-pnpm-10.24.0-$(RUNNER_UID)-$(RUNNER_GID)
override LOCKFILE := pnpm-lock.yaml
export CHECK_COMMAND ?= pnpm build && node --test tests/contracts/build.test.mjs tests/contracts/outputs.test.mjs && pnpm check

# Keep Docker and Buildx from reading the user's contexts or builder settings.
override docker_home = cli_home=$$(mktemp -d /tmp/server-debugger.XXXXXX) && trap 'rm -rf -- "$$cli_home"' EXIT
override docker_cli = \
	env -i PATH=/usr/bin:/bin HOME="$$cli_home" CHECK_COMMAND="$$CHECK_COMMAND" \
	DOCKER_BUILDKIT=1 docker --host=$(ENGINE_ENDPOINT)
# The image already gives node ownership of this mount point.
store_mount := --mount type=volume,source=$(PNPM_CACHE),target=/home/node/tmp --env TMPDIR=/tmp
tmpfs_options := rw,exec,mode=0700,uid=$(RUNNER_UID),gid=$(RUNNER_GID)
build_user := --build-arg RUNNER_UID=$(RUNNER_UID) --build-arg RUNNER_GID=$(RUNNER_GID)
offline_run := run --rm --pull=never --network=none
comma := ,

define input_controller
	for dir in scripts tests tests/environment; do \
		test -d "$$dir" && test ! -L "$$dir" || exit 1; \
	done; \
	for file in package.json scripts/prepare-inputs.mjs tests/environment/inputs.mjs; do \
		test -f "$$file" && test ! -L "$$file" && test "$$(stat -c %h -- "$$file")" -eq 1 || exit 1; \
	done; \
	stage() { env -u NODE_OPTIONS -u NODE_PATH node scripts/prepare-inputs.mjs "$$@"; }
endef

define image_state
	lock_sha=$$(sha256sum < "$$snapshot/$(LOCKFILE)"); \
	pins_sha=$$(sha256sum < "$$snapshot/$(IMAGE_PINS)"); \
	runner_id=$$($(docker_cli) image inspect --format '{{.Id}}' $(INTEGRATION_IMAGE)); \
	server_id=$$($(docker_cli) image inspect --format '{{.Id}}' $(SSH_IMAGE)); \
	resolver_id=$$($(docker_cli) image inspect --format '{{.Id}}' $(TOPOLOGY_IMAGE)); \
	postgres_id=$$($(docker_cli) image inspect --format '{{.Id}}' $(POSTGRES_IMAGE)); \
	clickhouse_id=$$($(docker_cli) image inspect --format '{{.Id}}' $(CLICKHOUSE_IMAGE)); \
	mysql_id=$$($(docker_cli) image inspect --format '{{.Id}}' $(MYSQL_IMAGE)); \
	mariadb_id=$$($(docker_cli) image inspect --format '{{.Id}}' $(MARIADB_IMAGE)); \
	state=$$(printf '{\n  "lockSha256": "%s",\n  "pinsSha256": "%s",\n  "resolverId": "%s",\n  "images": {\n    "%s": "%s",\n    "%s": "%s",\n    "%s": "%s",\n    "%s": "%s",\n    "%s": "%s",\n    "%s": "%s"\n  }\n}\n' \
		"$${lock_sha%% *}" "$${pins_sha%% *}" "$$resolver_id" $(INTEGRATION_IMAGE) "$$runner_id" $(SSH_IMAGE) "$$server_id" $(POSTGRES_IMAGE) "$$postgres_id" $(CLICKHOUSE_IMAGE) "$$clickhouse_id" $(MYSQL_IMAGE) "$$mysql_id" $(MARIADB_IMAGE) "$$mariadb_id")
endef

override build_topology = $(docker_cli) build --builder default $(build_user) --target topology \
	--tag $(TOPOLOGY_IMAGE) - < "$$cli_home/input/tests/environment/runner.Dockerfile"

prepare:
	@set -eu; $(docker_home); $(input_controller); \
	stage "$$cli_home/input" tests/environment/runner.Dockerfile $(LOCKFILE); \
	$(docker_cli) build --builder default $(build_user) \
		--tag $(RUNNER_IMAGE) - < "$$cli_home/input/tests/environment/runner.Dockerfile"; \
	$(build_topology); \
	$(docker_cli) run --rm --pull=never $(store_mount) \
		--mount "type=bind,source=$$cli_home/input/$(LOCKFILE),target=/workspace/$(LOCKFILE),readonly" \
		$(RUNNER_IMAGE) pnpm fetch --ignore-scripts --store-dir=/home/node/tmp

prepare-desktop: prepare
	@set -eu; $(docker_home); $(input_controller); \
	stage "$$cli_home/input" tests/environment/desktop.Dockerfile; \
	$(docker_cli) build --builder default --build-arg RUNNER_IMAGE=$(RUNNER_IMAGE) \
		--tag $(DESKTOP_IMAGE) - < "$$cli_home/input/tests/environment/desktop.Dockerfile"

prepare-integration:
	@set -eu; $(docker_home); $(input_controller); \
	test ! -L .run; mkdir -p .run; \
	engine_id=$$($(docker_cli) info --format '{{.ID}}'); \
	case "$$engine_id" in ''|*[!a-zA-Z0-9:_-]*) echo 'Invalid local Docker engine ID.' >&2; exit 1;; esac; \
	snapshot="$$cli_home/input"; \
	if test -e $(IMAGE_STATE) || test -L $(IMAGE_STATE); then stage "$$snapshot" $(IMAGE_STATE); fi; \
	stage "$$snapshot" $(LOCKFILE) $(IMAGE_PINS) package.json tests/environment/.dockerignore \
		tests/environment/integration.Dockerfile tests/environment/server.Dockerfile tests/environment/runner.Dockerfile \
		tests/environment/sshd_config tests/environment/postgres.Dockerfile \
		tests/environment/clickhouse.Dockerfile tests/environment/mysql.Dockerfile tests/environment/mariadb.Dockerfile; \
	env -u TAR_OPTIONS tar -C "$$snapshot" -cf "$$cli_home/context.tar" --transform='s|^tests/environment/\.dockerignore$$|.dockerignore|' \
		package.json $(LOCKFILE) tests/environment/.dockerignore tests/environment/integration.Dockerfile; \
	$(docker_cli) build --builder default $(build_user) -f tests/environment/integration.Dockerfile \
		--tag $(INTEGRATION_IMAGE) - < "$$cli_home/context.tar"; \
	env -u TAR_OPTIONS tar -C "$$snapshot" -cf "$$cli_home/server.tar" \
		tests/environment/server.Dockerfile tests/environment/sshd_config; \
	$(docker_cli) build --builder default $(build_user) -f tests/environment/server.Dockerfile \
		--tag $(SSH_IMAGE) - < "$$cli_home/server.tar"; \
	$(build_topology); \
	$(docker_cli) build --builder default $(build_user) \
		--tag $(POSTGRES_IMAGE) - < "$$snapshot/tests/environment/postgres.Dockerfile"; \
	$(docker_cli) build --builder default $(build_user) \
		--tag $(CLICKHOUSE_IMAGE) - < "$$snapshot/tests/environment/clickhouse.Dockerfile"; \
	$(docker_cli) build --builder default $(build_user) \
		--tag $(MYSQL_IMAGE) - < "$$snapshot/tests/environment/mysql.Dockerfile"; \
	$(docker_cli) build --builder default $(build_user) \
		--tag $(MARIADB_IMAGE) - < "$$snapshot/tests/environment/mariadb.Dockerfile"; \
	$(image_state); \
	ssh=$$($(docker_cli) $(offline_run) "$$server_id" sh -ec '\
		test "$$(id -u):$$(id -g)" = "$$1"; \
		test -x /usr/sbin/sshd && test -w "$$HOME" || exit 1; \
		keys=$$(find /etc/ssh -name "ssh_host_*" -print); test -z "$$keys"; \
		dpkg-query -W -f="\$${Version}" openssh-server' sh $(RUNNER_UID):$(RUNNER_GID)); \
	versions=$$($(docker_cli) $(offline_run) "$$runner_id" sh -ec '\
		test "$$(id -u):$$(id -g)" = "$$1"; \
		printf "%s  pnpm-lock.yaml\\n" "$$2" | sha256sum -c --status; \
		test ! -w /workspace && test -d /workspace/node_modules && test ! -w /workspace/node_modules || exit 1; \
		node -p "require.resolve(process.argv[1])" react >/dev/null; \
		test -w "$$HOME" && test -w "$$SD_OUT" || exit 1; \
		test "$$(dpkg-query -W -f="\$${Version}" openssh-client)" = "$$3"; \
		node --version; pnpm --version' sh $(RUNNER_UID):$(RUNNER_GID) "$${lock_sha%% *}" "$$ssh"); \
	postgres=$$($(docker_cli) $(offline_run) --entrypoint sh "$$postgres_id" -ec '\
		test "$$(id -u):$$(id -g)" = "$$1"; postgres --version' sh $(RUNNER_UID):$(RUNNER_GID)); \
	clickhouse=$$($(docker_cli) $(offline_run) --entrypoint sh "$$clickhouse_id" -ec '\
		test "$$(id -u):$$(id -g)" = "$$1"; clickhouse server --version' sh $(RUNNER_UID):$(RUNNER_GID)); \
	mysql=$$($(docker_cli) $(offline_run) --entrypoint sh "$$mysql_id" -ec '\
		test "$$(id -u):$$(id -g)" = "$$1"; mysqld --version' sh $(RUNNER_UID):$(RUNNER_GID)); \
	mariadb=$$($(docker_cli) $(offline_run) --entrypoint sh "$$mariadb_id" -ec '\
		test "$$(id -u):$$(id -g)" = "$$1"; mariadbd --version' sh $(RUNNER_UID):$(RUNNER_GID)); \
	mysql_version=$$(printf '%s\n' "$$mysql" | sed -n 's/.* Ver \([0-9.]*\) .*/\1/p'); \
	mariadb_version=$$(printf '%s\n' "$$mariadb" | sed -n 's/.* Ver \([0-9.]*\)-MariaDB.*/\1/p'); \
	set -f; set -- $$versions; test "$$#" -eq 2; node=$$1; \
	printf '{\n  "node": "%s",\n  "pnpm": "%s",\n  "openssh": "%s",\n  "runner": "%s",\n  "server": "%s",\n  "postgres": "%s",\n  "postgresVersion": "%s",\n  "clickhouse": "%s",\n  "clickhouseVersion": "%s",\n  "mysql": "%s",\n  "mysqlVersion": "%s",\n  "mariadb": "%s",\n  "mariadbVersion": "%s"\n}\n' \
		"$${node#v}" "$$2" "$$ssh" $(INTEGRATION_IMAGE) $(SSH_IMAGE) $(POSTGRES_IMAGE) "$${postgres##* }" $(CLICKHOUSE_IMAGE) "$$(printf '%s\n' "$$clickhouse" | cut -d ' ' -f 4)" $(MYSQL_IMAGE) "$$mysql_version" $(MARIADB_IMAGE) "$$mariadb_version" | cmp -s "$$snapshot/$(IMAGE_PINS)" - || \
		{ echo 'Integration image versions or tags differ from the pinned manifest.' >&2; exit 1; }; \
	expected="$$state"; snapshot="$$cli_home/current"; \
	stage "$$snapshot" $(LOCKFILE) $(IMAGE_PINS); \
	$(image_state); test "$$state" = "$$expected"; \
	test "$$($(docker_cli) info --format '{{.ID}}')" = "$$engine_id"; \
	test -d .run && test ! -L .run; \
	stamp=$$(mktemp .run/images.XXXXXX); \
	trap 'rm -rf -- "$$cli_home"; rm -f -- "$$stamp" "$${engine_stamp-}"' EXIT; \
	engine_stamp=$$(mktemp .run/engine.XXXXXX); \
	printf '%s\n' "$$state" > "$$stamp"; \
	printf '{"endpoint":"%s","id":"%s"}\n' $(ENGINE_ENDPOINT) "$$engine_id" > "$$engine_stamp"; \
	mv -T -- "$$stamp" $(IMAGE_STATE); mv -T -- "$$engine_stamp" $(ENGINE_STATE)

check-images:
	@set -eu; $(docker_home); $(input_controller); \
	snapshot="$$cli_home/input"; stage "$$snapshot" $(LOCKFILE) $(IMAGE_PINS) $(IMAGE_STATE); \
	$(image_state); \
	if ! printf '%s\n' "$$state" | cmp -s - "$$snapshot/$(IMAGE_STATE)"; then \
		echo 'Integration image IDs, lockfile or pin manifest changed. Run make prepare-integration.' >&2; exit 1; \
	fi

check-desktop: export CHECK_COMMAND = pnpm build && pnpm test:e2e --project=desktop
check-desktop:
	$(MAKE) check RUNNER_IMAGE=$(DESKTOP_IMAGE) CHECK_DESKTOP=1

# Xvfb signals readiness to xvfb-run, which must run below PID 1.
check:
	@set -eu; $(docker_home); $(input_controller); \
	$(if $(CHECK_ARTIFACT),stage "$$cli_home/workspace" package.json pnpm-lock.yaml playwright.config.ts tests/e2e/artifact.spec.ts tests/e2e/desktop-fixture.ts; mkdir "$$cli_home/workspace/node_modules",stage "$$cli_home/workspace"); \
	$(if $(CHECK_ARTIFACT),,$(if $(filter 1,$(CHECK_DESKTOP)),stage "$$cli_home/workspace" mockups/index.html mockups/chat.html mockups/audit.js;)) \
	$(if $(filter 1,$(CHECK_DOCS)),git ls-files -z --cached --others --exclude-standard -- README.md AGENTS.md ':(glob)docs/**/*.md' ':(glob).agents/**/*.md' | xargs -0 -r env -u NODE_OPTIONS -u NODE_PATH node scripts/prepare-inputs.mjs "$$cli_home/workspace"; stage "$$cli_home/workspace" Makefile mockups/index.html mockups/chat.html mockups/audit.js tests/environment/sshd_config;) \
	$(if $(CHECK_ARTIFACT),stage "$$cli_home/workspace" scripts/test-e2e.mjs scripts/verify.mjs scripts/build-outputs.mjs;) \
	$(docker_cli) $(offline_run) --user $(RUNNER_UID):$(RUNNER_GID) $(if $(filter 1,$(CHECK_DESKTOP)),--init) $(store_mount) --env CHECK_COMMAND \
		$(if $(CHECK_VERIFY_ID),--label "server-debugger.verify=$(CHECK_VERIFY_ID)") \
		--mount "type=bind,source=$$cli_home/workspace,target=/workspace,readonly,bind-recursive=disabled" \
		--tmpfs /workspace/node_modules:$(tmpfs_options) \
		$(if $(CHECK_OUTPUT),--mount "type=bind$(comma)source=$(CHECK_OUTPUT)$(comma)target=/home/node/out$(comma)bind-recursive=disabled",--tmpfs /home/node/out:$(tmpfs_options)) \
		$(if $(CHECK_ARTIFACT),--mount "type=bind$(comma)source=$(CHECK_ARTIFACT)$(comma)target=/opt/server-debugger$(comma)readonly$(comma)bind-recursive=disabled") \
		$(RUNNER_IMAGE) sh -ec 'pnpm install --offline --frozen-lockfile --ignore-scripts --store-dir=/home/node/tmp && exec $(if $(filter 1,$(CHECK_DESKTOP)),xvfb-run -a env SD_E2E_CONTAINER=1 )sh -ec "$$CHECK_COMMAND"'

check-topology:
	$(MAKE) check RUNNER_IMAGE=$(TOPOLOGY_IMAGE) CHECK_COMMAND='node --test tests/contracts/topology.test.mjs'
