.DEFAULT_GOAL := check
.PHONY: prepare prepare-desktop prepare-integration prepare-codex prepare-plugin-qemu export-codex build test-full check check-topology check-images

override IMAGE_PINS := docker/images.json
override IMAGE_STATE := .run/images.json
override ENGINE_STATE := .run/engine.json
override ENGINE_ENDPOINT := unix:///var/run/docker.sock
override LOCKFILE := pnpm-lock.yaml
export CHECK_COMMAND ?= pnpm build && node --test tests/contracts/build.test.mjs tests/contracts/outputs.test.mjs && pnpm check

# Keep Docker and Buildx from reading the user's contexts or builder settings.
override docker_home = local_dir=$$(env -u NODE_OPTIONS -u NODE_PATH node scripts/local-settings.mjs directory); \
	cli_home=$$(mktemp -d "$$local_dir/docker.XXXXXX"); trap 'rm -rf -- "$$cli_home"' EXIT
override docker_cli = \
	env -i PATH=/usr/bin:/bin HOME="$$cli_home" CHECK_COMMAND="$$CHECK_COMMAND" \
	DOCKER_BUILDKIT=1 docker --host=$(ENGINE_ENDPOINT)
# The image already gives node ownership of this mount point.
store_mount := --mount type=volume,source=$$pnpm_cache,target=/home/node/tmp --env TMPDIR=/tmp
tmpfs_options := rw,exec,mode=0700,uid=$$runner_uid,gid=$$runner_gid
build_user := --build-arg RUNNER_UID=$$runner_uid --build-arg RUNNER_GID=$$runner_gid
offline_run := run --rm --pull=never --network=none
comma := ,

define input_controller
	for dir in scripts tests tests/environment docker; do \
		test -d "$$dir" && test ! -L "$$dir" || exit 1; \
	done; \
	for file in package.json scripts/local-settings.mjs scripts/prepare-inputs.mjs tests/environment/inputs.mjs; do \
		test -f "$$file" && test ! -L "$$file" && test "$$(stat -c %h -- "$$file")" -eq 1 || exit 1; \
	done; \
	stage() { env -u NODE_OPTIONS -u NODE_PATH node scripts/prepare-inputs.mjs "$$@"; }
endef

# The controller emits only validated numeric IDs, release and image tags.
define settings
	stage_settings=$$(env -u NODE_OPTIONS -u NODE_PATH node scripts/local-settings.mjs $(1) $(2)); \
	set -- $$stage_settings; runner_uid=$$1; runner_gid=$$2; suffix="$$1-$$2"; \
	runner_image="server-debugger-runner:$$suffix"; topology_image="server-debugger-topology:$$suffix"; \
	desktop_image="server-debugger-desktop:$$suffix"; integration_image="server-debugger-integration:$$suffix"; \
	ssh_image="server-debugger-ssh:$$suffix"; pnpm_cache="server-debugger-pnpm-10.24.0-$$suffix"; \
	plugin_image="server-debugger-t26-qemu:$$suffix"; \
	codex_version=$${3-}; probe_image=$${4-}; qemu_image=$${5-}
endef

define image_state
	lock_sha=$$(sha256sum < "$$snapshot/$(LOCKFILE)"); \
	pins_sha=$$(sha256sum < "$$snapshot/$(IMAGE_PINS)"); \
	runner_id=$$($(docker_cli) image inspect --format '{{.Id}}' "$$integration_image") && \
	server_id=$$($(docker_cli) image inspect --format '{{.Id}}' "$$ssh_image") && \
	resolver_id=$$($(docker_cli) image inspect --format '{{.Id}}' "$$topology_image") && \
	state=$$(printf '{\n  "user": "%s",\n  "lockSha256": "%s",\n  "pinsSha256": "%s",\n  "resolverId": "%s",\n  "images": {\n    "%s": "%s",\n    "%s": "%s"\n  }\n}\n' \
		"$$runner_uid:$$runner_gid" "$${lock_sha%% *}" "$${pins_sha%% *}" "$$resolver_id" "$$integration_image" "$$runner_id" "$$ssh_image" "$$server_id")
endef

define check_image
	if ! candidate=$$($(docker_cli) image inspect --format '{{.Id}} {{index .Config.Labels "server-debugger.runner-user"}}{{if index .Config.Labels "server-debugger.codex-version"}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "server-debugger.codex-version"}}{{end}}' "$$selected"); then \
		echo "Image $$selected is unavailable for $$runner_uid:$$runner_gid. Run make $$prepare." >&2; exit 1; \
	fi; \
	image_id=$${candidate%% *}; owner=$${candidate#* }; \
	expected_owner="$$runner_uid:$$runner_gid"; \
	if test -n "$$codex_version"; then expected_owner="$$expected_owner linux/amd64 $$codex_version"; else owner=$${owner%% *}; fi; \
	if test "$$owner" != "$$expected_owner"; then \
		echo "Image $$selected does not match the selected build. Run make $$prepare." >&2; exit 1; \
	fi
endef

override build_topology = $(docker_cli) build --builder default $(build_user) --target topology \
	--tag $$topology_image - < "$$cli_home/input/docker/runner/Dockerfile"

prepare:
	@set -eu; $(input_controller); $(call settings,prepare); $(docker_home); \
	stage "$$cli_home/input" docker/runner/Dockerfile $(LOCKFILE); \
	chmod 644 "$$cli_home/input/$(LOCKFILE)"; \
	$(docker_cli) build --builder default $(build_user) \
		--tag $$runner_image - < "$$cli_home/input/docker/runner/Dockerfile"; \
	$(build_topology); \
	$(docker_cli) run --rm --pull=never $(store_mount) \
		--mount "type=bind,source=$$cli_home/input/$(LOCKFILE),target=/workspace/$(LOCKFILE),readonly" \
		$$runner_image pnpm fetch --ignore-scripts --store-dir=/home/node/tmp

prepare-desktop: prepare
	@set -eu; $(input_controller); $(call settings,prepare); $(docker_home); \
	stage "$$cli_home/input" docker/desktop/Dockerfile; \
	$(docker_cli) build --builder default --build-arg RUNNER_IMAGE=$$runner_image \
		--tag $$desktop_image - < "$$cli_home/input/docker/desktop/Dockerfile"

prepare-codex:
	@set -eu; $(input_controller); $(call settings,prepare,codex); $(docker_home); \
	$(MAKE) prepare; \
	stage "$$cli_home/input" docker/codex/Dockerfile; \
	for target in probe qemu; do \
		case "$$target" in probe) image="$$probe_image" ;; qemu) image="$$qemu_image" ;; esac; \
		$(docker_cli) build --builder default --platform linux/amd64 --build-arg RUNNER_IMAGE="$$runner_image" \
			--build-arg CODEX_VERSION="$$codex_version" --target "$$target" --tag "$$image" \
			- < "$$cli_home/input/docker/codex/Dockerfile"; \
	done

prepare-plugin-qemu: prepare
	@set -eu; $(input_controller); $(call settings,prepare); $(docker_home); \
	stage "$$cli_home/input" docker/plugin-qemu/Dockerfile; \
	$(docker_cli) build --builder default --platform linux/amd64 --build-arg RUNNER_IMAGE="$$runner_image" \
		--tag "$$plugin_image" - < "$$cli_home/input/docker/plugin-qemu/Dockerfile"

export-codex:
	@set -eu; $(input_controller); $(call settings,run,codex); $(docker_home); \
	selected="$$probe_image"; prepare=prepare-codex; $(check_image); \
	$(docker_cli) $(offline_run) --user "$$runner_uid:$$runner_gid" "$$image_id" sh -ec '\
		test "$$(/usr/lib/server-debugger/codex --version)" = "codex-cli $$1"; \
		exec cat /usr/lib/server-debugger/codex' sh "$$codex_version" > "$$cli_home/codex"; \
	chmod 755 "$$cli_home/codex"; \
	target="$$local_dir/codex-$$codex_version-linux-amd64-$$suffix"; \
	mv -T -- "$$cli_home/codex" "$$target"; printf '%s\n' "$$target"

.PHONY: sandbox-up sandbox-status sandbox-down
sandbox-up sandbox-status sandbox-down:
	@bash scripts/sandbox.sh $(@:sandbox-%=%)

prepare-integration: prepare-desktop
	@set -eu; $(input_controller); $(call settings,prepare,codex); $(docker_home); \
	test ! -L .run; mkdir -p .run; \
	engine_id=$$($(docker_cli) info --format '{{.ID}}'); \
	case "$$engine_id" in ''|*[!a-zA-Z0-9:_-]*) echo 'Invalid local Docker engine ID.' >&2; exit 1;; esac; \
	snapshot="$$cli_home/input"; \
	if test -e $(IMAGE_STATE) || test -L $(IMAGE_STATE); then stage "$$snapshot" $(IMAGE_STATE); fi; \
	stage "$$snapshot" $(LOCKFILE) $(IMAGE_PINS) package.json docker/integration/.dockerignore \
		docker/integration/Dockerfile docker/ssh/Dockerfile docker/runner/Dockerfile docker/codex/Dockerfile \
		docker/ssh/sshd_config; \
	$(docker_cli) build --builder default --platform linux/amd64 --build-arg RUNNER_IMAGE="$$runner_image" \
		--build-arg CODEX_VERSION="$$codex_version" --target probe --tag "$$probe_image" \
		- < "$$snapshot/docker/codex/Dockerfile"; \
	env -u TAR_OPTIONS tar -C "$$snapshot" -cf "$$cli_home/context.tar" --transform='s|^docker/integration/\.dockerignore$$|.dockerignore|' \
		package.json $(LOCKFILE) docker/integration/.dockerignore docker/integration/Dockerfile; \
	$(docker_cli) build --builder default $(build_user) --build-arg DESKTOP_IMAGE="$$desktop_image" \
		--build-arg CODEX_IMAGE="$$probe_image" -f docker/integration/Dockerfile \
		--tag $$integration_image - < "$$cli_home/context.tar"; \
	env -u TAR_OPTIONS tar -C "$$snapshot" -cf "$$cli_home/server.tar" \
		docker/ssh/Dockerfile docker/ssh/sshd_config; \
	$(docker_cli) build --builder default $(build_user) -f docker/ssh/Dockerfile \
		--tag $$ssh_image - < "$$cli_home/server.tar"; \
	$(build_topology); \
	$(image_state); \
	ssh=$$($(docker_cli) $(offline_run) "$$server_id" sh -ec '\
		test "$$(id -u):$$(id -g)" = "$$1"; \
		test -x /usr/sbin/sshd && test -w "$$HOME" || exit 1; \
		keys=$$(find /etc/ssh -name "ssh_host_*" -print); test -z "$$keys"; \
		dpkg-query -W -f="\$${Version}" openssh-server' sh $$runner_uid:$$runner_gid); \
	versions=$$($(docker_cli) $(offline_run) "$$runner_id" sh -ec '\
		test "$$(id -u):$$(id -g)" = "$$1"; \
		printf "%s  pnpm-lock.yaml\\n" "$$2" | sha256sum -c --status; \
		test ! -w /workspace && test -d /workspace/node_modules && test ! -w /workspace/node_modules || exit 1; \
		node -p "require.resolve(process.argv[1])" react >/dev/null; \
		test -w "$$HOME" && test -w "$$SD_OUT" || exit 1; \
		test "$$(dpkg-query -W -f="\$${Version}" openssh-client)" = "$$3"; \
		node --version; pnpm --version' sh $$runner_uid:$$runner_gid "$${lock_sha%% *}" "$$ssh"); \
	set -f; set -- $$versions; test "$$#" -eq 2; node=$$1; \
	printf '{\n  "node": "%s",\n  "pnpm": "%s",\n  "openssh": "%s",\n  "runner": "%s",\n  "server": "%s"\n}\n' \
		"$${node#v}" "$$2" "$$ssh" server-debugger-integration server-debugger-ssh | cmp -s "$$snapshot/$(IMAGE_PINS)" - || \
		{ echo 'Integration image versions or tags differ from the pinned manifest.' >&2; exit 1; }; \
	expected="$$state"; snapshot="$$cli_home/current"; \
	stage "$$snapshot" $(LOCKFILE) $(IMAGE_PINS); \
	$(image_state); test "$$state" = "$$expected"; \
	test "$$(env -u NODE_OPTIONS -u NODE_PATH node scripts/local-settings.mjs prepare)" = "$$runner_uid $$runner_gid"; \
	test "$$($(docker_cli) info --format '{{.ID}}')" = "$$engine_id"; \
	test -d .run && test ! -L .run; \
	stamp=$$(mktemp .run/images.XXXXXX); \
	trap 'rm -rf -- "$$cli_home"; rm -f -- "$$stamp" "$${engine_stamp-}"' EXIT; \
	engine_stamp=$$(mktemp .run/engine.XXXXXX); \
	printf '%s\n' "$$state" > "$$stamp"; \
	printf '{"endpoint":"%s","id":"%s"}\n' $(ENGINE_ENDPOINT) "$$engine_id" > "$$engine_stamp"; \
	mv -T -- "$$stamp" $(IMAGE_STATE); mv -T -- "$$engine_stamp" $(ENGINE_STATE)

check-images:
	@set -eu; $(input_controller); $(call settings,run); $(docker_home); \
	snapshot="$$cli_home/input"; \
	if ! stage "$$snapshot" $(LOCKFILE) $(IMAGE_PINS) $(IMAGE_STATE) || ! { $(image_state); }; then \
		echo 'Integration images are unavailable for this UID:GID. Run make prepare-integration.' >&2; exit 1; \
	fi; \
	if ! printf '%s\n' "$$state" | cmp -s - "$$snapshot/$(IMAGE_STATE)"; then \
		echo 'Integration image IDs, lockfile or pin manifest changed. Run make prepare-integration.' >&2; exit 1; \
	fi

# Xvfb signals readiness to xvfb-run, which must run below PID 1.
check:
	@set -eu; $(input_controller); $(call settings,run,$(if $(filter probe qemu,$(CHECK_IMAGE)),codex)); $(docker_home); \
	prepare=prepare; selected="$$runner_image"; \
	case '$(CHECK_IMAGE)' in \
		'') ;; desktop) selected="$$desktop_image"; prepare=prepare-desktop ;; topology) selected="$$topology_image" ;; \
		probe) selected="$$probe_image"; prepare=prepare-codex ;; qemu) selected="$$qemu_image"; prepare=prepare-codex ;; \
		plugin-qemu) selected="$$plugin_image"; prepare=prepare-plugin-qemu ;; \
		*) echo 'Unknown CHECK_IMAGE.' >&2; exit 1 ;; \
	esac; \
	selected="$(or $(RUNNER_IMAGE),$$selected)"; \
	$(check_image); \
	$(if $(CHECK_ARTIFACT),stage "$$cli_home/workspace" package.json pnpm-lock.yaml playwright.config.ts tests/e2e/artifact.spec.ts tests/e2e/desktop-fixture.ts; mkdir "$$cli_home/workspace/node_modules",stage "$$cli_home/workspace"); \
	$(if $(CHECK_ARTIFACT),,stage "$$cli_home/workspace" mockups/demo.ts;) \
	$(if $(filter 1,$(CHECK_DESKTOP) $(CHECK_DOCS)),stage "$$cli_home/workspace" mockups/index.html mockups/chat.html;) \
	$(if $(filter 1,$(CHECK_DOCS)),git ls-files -z --cached --others --exclude-standard -- README.md AGENTS.md problems.md ':(glob)docs/**/*.md' ':(glob).agents/**/*.md' .env.example | xargs -0 -r env -u NODE_OPTIONS -u NODE_PATH node scripts/prepare-inputs.mjs "$$cli_home/workspace"; stage "$$cli_home/workspace" Makefile; stage "$$cli_home/workspace" --docker;) \
	$(if $(CHECK_ARTIFACT),stage "$$cli_home/workspace" scripts/test-e2e.mjs scripts/verify.mjs scripts/local-settings.mjs scripts/check-selection.mjs scripts/build-outputs.mjs;) \
	$(if $(filter plugin-qemu,$(CHECK_IMAGE)),$(if $(filter 1,$(CHECK_DOCS)),,stage "$$cli_home/workspace" docker/plugin-qemu/plugin-qemu.sh docker/codex/codex-qemu-init.sh;)) \
	$(docker_cli) $(offline_run) --user $$runner_uid:$$runner_gid $(if $(filter 1,$(CHECK_DESKTOP)),--init) $(store_mount) --env CHECK_COMMAND \
		$(if $(CHECK_VERIFY_ID),--label "server-debugger.verify=$(CHECK_VERIFY_ID)") \
		--mount "type=bind,source=$$cli_home/workspace,target=/workspace,readonly,bind-recursive=disabled" \
		--tmpfs /workspace/node_modules:$(tmpfs_options) \
		$(if $(CHECK_OUTPUT),--mount "type=bind$(comma)source=$(CHECK_OUTPUT)$(comma)target=/home/node/out$(comma)bind-recursive=disabled",--tmpfs /home/node/out:$(tmpfs_options)) \
		$(if $(CHECK_ARTIFACT),--mount "type=bind$(comma)source=$(CHECK_ARTIFACT)$(comma)target=/opt/server-debugger$(comma)readonly$(comma)bind-recursive=disabled") \
		"$$image_id" sh -ec 'pnpm install --offline --frozen-lockfile --ignore-scripts --store-dir=/home/node/tmp && exec $(if $(filter 1,$(CHECK_DESKTOP)),xvfb-run -a env SD_E2E_CONTAINER=1 )sh -ec "$$CHECK_COMMAND"'

check-topology:
	$(MAKE) check CHECK_IMAGE=topology CHECK_COMMAND='node --test tests/contracts/topology.test.mjs'

build:
	@set -eu; $(input_controller); \
	local_dir=$$(env -u NODE_OPTIONS -u NODE_PATH node scripts/local-settings.mjs directory); \
	builds="$$local_dir/builds"; profile="$$local_dir/profile"; \
	for dir in "$$builds" "$$profile"; do \
		test ! -L "$$dir" && mkdir -m 700 -p -- "$$dir" && \
			test "$$(stat -c '%u:%a' -- "$$dir")" = "$$(id -u):700" || \
			{ echo "Expected a private directory owned by the current user: $$dir" >&2; exit 1; }; \
	done; \
	exec 9<"$$builds"; flock -x 9; \
	output=$$(mktemp -d "$$builds/server-debugger-build.XXXXXX"); \
	trap 'rm -rf -- "$$output"' EXIT; \
	$(MAKE) check CHECK_IMAGE=desktop CHECK_OUTPUT="$$output" CHECK_COMMAND='pnpm build && pnpm exec vite build --configLoader native --mode mockup && pnpm package:dir'; \
	test -x "$$output/package/server-debugger"; test -x "$$output/package/start"; \
	test -s "$$output/mockup/chat.js"; \
	rm -rf -- "$$output/dist"; \
	printf '%s\n' '#!/bin/sh' 'set -eu' \
		'here=$$(CDPATH= cd -- "$$(dirname -- "$$0")" && pwd -P)' \
		"package=\"\$$here/builds/$${output##*/}/package\"" \
		'settings=$$(env -u NODE_OPTIONS -u NODE_PATH "$$package/resources/node" "$$here/../scripts/local-settings.mjs" desktop "$$here/..")' \
		'{ IFS= read -r version; IFS= read -r codex; IFS= read -r project; } <<SETTINGS' \
		'$$settings' 'SETTINGS' \
		'export CODEX_VERSION="$${CODEX_VERSION-$${version#*=}}"' \
		'export SD_CODEX_LOCAL="$${SD_CODEX_LOCAL-$${codex#*=}}"' \
		'export SD_PLUGIN_PROJECT="$${SD_PLUGIN_PROJECT-$${project#*=}}"' \
		'export SD_PROFILE="$$here/profile"' 'exec "$$package/start" "$$@"' > "$$output/start"; \
	chmod 755 "$$output/start"; \
	test ! -L "$$local_dir/mockup"; mkdir -p -- "$$local_dir/mockup"; \
	mv -Tf -- "$$output/mockup/chat.js" "$$local_dir/mockup/chat.js"; \
	rmdir -- "$$output/mockup"; \
	trap - EXIT; \
	if ! mv -Tf -- "$$output/start" "$$local_dir/start"; then rm -rf -- "$$output"; exit 1; fi; \
	for previous in "$$builds"/server-debugger-build.*; do \
		if test "$$previous" != "$$output"; then rm -rf -- "$$previous"; fi; \
	done; \
	printf '%s\n' "$$output/package"

test-full:
	pnpm verify full
