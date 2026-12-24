import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { runExecCases, runPluginStopCases } from "./break-ssh.mjs";
import { preparePostgres, runPostgresCases, runPostgresLocks, stopPostgres } from "./db.mjs";
import { prepareClickhouse, runClickhouseCases } from "./db/clickhouse.mjs";
import { observeMysqlPair, prepareMysql, runMysqlCases, verifyMysqlPair } from "./db/mysql.mjs";
import { cleanupRun } from "./cleanup.mjs";
import { readWorkspaceInput, workspaceMounts } from "./inputs.mjs";
import {
  checkEvidence,
  checkPathsEvidence,
  checkPathsFixtures,
  installFixtures,
  pathsProtectedMarker,
} from "./observe.mjs";
import { runPipelineCases } from "./pipeline.mjs";
import { runSessionCases } from "./session-cases.mjs";
import { scenarios } from "./scenarios.mjs";
import { seed } from "./seed.mjs";
import { databaseForwarding, prepareSsh, refuseDatabaseForward } from "./ssh.mjs";
import { runSftpCases, sftpMarker } from "./sftp.mjs";
import { prepareTrustServer, runTrustCases } from "./trust.mjs";

export const images = ["server-debugger-integration:local", "server-debugger-ssh:local"];
const databasePorts = { postgres: 5432, clickhouse: 8123, mysql: 3306, mariadb: 3306 };
const runner = "test-runner";
const markerPath = "/output/environment.ok";
const timeout = 30_000;
const label = "com.docker.compose.";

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

  async function test(
    scope,
    testCase,
    files,
    environment = [],
    nodeOptions = [],
    protectedMarker,
    input,
    lockPrefix,
  ) {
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
          ...(input === undefined
            ? []
            : [
                "sh",
                "-ec",
                lockPrefix
                  ? 'IFS= read -r SD_DB_PASSWORD; export SD_DB_PASSWORD; status=0; timeout -k 2 45 "$@" 2>&1 || status=$?; touch "$SD_DB_LOCK_PREFIX.stopped"; exit "$status"'
                  : 'IFS= read -r SD_DB_PASSWORD; IFS= read -r SD_DB_SECOND_PASSWORD || true; export SD_DB_PASSWORD SD_DB_SECOND_PASSWORD; exec "$@" 2>&1',
                "sh",
              ]),
          "node",
          ...nodeOptions,
          "--test",
          "--test-reporter=tap",
          ...files,
        ],
        { timeout: 60_000, signal: lockPrefix ? undefined : signal, input },
      );
    } catch (error) {
      const stdout = typeof error?.stdout === "string" ? error.stdout : "";
      const stderr = typeof error?.stderr === "string" ? error.stderr : "";
      const phase = /^TAP version /m.test(stdout) ? "tap" : "exec";
      const disclosed = hasMarker(stdout) || hasMarker(stderr);
      const dbDisclosure =
        input === undefined
          ? undefined
          : /^ +code: '(DB_(?:REPLY|APPROVAL|AUDIT)_DISCLOSURE)'$/m.exec(stdout)?.[1];
      throw report(phase, disclosed ? "DISCLOSURE" : (dbDisclosure ?? "TEST"));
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
            /^SD_(?:(?:SSH_(?:TRUST|EXEC)|SFTP|PIPELINE|DB|TUNNEL)_CASE|PLUGIN_STOP_PHASE)=/.test(
              value,
            ),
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

    const observed = new Set();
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
      observed.add(service);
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

      if (Object.hasOwn(expected.networks, "back")) {
        const ip = NetworkSettings.Networks[config.networks.back.name]?.IPAddress;
        expect(isIPv4(ip ?? ""), "NETWORK");
        (scope.backIps ??= Object.create(null))[service] = ip;
      }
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
  }

  return {
    ...controller,
    exec: runExec,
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
            break;
          } catch (error) {
            if (error?.code === "PRIVILEGED") throw error;
            await delay(100, undefined, { signal });
          }
        }
      }
    },
    async verifyInitial(scope, [scenario]) {
      const { nodes, databases = [] } = scenarios[scenario];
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
          readProtected(service) {
            expect(servers.includes(service), "SERVICES");
            return compose(
              scope,
              ["exec", "-T", "-u", "0", service, "cat", "/home/tester/root-only"],
              { signal },
            );
          },
        };
        const forwarding = (server) => {
          const engine = databases[servers.indexOf(server)];
          return engine ? databaseForwarding(`${engine}:${databasePorts[engine]}`) : [];
        };
        const { aliases, configPath } = await prepareSsh(run, nodes, forwarding);
        if (databases[0] === "postgres") {
          await preparePostgres(
            run,
            scope.backIps.postgres,
            scenario === "tunnel" ? undefined : scope.backIps["server-1"],
          );
          if (scenario !== "sessions" && scenario !== "reopen") return;
        }
        if (databases[0] === "clickhouse") {
          scope.clickhousePassword = await prepareClickhouse(
            run,
            scope.backIps.clickhouse,
            scope.backIps["server-1"],
          );
          return;
        }
        if (databases.length && databases[0] !== "postgres") {
          scope.mysql = await Promise.all(
            databases.map((service, index) =>
              prepareMysql(
                run,
                service,
                servers[index],
                scope.backIps[service],
                scope.backIps[servers[index]],
                databases.length === 2,
              ),
            ),
          );
          if (scenario === "db-pair") {
            await Promise.all([
              refuseDatabaseForward(run, aliases[0], "mariadb:3306"),
              refuseDatabaseForward(run, aliases[1], "mysql:3306"),
            ]);
          }
          return;
        }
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
          // Pin the volume verified by the controller independently of SSH.
          const root = await run.exec("server-1", [
            "sh",
            "-ec",
            `awk '$5 == "/var/log/nginx" { printf "%s:", $1 }' /proc/self/mountinfo
             stat -c '%d:%i' /var/log/nginx`,
          ]);
          expect(/^\d+:\d+:\d+\n$/.test(root), "MOUNT");
          scope.pathsRoot = root.trim();
        } else if (scenario !== "sftp") await installFixtures(run);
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
        await runSftpCases(scope.exec, (environment, testCase) =>
          test(
            scope,
            testCase,
            files,
            ["SD_SSH_READY=sftp", ...environment],
            ["--experimental-transform-types"],
            sftpMarker,
          ),
        );
      } else if (scenario === "db-postgres" || scenario === "db-clickhouse") {
        const engine = scenario === "db-clickhouse" ? "clickhouse" : "postgres";
        const run = { exec: scope.exec };
        const runCase = (name, password) =>
          test(
            scope,
            scenario,
            files,
            [`SD_DB_CASE=${name}`, `SD_DB_ENGINE=${engine}`],
            ["--experimental-transform-types"],
            password,
            `${password}\n`,
          );
        if (engine === "clickhouse") {
          await runClickhouseCases(
            run,
            scope.backIps.clickhouse,
            scope.clickhousePassword,
            runCase,
          );
        } else {
          await runPostgresCases(run, scope.backIps.postgres, runCase);
        }
      } else if (scenario === "sessions" || scenario === "reopen") {
        const run = {
          ...scope.ssh.run,
          exec:
            scenario === "reopen"
              ? (service, args, options) => exec(scope, service, args, options)
              : scope.exec,
        };
        const sessionTest = (environment, { password, privateCells = [], lockPrefix } = {}) =>
          test(
            scope,
            scenario,
            lockPrefix ? scenarios["db-locks"].tests : files,
            environment,
            ["--experimental-transform-types"],
            password === undefined ? undefined : [password, ...privateCells],
            password === undefined ? undefined : `${password}\n`,
            lockPrefix,
          );
        const evidence = await runSessionCases(run, scenario, sessionTest, signal);
        if (evidence) {
          scope.sessionMarker = evidence.marker;
          scope.probeClient = evidence.probe;
        }
      } else if (scenario === "db-locks") {
        // Keep database cleanup commands available when the test is interrupted.
        const run = { exec: (service, args, options) => exec(scope, service, args, options) };
        await runPostgresLocks(
          run,
          ({ waiter, blocker }, password, prefix) =>
            test(
              scope,
              scenario,
              files,
              [`SD_DB_WAITER=${waiter}`, `SD_DB_BLOCKER=${blocker}`, `SD_DB_LOCK_PREFIX=${prefix}`],
              ["--experimental-transform-types"],
              password,
              `${password}\n`,
              prefix,
            ),
          signal,
        );
      } else if (scenario === "db-mysql" || scenario === "db-mariadb") {
        const [db] = scope.mysql;
        await runMysqlCases({ exec: scope.exec }, db, (name, password) =>
          test(
            scope,
            scenario,
            files,
            [`SD_DB_CASE=${name}`, `SD_DB_ENGINE=${db.service}`],
            ["--experimental-transform-types"],
            password,
            `${password}\n`,
          ),
        );
      } else if (scenario === "db-pair") {
        const [mysql, maria] = scope.mysql;
        const checks = await Promise.allSettled([
          test(
            scope,
            scenario,
            files,
            [],
            ["--experimental-transform-types"],
            [mysql.password, maria.password],
            `${mysql.password}\n${maria.password}\n`,
          ),
          observeMysqlPair({ exec: scope.exec }, scope.mysql),
        ]);
        for (const check of checks) if (check.status === "rejected") throw check.reason;
        await verifyMysqlPair(scope.mysql);
      } else if (scenario === "tunnel") {
        const flags = ["--experimental-transform-types"];
        await test(scope, scenario, files, ["SD_TUNNEL_CASE=allowed"], flags);
        await stopPostgres({ exec: scope.exec }, scope.backIps.postgres);
        await test(scope, scenario, files, ["SD_TUNNEL_CASE=down"], flags);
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
      if (
        scenarios[scenario].databases ||
        ["ssh-trust", "ssh-exec", "sftp", "pipeline", "plugin-stop"].includes(scenario)
      )
        return;
      if (scenario === "paths") {
        await checkPathsEvidence(scope.ssh.run);
        return;
      }
      if (scope.ssh) {
        const { run, initialProtected } = scope.ssh;
        await checkEvidence(run, initialProtected);
        return;
      }
      const marker = await exec(scope, runner, ["cat", markerPath], { signal }).catch(() => null);
      expect(marker === "ok", "ASSERT");
      return marker;
    },
    async cleanup(scope) {
      expect((await controller.connect(engine.endpoint)) === engine.id, "CLEANUP");
      await cleanupRun({ ...scope, docker });
    },
  };
}
