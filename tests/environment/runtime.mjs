import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { codexSettings, integrationImages, localSettings } from "../../scripts/local-settings.mjs";
import { integrationCases } from "../fixtures/verify-integration.mjs";
import { runExecCases, runPluginStopCases } from "./break-ssh.mjs";
import { cleanupRun } from "./cleanup.mjs";
import { traceArgs } from "../fixtures/ssh-trace.mjs";
import { windowFixture } from "../fixtures/ssh-window.mjs";
import { readWorkspaceInput, workspaceMounts } from "./inputs.mjs";
import {
  checkEvidence,
  checkPathsEvidence,
  checkPathsFixtures,
  installFixtures,
  pathsProtectedMarker,
} from "./observe.mjs";
import { waitReady } from "./readiness.mjs";
import { openReader } from "./reader.mjs";
import { runPipelineCases } from "./pipeline.mjs";
import { runSessionCases } from "./session-cases.mjs";
import { scenarios } from "./scenarios.mjs";
import { seed } from "./seed.mjs";
import { prepareSsh, reachable } from "./ssh.mjs";
import { prepareTrustServer, runTrustCases, trustSshPath } from "./trust.mjs";

export const images = integrationImages();
const runner = "test-runner";
const markerPath = "/output/environment.ok";
const timeout = 30_000;
const label = "com.docker.compose.";
const reusableSshScenarios = new Set([
  "ready-one",
  "ready-two",
  "ssh-exec",
  "paths",
  "plugin-stop",
  "sessions",
]);
const fixtureProcesses = String.raw`
use strict;
use warnings;
my ($uid, $mode, $base, $listener) = @ARGV;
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
if ($mode eq 'listener') {
  open(my $file, '<', '/home/tester/.ssh/sshd.pid') or die 'Missing SSH listener';
  my $pid = <$file> // '';
  chomp $pid;
  my %processes = active();
  die 'Unexpected SSH listener' unless $pid =~ /\A[0-9]+\z/ && exists($processes{$pid}) &&
    (readlink("/proc/$pid/exe") // '') eq '/usr/sbin/sshd';
  print $processes{$pid}[1];
  exit;
}
my %retained = map { $_ => 1 } grep { defined && length } ($base, $listener);
for (1 .. 40) {
  my %processes = active();
  my %identities = map { $_->[1] => 1 } values %processes;
  die 'Fixture process changed' if grep { !$identities{$_} } keys %retained;
  my @others = grep { !$retained{$processes{$_}[1]} } keys %processes;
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
  const runExec = (scope, service, argv, { input, signal: stop = signal } = {}) => {
    expect(Object.hasOwn(scope.config.services, service), "SERVICES");
    return exec(scope, service, argv, { input, signal: stop });
  };
  const inspect = async (kind, ids, stop = signal) =>
    JSON.parse(await docker([kind, "inspect", ...ids], { timeout, signal: stop }));

  const privileged = (scope, service, args, options) =>
    compose(scope, ["exec", "-T", "-u", "0", service, ...args], { signal, ...options });

  async function observe(scope, service, op, path, mode = service, stop) {
    expect(Object.hasOwn(scope.config.services, service), "SERVICES");
    scope.readers ??= new Map();
    const key = `${service}:${mode}`;
    if (!scope.readers.has(key)) {
      scope.readers.set(
        key,
        openReader(controller.open, scope.containers.get(service), mode, signal),
      );
    }
    return (await scope.readers.get(key)).read(op, path, stop);
  }

  async function closeReaders(scope) {
    await Promise.allSettled(
      [...(scope.readers?.values() ?? [])].map(async (reader) => (await reader).close()),
    );
    scope.readers?.clear();
  }

  async function test(
    scope,
    testCase,
    files,
    environment = [],
    nodeOptions = [],
    protectedMarker,
    testTimeout = 60_000,
  ) {
    const report = (phase, code = "TEST") =>
      Object.assign(new Error(code), {
        code,
        testCase,
        testPhase: phase,
      });
    const markers = Array.isArray(protectedMarker)
      ? protectedMarker
      : [protectedMarker].filter(Boolean);
    const hasMarker = (output) => markers.some((marker) => output.includes(marker));
    const variant =
      environment
        .find((value) =>
          /^(?:SD_(?:SSH_(?:TRUST|EXEC)|PIPELINE)_CASE|SD_PLUGIN_STOP_PHASE)=/.test(value),
        )
        ?.split("=")[1] ?? "default";
    expect(
      integrationCases[scope.scenario].some((entry) => entry[2] === variant),
      "TEST",
    );
    let tap;
    try {
      tap = await compose(
        scope,
        [
          "exec",
          "-T",
          ...environment.flatMap((value) => ["-e", value]),
          runner,
          ...(testCase === "ssh-trust"
            ? ["/usr/bin/strace", ...traceArgs, "-o", "/output/ssh-trust.trace", "--"]
            : []),
          "node",
          ...nodeOptions,
          "--test",
          "--test-reporter=tap",
          ...files,
        ],
        { timeout: testTimeout, signal },
      );
    } catch (error) {
      const stdout = typeof error?.stdout === "string" ? error.stdout : "";
      const stderr = typeof error?.stderr === "string" ? error.stderr : "";
      const phase = /^TAP version /m.test(stdout) ? "tap" : "exec";
      if (hasMarker(stdout) || hasMarker(stderr)) throw report(phase, "DISCLOSURE");
      throw report(phase);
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
      const names = [...tap.matchAll(/^ok \d+ - (.+)$/gm)].map((match) => match[1]);
      if (files.length !== 1 || names.length !== Number(tests)) throw report("tap");
      scope.testCases.push(...names.map((name) => [files[0], name, variant]));
    }
  }

  async function verifyTopology(scope, stop = signal) {
    const { config, runId } = scope;
    const services = Object.keys(config.services);
    const ids = (await compose(scope, ["ps", "--all", "--quiet"], { signal: stop }))
      .trim()
      .split(/\s+/);
    expect(
      ids.length === services.length && ids.every((id) => /^[a-f0-9]{64}$/.test(id)),
      "SERVICES",
    );
    const containers = await inspect("container", ids, stop);
    const networks = await inspect(
      "network",
      Object.values(config.networks).map(({ name }) => name),
      stop,
    );
    const volumes = await inspect(
      "volume",
      Object.values(config.volumes).map(({ name }) => name),
      stop,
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
      if (selection.includes("ssh-window")) {
        const { version } = await codexSettings(localSettings(root));
        scope.windowCodexVersion = version;
      }
      const prepared = JSON.parse(readWorkspaceInput(".run/images.json"));
      const [resolver] = await inspect("image", [topologyImage]).catch(() => []);
      if (!/^sha256:[a-f0-9]{64}$/.test(resolver?.Id ?? "") || resolver.Id !== prepared.resolverId)
        throw Object.assign(new Error("Resolver image changed. Run make prepare-integration."), {
          code: "IMAGE",
        });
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
      expect((await controller.connect(engine.endpoint, signal)) === engine.id, "ENGINE");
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
      await waitReady(
        async (stop) => {
          if (!scope.containers) await verifyTopology(scope, stop);
          const baseline = await Promise.allSettled(
            Object.keys(scope.config.services).map(async (service) => {
              const ids = await exec(scope, service, ["sh", "-ec", "id -u; id -g"], {
                signal: stop,
              });
              expect(ids.trim() === `${uid}\n${gid}`, "PRIVILEGED");
              if (!scope.config.services[service].init) return [service, ""];
              const process = await exec(
                scope,
                service,
                ["/usr/bin/perl", "-e", fixtureProcesses, String(uid), "baseline"],
                { signal: stop },
              ).catch((error) => {
                if (error?.code === 255) return "";
                throw error;
              });
              return [service, process];
            }),
          );
          const failed = baseline.find(({ status }) => status === "rejected");
          if (failed) throw failed.reason;
          if (
            baseline.some(
              ({ value: [service, process] }) =>
                scope.config.services[service].init && !/^\d+:\d+$/.test(process),
            )
          )
            return false;
          scope.baseline = new Map(baseline.map(({ value }) => value));
          return true;
        },
        { timeout, signal, code: "READY" },
      );
    },

    async restore(scope, nextScenario) {
      await closeReaders(scope);
      const fixture = scope.sshFixture;
      const reuseSsh =
        fixture &&
        reusableSshScenarios.has(scope.scenario) &&
        fixture.nodes === scenarios[nextScenario]?.nodes &&
        reusableSshScenarios.has(nextScenario);
      // Keep only the init child and, when reused, the original SSH listener.
      const reset = await Promise.allSettled(
        Object.keys(scope.config.services).map((service) =>
          privileged(scope, service, [
            "sh",
            "-ec",
            `
          /usr/bin/perl -e "$3" "$1" reset "$4" "$5"
          case "$2" in
            test-runner)
              find /home/node -mindepth 1 -maxdepth 1 ! -name .ssh -exec rm -rf -- {} +
              if test -z "$6"; then rm -rf -- /home/node/.ssh; fi
              find /output /tmp -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
              if test -d /evidence; then find /evidence -mindepth 1 -delete; fi ;;
            *)
              find /home/tester -mindepth 1 -maxdepth 1 ! -name root-only ! -name paths-alias ! -name .ssh -exec rm -rf -- {} +
              if test -z "$5"; then rm -rf -- /home/tester/.ssh; fi
              find /tmp -mindepth 1 -delete
              find /var/log/nginx/mutable -mindepth 1 ! -path /var/log/nginx/mutable/access.log -delete ;;
          esac
        `,
            "sh",
            String(uid),
            service,
            fixtureProcesses,
            scope.baseline.get(service) ?? "",
            (reuseSsh && fixture.listeners.get(service)) || "",
            reuseSsh ? "keep" : "",
          ]),
        ),
      );
      expect(
        reset.every(({ status }) => status === "fulfilled"),
        "RESTORE",
      );
      await verifyTopology(scope);
      if (!reuseSsh) delete scope.sshFixture;
      delete scope.ssh;
      delete scope.sessionMarker;
    },
    async verifyInitial(scope, [scenario]) {
      scope.scenario = scenario;
      const { nodes } = scenarios[scenario];
      if (scenario === "ssh-trust") {
        await privileged(scope, runner, [
          "install",
          "-D",
          "-m",
          "0755",
          "/usr/bin/ssh",
          trustSshPath,
        ]);
        await privileged(scope, runner, ["ln", "-sfn", ".", join(dirname(trustSshPath), "bin")]);
        const run = { exec: scope.exec };
        const trust = await prepareTrustServer(run);
        await prepareSsh(
          run,
          nodes,
          (service) =>
            service === "server-1"
              ? trust
              : [
                  "-o",
                  "DisableForwarding=no",
                  "-o",
                  "AllowTcpForwarding=local",
                  "-o",
                  "PermitOpen=server-1:2222",
                  "-o",
                  "MaxSessions=0",
                ],
          "/tmp/ssh-trust.trace",
        );
        return;
      }
      if (nodes) {
        const servers = ["server-1", "server-2"].slice(0, nodes);
        if (scenario === "pipeline" || scenario === "ssh-window") {
          for (const service of servers) {
            await scope.exec(service, [
              "sh",
              "-ec",
              `for path in / /usr /usr/bin /bin /usr/bin/cat /usr/bin/ls /usr/bin/ps /usr/bin/docker /usr/bin/sudo /opt /opt/server-debugger-test ${windowFixture.utilityPath}; do
                test ! -w "$path"
              done
              test "$(stat -c '%u:%g:%a' /usr/bin/docker)" = 0:0:755
              test -p /opt/server-debugger-test/docker-release`,
            ]);
          }
        }
        const run = {
          nodes,
          signal,
          exec: scope.exec,
          observe: (service, op, path, stop) => observe(scope, service, op, path, service, stop),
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
        if (!scope.sshFixture) {
          const expectedAliases = ["test-prod", "test-stage"].slice(0, nodes);
          const window = scenario === "ssh-window";
          const { utilityPath, sshLog } = windowFixture;
          const { aliases, configPath } = await prepareSsh(run, nodes, (service) => {
            if (scenario === "pipeline") return ["-o", "SetEnv=PATH=/usr/bin:/bin"];
            if (!window) return [];
            return [
              "-E",
              sshLog,
              "-o",
              "LogLevel=VERBOSE",
              "-o",
              `SetEnv=PATH=${service === "server-1" ? utilityPath : "/usr/bin:/bin"}`,
            ];
          });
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
          await waitReady(
            async (stop) => {
              const results = await Promise.allSettled(
                servers.map((host) => reachable(run, runner, host, 2222, stop)),
              );
              const failed = results.find(({ status }) => status === "rejected");
              if (failed) throw failed.reason;
              return results.every(({ value }) => value);
            },
            { timeout, signal, code: "READY" },
          );
          for (const alias of aliases) {
            const limitedPath = window && alias === "test-prod";
            const checkSudo = scenario === "pipeline" || window;
            const output = await run.exec(runner, [
              "/usr/bin/ssh",
              "-F",
              configPath,
              "-T",
              "-S",
              "none",
              "--",
              alias,
              limitedPath
                ? "command -v ls && command -v cat && command -v sudo && ! command -v head"
                : checkSudo
                  ? "command -v sudo && command -v docker && command -v ps"
                  : "true",
            ]);
            if (checkSudo) {
              const paths = limitedPath
                ? ["ls", "cat", "sudo"].map((name) => `${utilityPath}/${name}`)
                : ["/usr/bin/sudo", "/usr/bin/docker", "/usr/bin/ps"];
              expect(output === paths.join("\n") + "\n", "READY");
            }
          }
          const listeners = new Map(
            await Promise.all(
              servers.map(async (service) => {
                const identity = await run.exec(service, [
                  "/usr/bin/perl",
                  "-e",
                  fixtureProcesses,
                  String(uid),
                  "listener",
                ]);
                expect(/^\d+:\d+$/.test(identity), "READY");
                return [service, identity];
              }),
            ),
          );
          scope.sshFixture = { nodes, listeners };
        }
        const initialProtected = await seed(
          scenario === "paths" ? { exec: scope.exec } : run,
          nodes,
        );
        if (scenario === "ssh-window") {
          const { envPath, readMarker, effectPath } = windowFixture;
          await run.exec("server-1", [
            "sh",
            "-ec",
            'printf "%s\\n" "$1" > "$2"',
            "sh",
            readMarker,
            envPath,
          ]);
          await run.exec("server-2", ["touch", effectPath]);
        } else if (scenario === "paths") {
          await checkPathsFixtures(run);
        } else {
          await installFixtures(run);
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
      scope.scenario = scenario;
      const { tests: files } = scenarios[scenario];
      if (scenario === "plugin-stop") {
        // Vite empties dist/workers, so build the native runtime after the bundle.
        await scope.exec(runner, [
          "pnpm",
          "exec",
          "vite",
          "build",
          "--mode",
          "workers",
          "--configLoader",
          "runner",
        ]);
      }
      if (scenarios[scenario].nodes && scenario !== "ssh-window") {
        await scope.exec(runner, ["pnpm", "build:plugin-sandbox"]);
      }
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
        await runPluginStopCases(run, initialProtected, (environment) =>
          test(scope, scenario, files, environment, ["--experimental-transform-types"]),
        );
      } else if (scenario === "sessions") {
        const sessionTest = (environment, privateMarkers) =>
          test(
            scope,
            scenario,
            files,
            environment,
            ["--experimental-transform-types"],
            privateMarkers,
          );
        scope.sessionMarker = await runSessionCases(scope.ssh.run, sessionTest);
      } else if (scenario === "pipeline") {
        await runPipelineCases(scope.ssh.run, (environment) =>
          test(
            scope,
            scenario,
            files,
            ["SD_SSH_READY=pipeline", ...environment],
            ["--experimental-transform-types"],
            "PRIVATE_INTERMEDIATE",
          ),
        );
      } else if (scenario === "ssh-window") {
        await test(
          scope,
          scenario,
          files,
          ["SD_SSH_WINDOW=1", `SD_SSH_WINDOW_CODEX_VERSION=${scope.windowCodexVersion}`],
          [],
          [windowFixture.readMarker, ...Object.values(windowFixture.effects)],
          150_000,
        );
      } else if (scenario === "paths") {
        await test(
          scope,
          scenario,
          files,
          ["SD_SSH_READY=paths"],
          ["--experimental-transform-types"],
          pathsProtectedMarker,
        );
      } else {
        await test(scope, scenario, files, scope.ssh ? [`SD_SSH_READY=${scenario}`] : []);
      }
      return [...selection];
    },
    async compare(scope, [scenario]) {
      if (scenario === "ssh-window") {
        const { effectPath, effects, sshLog } = windowFixture;
        expect(
          (await scope.exec("server-2", ["cat", effectPath])) === effects.allow + "\n",
          "ASSERT",
        );
        for (const server of ["server-1", "server-2"]) {
          const log = await scope.exec(server, ["cat", sshLog]);
          // Each target has one readiness command and the application's checked and approved calls.
          const expected = server === "server-1" ? 5 : 4;
          expect((log.match(/^Starting session: command /gm) ?? []).length === expected, "ASSERT");
        }
        const receipt = JSON.parse(
          await scope.exec(runner, ["cat", "/output/window-package.json"]),
        );
        expect(
          /^[a-f0-9]{64}$/.test(receipt.buildDigest) &&
            /^[a-f0-9-]{36}$/.test(receipt.runId) &&
            receipt.codexVersion === scope.windowCodexVersion &&
            receipt.entry === "/output/package/start",
          "ASSERT",
        );
        return receipt;
      }
      if (scenario === "sessions") return scope.sessionMarker;
      if (["ssh-trust", "ssh-exec", "pipeline", "plugin-stop"].includes(scenario)) return;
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
