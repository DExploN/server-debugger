import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { runExecCases, runPluginStopCases } from "./break-ssh.mjs";
import { cleanupRun } from "./cleanup.mjs";
import { readWorkspaceInput, workspaceMounts } from "./inputs.mjs";
import {
  checkEvidence,
  checkPathsEvidence,
  checkPathsFixtures,
  installFixtures,
  pathsProtectedMarker,
} from "./observe.mjs";
import { openReader } from "./reader.mjs";
import { runPipelineCases } from "./pipeline.mjs";
import { runSessionCases } from "./session-cases.mjs";
import { scenarios } from "./scenarios.mjs";
import { seed } from "./seed.mjs";
import { prepareSsh } from "./ssh.mjs";
import { runSftpCases, sftpMarker } from "./sftp.mjs";
import { prepareTrustServer, runTrustCases } from "./trust.mjs";

export const images = ["server-debugger-integration:local", "server-debugger-ssh:local"];
const runner = "test-runner";
const markerPath = "/output/environment.ok";
const timeout = 30_000;
const label = "com.docker.compose.";
const fixtureProcesses = String.raw`
use strict;
use warnings;
my ($uid, $mode, $base) = @ARGV;
sub active {
  my %processes;
  for my $path (glob '/proc/[0-9]*/stat') {
    my ($pid) = $path =~ m{/proc/(\d+)/stat};
    next if $pid == 1 || $pid == $$;
    open(my $status, '<', "/proc/$pid/status") or next;
    my ($owner) = map { /^Uid:\s+(\d+)/ ? $1 : () } <$status>;
    next unless defined($owner) && $owner == $uid;
    open(my $stat, '<', $path) or next;
    my $line = <$stat> // '';
    my ($fields) = $line =~ /^\d+ \(.*\) (.*)$/s;
    next unless defined($fields);
    my ($state, $parent, $start) = (split /\s+/, $fields)[0, 1, 19];
    next if $state eq 'Z' || $state eq 'X';
    $processes{$pid} = [$parent, "$pid:$start"];
  }
  return %processes;
}
if ($mode eq 'baseline') {
  my %processes = active();
  my @children = grep { $_->[0] == 1 } values %processes;
  die unless @children == 1;
  print $children[0][1];
  exit;
}
for (1 .. 40) {
  my %processes = active();
  die "Fixture init child changed" if length($base) &&
    !grep { $_->[1] eq $base } values %processes;
  my @others = grep { $processes{$_}[1] ne $base } keys %processes;
  exit unless @others;
  kill 'KILL', @others;
  select undef, undef, undef, 0.05;
}
die "Fixture processes did not stop";
`;

function expect(condition, code) {
  if (!condition) throw Object.assign(new Error(code), { code });
}

export function createRuntime(root, engine, controller, signal) {
  const { docker } = controller;
  const uid = process.getuid();
  const gid = process.getgid();
  const user = `${uid}:${gid}`;
  const topologyImage = `server-debugger-topology:${uid}-${gid}`;
  const compose = ({ runId, composeFile }, args, options) =>
    docker(
      [
        "compose",
        "--env-file",
        "/dev/null",
        "-p",
        runId,
        "-f",
        composeFile,
        "--profile",
        "*",
        ...args,
      ],
      { timeout, ...options },
    );
  const exec = (scope, service, args, options) =>
    compose(scope, ["exec", "-T", service, ...args], options);
  const runExec = (scope, service, argv, { input } = {}) => {
    expect(Object.hasOwn(scope.config.services, service), "SERVICES");
    return exec(scope, service, argv, { input, signal });
  };
  const inspect = async (kind, ids) =>
    JSON.parse(await docker([kind, "inspect", ...ids], { timeout, signal }));

  const privileged = (scope, service, args, options) =>
    compose(scope, ["exec", "-T", "-u", "0", service, ...args], { signal, ...options });

  async function observe(scope, service, op, path, mode = service) {
    expect(Object.hasOwn(scope.config.services, service), "SERVICES");
    scope.readers ??= new Map();
    const key = `${service}:${mode}`;
    if (!scope.readers.has(key)) {
      scope.readers.set(
        key,
        openReader(controller.open, scope.containers.get(service), mode, signal),
      );
    }
    return (await scope.readers.get(key)).read(op, path);
  }

  async function closeReaders(scope) {
    await Promise.allSettled(
      [...(scope.readers?.values() ?? [])].map(async (reader) => (await reader).close()),
    );
    scope.readers?.clear();
  }

  async function test(scope, testCase, files, environment = [], nodeOptions = [], protectedMarker) {
    const started = performance.now();
    const report = (phase, code = "TEST") =>
      Object.assign(new Error(code), {
        code,
        testCase,
        testPhase: phase,
        elapsedMs: Math.round(performance.now() - started),
      });
    const markers = Array.isArray(protectedMarker)
      ? protectedMarker
      : [protectedMarker].filter(Boolean);
    const hasMarker = (output) => markers.some((marker) => output.includes(marker));
    let tap;
    try {
      tap = await compose(
        scope,
        [
          "exec",
          "-T",
          ...environment.flatMap((value) => ["-e", value]),
          runner,
          "node",
          ...nodeOptions,
          "--test",
          "--test-reporter=tap",
          ...files,
        ],
        { timeout: 60_000, signal },
      );
    } catch (error) {
      const stdout = typeof error?.stdout === "string" ? error.stdout : "";
      const stderr = typeof error?.stderr === "string" ? error.stderr : "";
      const phase = /^TAP version /m.test(stdout) ? "tap" : "exec";
      throw report(phase, hasMarker(stdout) || hasMarker(stderr) ? "DISCLOSURE" : "TEST");
    }
    if (hasMarker(tap)) throw report("tap", "DISCLOSURE");
    const tests = /^# tests ([1-9][0-9]*)$/m.exec(tap)?.[1];
    const passed = /^# pass ([1-9][0-9]*)$/m.exec(tap)?.[1];
    if (
      !tests ||
      tests !== passed ||
      !/^# fail 0$/m.test(tap) ||
      !/^# skipped 0$/m.test(tap) ||
      !/^# todo 0$/m.test(tap)
    )
      throw report("tap");
    if (scope.testCases) {
      const variant =
        environment
          .find((value) =>
            /^(?:SD_(?:SSH_(?:TRUST|EXEC)|SFTP|PIPELINE)_CASE|SD_PLUGIN_STOP_PHASE)=/.test(value),
          )
          ?.split("=")[1] ?? "default";
      const names = [...tap.matchAll(/^ok \d+ - (.+)$/gm)].map((match) => match[1]);
      if (files.length !== 1 || names.length !== Number(tests)) throw report("tap");
      scope.testCases.push(...names.map((name) => [files[0], name, variant]));
    }
  }

  async function verifyTopology(scope) {
    const { config, runId } = scope;
    const services = Object.keys(config.services);
    const ids = (await compose(scope, ["ps", "--all", "--quiet"], { signal })).trim().split(/\s+/);
    expect(
      ids.length === services.length && ids.every((id) => /^[a-f0-9]{64}$/.test(id)),
      "SERVICES",
    );
    const containers = await inspect("container", ids);
    const networks = await inspect(
      "network",
      Object.values(config.networks).map(({ name }) => name),
    );
    const volumes = await inspect(
      "volume",
      Object.values(config.volumes).map(({ name }) => name),
    );
    expect(isDeepStrictEqual(containers.map(({ Id }) => Id).sort(), ids.sort()), "SERVICES");
    expect(networks.length === Object.keys(config.networks).length, "NETWORK");
    expect(volumes.length === Object.keys(config.volumes).length, "VOLUME");

    for (const [key, { name }] of Object.entries(config.networks)) {
      const network = networks.find(({ Name }) => Name === name);
      expect(
        network?.Internal &&
          network.Driver === "bridge" &&
          network.Labels?.[label + "project"] === runId &&
          network.Labels?.[label + "network"] === key,
        "NETWORK",
      );
      const members = containers
        .filter((container) =>
          Object.hasOwn(
            config.services[container.Config.Labels[label + "service"]]?.networks ?? {},
            key,
          ),
        )
        .map(({ Id }) => Id)
        .sort();
      expect(isDeepStrictEqual(Object.keys(network.Containers ?? {}).sort(), members), "NETWORK");
    }
    for (const [key, { name }] of Object.entries(config.volumes)) {
      const volume = volumes.find(({ Name }) => Name === name);
      expect(
        volume?.Driver === "local" &&
          !Object.keys(volume.Options ?? {}).length &&
          volume.Labels?.[label + "project"] === runId &&
          volume.Labels?.[label + "volume"] === key,
        "VOLUME",
      );
    }

    const observed = new Map();
    for (const container of containers) {
      const { Config, HostConfig, Mounts, NetworkSettings, State } = container;
      const service = Config.Labels?.[label + "service"];
      expect(
        Config.Labels?.[label + "project"] === runId &&
          Config.Labels?.[label + "oneoff"] === "False" &&
          Object.hasOwn(config.services, service) &&
          !observed.has(service),
        "SERVICES",
      );
      observed.set(service, container.Id);
      const expected = config.services[service];
      expect(container.Image === scope.images[expected.image], "IMAGE");
      expect(State.Running && !State.Paused && !State.Restarting, "READY");
      expect(
        !HostConfig.Privileged &&
          !HostConfig.PublishAllPorts &&
          !Object.keys(HostConfig.PortBindings ?? {}).length,
        "PRIVILEGED",
      );
      const attached = Object.entries(NetworkSettings.Networks);
      expect(
        attached.length === Object.keys(expected.networks).length &&
          Object.keys(expected.networks).every((key) =>
            attached.some(
              ([name, { NetworkID }]) =>
                name === config.networks[key].name &&
                networks.some(({ Id, Name }) => Id === NetworkID && Name === name),
            ),
          ),
        "NETWORK",
      );

      const mounts = Mounts.filter(({ Type }) => Type !== "tmpfs");
      expect(
        mounts.length === (expected.volumes?.length ?? 0) &&
          (expected.volumes ?? []).every((mount) =>
            mounts.some(
              (actual) =>
                actual.Destination === mount.target &&
                actual.Type === mount.type &&
                (mount.type === "bind"
                  ? actual.Source === mount.source && !actual.RW
                  : actual.Name === config.volumes[mount.source].name && actual.RW),
            ),
          ),
        "MOUNT",
      );
      expect(
        isDeepStrictEqual(Object.keys(HostConfig.Tmpfs ?? {}).sort(), expected.tmpfs ?? []),
        "MOUNT",
      );
    }
    if (scope.containers) expect(isDeepStrictEqual(observed, scope.containers), "SERVICES");
    scope.containers = observed;
  }

  return {
    ...controller,
    exec: runExec,
    observe,
    async prepare(scope, selection) {
      expect(uid > 0 && gid > 0, "PRIVILEGED");
      const prepared = JSON.parse(readWorkspaceInput(".run/images.json"));
      const [resolver] = await inspect("image", [topologyImage]).catch(() => []);
      expect(
        /^sha256:[a-f0-9]{64}$/.test(resolver?.Id ?? "") && resolver.Id === prepared.resolverId,
        "IMAGE",
      );
      scope.images = prepared.images;
      const workspace = join(scope.directory, "workspace");
      workspaceMounts(root, (path, content) => {
        const destination = join(workspace, path);
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, content, { flag: "wx" });
      });
      const lock = readFileSync(join(workspace, "pnpm-lock.yaml"));
      expect(
        createHash("sha256").update(lock).digest("hex") === prepared.lockSha256,
        "LOCK_MISMATCH",
      );
      signal?.throwIfAborted();
      const stdout = await docker(
        [
          "run",
          "--rm",
          "--pull=never",
          "--network=none",
          "--user",
          user,
          "--mount",
          `type=bind,source=${workspace},target=${workspace},readonly,bind-recursive=disabled`,
          "--workdir",
          workspace,
          resolver.Id,
          "node",
          "--input-type=module",
          "-e",
          `import { resolveCompose, validateTopology } from "./tests/environment/topology.mjs";
         const [runId, ...selection] = process.argv.slice(1);
         const config = resolveCompose(selection, runId);
         validateTopology(config, selection);
         console.log(JSON.stringify(config));`,
          scope.runId,
          ...selection,
        ],
        { timeout: 40_000 },
      );
      return JSON.parse(stdout);
    },
    async create(scope) {
      expect((await controller.connect(engine.endpoint)) === engine.id, "ENGINE");
      signal?.throwIfAborted();
      // Let Compose finish the bounded mutation before issuing down on cancellation.
      await compose(scope, [
        "up",
        "--detach",
        "--no-build",
        "--pull",
        "never",
        ...Object.keys(scope.config.services),
      ]);
    },
    async waitReady(scope) {
      await verifyTopology(scope);
      scope.baseline = new Map();
      const deadline = Date.now() + timeout;
      for (const service of Object.keys(scope.config.services)) {
        for (;;) {
          signal?.throwIfAborted();
          const remaining = deadline - Date.now();
          expect(remaining > 0, "READY");
          try {
            const ids = await exec(scope, service, ["sh", "-ec", "id -u; id -g"], {
              timeout: Math.min(remaining, 2_000),
              signal,
            });
            expect(ids.trim() === `${uid}\n${gid}`, "PRIVILEGED");
            if (scope.config.services[service].init) {
              const process = await exec(
                scope,
                service,
                ["/usr/bin/perl", "-e", fixtureProcesses, String(uid), "baseline"],
                { timeout: Math.min(remaining, 2_000), signal },
              );
              expect(/^\d+:\d+$/.test(process), "READY");
              scope.baseline.set(service, process);
            }
            break;
          } catch (error) {
            if (error?.code === "PRIVILEGED") throw error;
            await delay(100, undefined, { signal });
          }
        }
      }
    },
    async restore(scope) {
      await closeReaders(scope);
      // PID 1 (and the init container's sleep child) belongs to the shared service.
      // All other processes under the fixture UID belong to the completed scenario.
      const reset = await Promise.allSettled(
        Object.keys(scope.config.services).map((service) =>
          privileged(scope, service, [
            "sh",
            "-ec",
            `
          /usr/bin/perl -e "$3" "$1" reset "$4"
          case "$2" in
            test-runner)
              find /home/node /output /tmp -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
              if test -d /evidence; then find /evidence -mindepth 1 -delete; fi ;;
            *)
              find /home/tester -mindepth 1 -maxdepth 1 ! -name root-only ! -name paths-alias -exec rm -rf -- {} +
              find /tmp -mindepth 1 -delete
              find /var/log/nginx/mutable -mindepth 1 ! -path /var/log/nginx/mutable/access.log -delete ;;
          esac
        `,
            "sh",
            String(uid),
            service,
            fixtureProcesses,
            scope.baseline.get(service) ?? "",
          ]),
        ),
      );
      expect(
        reset.every(({ status }) => status === "fulfilled"),
        "RESTORE",
      );
      await verifyTopology(scope);
      delete scope.ssh;
      delete scope.pathsRoot;
      delete scope.sessionMarker;
      delete scope.probeClient;
    },
    async verifyInitial(scope, [scenario]) {
      const { nodes } = scenarios[scenario];
      if (scenario === "ssh-trust") {
        const run = { exec: scope.exec };
        await prepareSsh(run, nodes, await prepareTrustServer(run));
        return;
      }
      if (nodes) {
        const servers = ["server-1", "server-2"].slice(0, nodes);
        const expectedAliases = ["test-prod", "test-stage"].slice(0, nodes);
        const run = {
          nodes,
          exec: scope.exec,
          observe: (service, op, path) => observe(scope, service, op, path),
          async publish(path, input) {
            expect(
              /^\/evidence\/(?:ssh-exec|plugin-stop)-[a-f0-9-]{36}\.drop$/.test(path),
              "ASSERT",
            );
            await privileged(
              scope,
              runner,
              [
                "sh",
                "-ec",
                'install -d -m 0755 /evidence; umask 022; set -C; cat > "$1.tmp"; mv -T "$1.tmp" "$1"',
                "sh",
                path,
              ],
              { input },
            );
          },
          readProtected(service) {
            expect(servers.includes(service), "SERVICES");
            return observe(scope, service, "read", "/home/tester/root-only", "protected");
          },
        };
        const { aliases, configPath } = await prepareSsh(run, nodes);
        const config = await run.exec(runner, ["cat", configPath]);
        const configuredAliases = [
          ...new Set(
            Array.from(config.matchAll(/^\s*Host[ \t]+([^\r\n#]+)/gim), ([, names]) =>
              names.trim().split(/\s+/),
            ).flat(),
          ),
        ];
        expect(
          isDeepStrictEqual(aliases, expectedAliases) &&
            isDeepStrictEqual(configuredAliases, expectedAliases),
          "ALIASES",
        );
        const keys = new Set();
        for (const service of servers) {
          const output = await run.exec(service, [
            "cat",
            "/home/tester/.ssh/ssh_host_ed25519_key.pub",
          ]);
          const key = /^ssh-ed25519 ([A-Za-z0-9+/]{68})(?=[ \t\r\n]|$)/.exec(output)?.[1];
          expect(key && !keys.has(key), "HOST_KEYS");
          keys.add(key);
        }
        const initialProtected = await seed(
          scenario === "paths" ? { exec: scope.exec } : run,
          nodes,
        );
        if (scenario === "paths") {
          await checkPathsFixtures(run);
        } else if (scenario !== "sftp") {
          await installFixtures(run);
        }
        if (
          scenario === "paths" ||
          (scenario === "pipeline" && scope.config.volumes["server-1-logs"])
        ) {
          // Pin the volume verified by the controller independently of SSH.
          const root = await run.exec("server-1", [
            "sh",
            "-ec",
            `awk '$5 == "/var/log/nginx" { printf "%s:", $1 }' /proc/self/mountinfo
             stat -c '%d:%i' /var/log/nginx`,
          ]);
          expect(/^\d+:\d+:\d+\n$/.test(root), "MOUNT");
          scope.pathsRoot = root.trim();
        }
        for (const alias of aliases) {
          await run.exec(runner, [
            "/usr/bin/ssh",
            "-F",
            configPath,
            "-T",
            "-S",
            "none",
            "--",
            alias,
            "true",
          ]);
        }
        scope.ssh = { run, initialProtected };
        return;
      }
      await exec(
        scope,
        runner,
        ["sh", "-ec", 'test ! -e "$1" && test ! -L "$1"', "sh", markerPath],
        { signal },
      );
    },
    async runTests(scope, selection) {
      const [scenario] = selection;
      const { tests: files } = scenarios[scenario];
      if (scenario === "ssh-trust") {
        await runTrustCases({ exec: scope.exec }, (environment) =>
          test(
            scope,
            scenario,
            files,
            ["SD_SSH_READY=ssh-trust", ...environment],
            ["--experimental-transform-types"],
          ),
        );
      } else if (scenario === "ssh-exec") {
        const { run, initialProtected } = scope.ssh;
        await runExecCases(run, initialProtected, (environment) =>
          test(scope, scenario, files, environment, ["--experimental-transform-types"]),
        );
      } else if (scenario === "plugin-stop") {
        const { run, initialProtected } = scope.ssh;
        await run.exec(runner, [
          "pnpm",
          "exec",
          "vite",
          "build",
          "--mode",
          "workers",
          "--configLoader",
          "runner",
        ]);
        await run.exec(runner, ["pnpm", "build:plugin-sandbox"]);
        await runPluginStopCases(run, initialProtected, (environment) =>
          test(scope, scenario, files, environment, ["--experimental-transform-types"]),
        );
      } else if (scenario === "sftp") {
        await runSftpCases(scope.ssh.run, (environment, testCase) =>
          test(
            scope,
            testCase,
            files,
            ["SD_SSH_READY=sftp", ...environment],
            ["--experimental-transform-types"],
            sftpMarker,
          ),
        );
      } else if (scenario === "sessions" || scenario === "reopen") {
        const run = {
          ...scope.ssh.run,
          exec:
            scenario === "reopen"
              ? (service, args, options) => exec(scope, service, args, options)
              : scope.exec,
        };
        const sessionTest = (environment, privateMarkers) =>
          test(
            scope,
            scenario,
            files,
            environment,
            ["--experimental-transform-types"],
            privateMarkers,
          );
        const evidence = await runSessionCases(run, scenario, sessionTest);
        if (evidence) {
          scope.sessionMarker = evidence.marker;
          scope.probeClient = evidence.probe;
        }
      } else if (scenario === "pipeline") {
        await runPipelineCases(scope.ssh.run, (environment) =>
          test(
            scope,
            scenario,
            files,
            [
              "SD_SSH_READY=pipeline",
              ...(scope.pathsRoot ? [`SD_PATHS_ROOT=${scope.pathsRoot}`] : []),
              ...environment,
            ],
            ["--experimental-transform-types"],
            "PRIVATE_INTERMEDIATE",
          ),
        );
      } else if (scenario === "paths") {
        await test(
          scope,
          scenario,
          files,
          ["SD_SSH_READY=paths", `SD_PATHS_ROOT=${scope.pathsRoot}`],
          ["--experimental-transform-types"],
          pathsProtectedMarker,
        );
      } else {
        await test(scope, scenario, files, scope.ssh ? [`SD_SSH_READY=${scenario}`] : []);
      }
      return [...selection];
    },
    async compare(scope, [scenario]) {
      if (scenario === "sessions" || scenario === "reopen") return scope.sessionMarker;
      if (["ssh-trust", "ssh-exec", "sftp", "pipeline", "plugin-stop"].includes(scenario)) return;
      if (scenario === "paths") {
        await checkPathsEvidence(scope.ssh.run);
        return;
      }
      if (scope.ssh) {
        const { run, initialProtected } = scope.ssh;
        await checkEvidence(run, initialProtected);
        return;
      }
      const marker = await observe(scope, runner, "read", markerPath);
      expect(marker === "ok", "ASSERT");
      return marker;
    },
    async cleanup(scope) {
      await closeReaders(scope);
      expect((await controller.connect(engine.endpoint)) === engine.id, "CLEANUP");
      await cleanupRun({ ...scope, docker });
    },
  };
}
