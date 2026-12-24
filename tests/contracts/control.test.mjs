import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { createRun, run as runIntegration, runCli } from "../../scripts/integration.mjs";
import { integrationCases } from "../fixtures/verify-integration.mjs";
import { openReader } from "../environment/reader.mjs";
import { createRuntime } from "../environment/runtime.mjs";
import { scenarios } from "../environment/scenarios.mjs";
import { topology } from "../environment/topology.mjs";

const localEngine = { endpoint: "unix:///project/docker.sock", id: "test-engine" };
const runnerImage = "server-debugger-integration:local";
const serverImage = "server-debugger-ssh:local";

function resolvedCompose(name, selection = ["environment"]) {
  const service = (image, networks) => ({
    image,
    networks,
    command: ["sleep", "infinity"],
    entrypoint: null,
    pull_policy: "never",
  });
  const config = {
    name,
    services: {
      "test-runner": {
        ...service(runnerImage, { front: null }),
        environment: { SD_OUT: "/output" },
        tmpfs: ["/tmp"],
        volumes: [
          { type: "volume", source: "home", target: "/home/node", volume: {} },
          { type: "volume", source: "output", target: "/output", volume: {} },
        ],
      },
    },
    networks: {
      front: { name: `${name}_front`, ipam: {}, internal: true },
    },
    volumes: { home: { name: `${name}_home` }, output: { name: `${name}_output` } },
  };
  for (const server of topology(selection).services.filter((name) => name !== "test-runner")) {
    config.services[server] = {
      ...service(serverImage, { front: null }),
      profiles: [server === "server-1" ? "ssh" : "two"],
    };
  }
  if (selection.some((name) => ["ssh-exec", "plugin-stop", "sessions", "reopen"].includes(name))) {
    config.services["server-1"].init = true;
  }
  if (selection.includes("paths")) {
    const source = "server-1-logs";
    config.volumes[source] = { name: `${name}_${source}` };
    config.services["server-1"].volumes = ["/var/log/nginx", "/home/tester/paths-alias"].map(
      (target) => ({ type: "volume", source, target, volume: {} }),
    );
  }
  return config;
}

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function fakeRun(root, options = {}) {
  const engine = options.engine ?? localEngine;
  const abort = new AbortController();
  const calls = {
    connections: [],
    images: [],
    mutations: [],
    cleanupRegisteredBeforeCreate: false,
  };
  let cleanup;
  function resolveCompose(selection, projectName) {
    const config = resolvedCompose(projectName, selection);
    if (options.extraMount) {
      config.services["test-runner"].volumes.push({
        type: "bind",
        source: join(root, "src"),
        target: "/unexpected",
        read_only: true,
        bind: {},
      });
    }
    return config;
  }
  const run = createRun({
    root,
    engine,
    signal: abort.signal,
    resolveCompose: options.prepare ? undefined : resolveCompose,
    registerCleanup(callback) {
      cleanup = callback;
      return () => {
        cleanup = undefined;
      };
    },
    controller: {
      prepare: options.prepare,
      endpoint: options.endpoint ?? engine.endpoint,
      async connect(endpoint) {
        calls.connections.push(endpoint);
        return options.engineId ?? engine.id;
      },
      async hasImage(image) {
        calls.images.push(image);
        return image !== options.missingImage;
      },
      async create(scope) {
        calls.projects = [scope.runId];
        calls.services = Object.keys(scope.config.services).sort();
        scope.containers = Object.fromEntries(
          calls.services.map((service) => [service, `${scope.runId}-${service}`]),
        );
        calls.mutations.push("create");
        if (options.createFailure) fail(options.createFailure);
        calls.cleanupRegisteredBeforeCreate = typeof cleanup === "function";
      },
      async waitReady() {},
      async verifyInitial(scope, [name]) {
        calls.snapshots ??= [];
        calls.snapshots.push({ name, containers: { ...scope.containers } });
        if (scope.disconnected) fail("READY");
      },
      async restore(scope) {
        calls.mutations.push("restore");
        if (options.restoreFailure) fail("RESTORE");
        scope.disconnected = false;
      },
      async runTests(scope, selection) {
        if (options.testFailure) return options.testFailure(scope, selection);
        if (options.interrupt) abort.abort();
        return options.skip ? [] : [...selection];
      },
      async compare() {
        if (options.assertionFailure) fail("ASSERT");
      },
      async cleanup() {
        calls.mutations.push("cleanup");
        if (options.cleanupFailure) fail("CLEANUP");
      },
    },
  });
  return { run, calls };
}

await test("fail closed and preserve both failures", { timeout: 5000 }, async (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "server-debugger-control-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const directory of ["src", "scripts", "tests"]) mkdirSync(join(root, directory));
  const selection = ["environment"];

  const cases = [
    [
      "remote",
      { engine: { ...localEngine, endpoint: "tcp://remote.invalid:2375" } },
      selection,
      "ENGINE",
    ],
    ["unknown", {}, ["unknown"], "SERVICES"],
    ...[
      "tunnel",
      "db-postgres",
      "db-clickhouse",
      "db-locks",
      "db-mysql",
      "db-mariadb",
      "db-pair",
    ].map((scenario) => [scenario, {}, [scenario], "SERVICES"]),
    ["empty", {}, [], "SERVICES"],
    ["image", { missingImage: runnerImage }, selection, "IMAGE"],
    ["mount", { extraMount: true }, selection, "MOUNT"],
    ["endpoint", { endpoint: "unix:///other/docker.sock" }, selection, "ENGINE"],
    ["identity", { engineId: "other-engine" }, selection, "ENGINE"],
  ];
  for (const [name, options, selected, code] of cases) {
    const { run, calls } = fakeRun(root, options);
    const report = await run(selected);
    assert.equal(report.error, code, name);
    assert.equal(report.exitCode, 1, name);
    assert.deepEqual(calls.mutations, [], name);
    if (["remote", "endpoint"].includes(name)) assert.deepEqual(calls.connections, [], name);
    if (code === "SERVICES") {
      assert.deepEqual(calls.connections, [], name);
      assert.deepEqual(calls.images, [], name);
    }
    if (name === "image") assert.ok(calls.images.includes(runnerImage));
    if (name === "identity") assert.deepEqual(calls.connections, [localEngine.endpoint]);
  }

  const partial = fakeRun(root, { createFailure: "CREATE" });
  assert.equal((await partial.run(selection)).error, "CREATE");
  assert.deepEqual(partial.calls.mutations, ["create", "cleanup"]);

  const successful = fakeRun(root);
  const success = await successful.run(selection);
  assert.equal(success.exitCode, 0);
  assert.deepEqual(success.completed, selection);
  assert.deepEqual(successful.calls.connections, [localEngine.endpoint]);
  assert.deepEqual(new Set(successful.calls.images), new Set([runnerImage]));
  assert.deepEqual(successful.calls.mutations, ["create", "cleanup"]);

  for (const extraMount of [false, true]) {
    const prepared = fakeRun(root, {
      prepare({ directory, runId }) {
        const workspace = join(directory, "workspace");
        for (const child of ["src", "scripts", "tests"]) {
          mkdirSync(join(workspace, child), { recursive: true });
        }
        writeFileSync(join(workspace, "src", "probe.ts"), "export {};\n");
        const config = resolvedCompose(runId);
        config.services["test-runner"].volumes.push({
          type: "bind",
          source: join(workspace, "src", "probe.ts"),
          target: "/workspace/src/probe.ts",
          read_only: true,
          bind: {},
        });
        if (extraMount) {
          config.services["test-runner"].volumes.push({
            type: "bind",
            source: join(root, "src"),
            target: "/unexpected",
            read_only: true,
            bind: {},
          });
        }
        return config;
      },
    });
    const report = await prepared.run(selection);
    assert.deepEqual(
      [report.stage, report.error, report.exitCode],
      extraMount ? ["config", "MOUNT", 1] : ["complete", null, 0],
    );
    assert.deepEqual(prepared.calls.mutations, extraMount ? [] : ["create", "cleanup"]);
  }

  for (const [stdout, stderr, phase, code] of [
    ["", "PRIVATE_DIAGNOSTICS", "exec", "TEST"],
    ["TAP version 13", "PRIVATE_DIAGNOSTICS", "tap", "TEST"],
    ["TAP version 13\nt15-protected-marker", "", "tap", "DISCLOSURE"],
    ["", "t15-protected-marker", "exec", "DISCLOSURE"],
  ]) {
    const runtime = createRuntime(root, localEngine, {
      async docker() {
        throw Object.assign(new Error("PRIVATE_DIAGNOSTICS"), { stdout, stderr });
      },
    });
    const failure = await fakeRun(root, {
      testFailure: (scope) => runtime.runTests(scope, ["paths"]),
    }).run(selection);
    assert.equal(failure.error, code);
    assert.equal(failure.testFailure.caseId, "paths");
    assert.equal(failure.testFailure.phase, phase);
    assert.ok(Number.isSafeInteger(failure.testFailure.elapsedMs));
    assert.ok(!/PRIVATE_DIAGNOSTICS|t15-protected-marker/.test(JSON.stringify(failure)));
  }

  const failing = fakeRun(root, { assertionFailure: true, cleanupFailure: true });
  const result = await failing.run(selection);
  assert.deepEqual([result.error, result.cleanup.error, result.exitCode], ["ASSERT", "CLEANUP", 1]);
  assert.equal(failing.calls.cleanupRegisteredBeforeCreate, true);
  assert.deepEqual(failing.calls.mutations, ["create", "cleanup"]);

  for (const options of [{ skip: true }, { interrupt: true }]) {
    const { run, calls } = fakeRun(root, options);
    assert.equal((await run(selection)).exitCode, 1, JSON.stringify(options));
    assert.deepEqual(calls.mutations, ["create", "cleanup"]);
  }
});

await test("integration CLI checks selection and reports missing cases", async (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "server-debugger-selection-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const directory of ["src", "scripts", "tests"]) mkdirSync(join(root, directory));
  const calls = [];
  const output = [];
  const cli = {
    scenarios: ["environment", "ready-one", "ready-two"],
    announce: (value) => output.push(JSON.parse(value)),
    write: (value) => output.push(JSON.parse(value)),
    run(selection, options) {
      calls.push(selection);
      const { run } = fakeRun(root, {
        testFailure(scope) {
          if (selection[0] === "ready-one") scope.testCases.push(...integrationCases["ready-one"]);
          return selection;
        },
      });
      return run(selection, options);
    },
  };
  for (const args of [
    [],
    ["environment", "db-mysql"],
    ["ready-one", "ready-one"],
    ["--full", "ready-one"],
  ]) {
    assert.equal(await runCli(args, cli), 1);
    assert.equal(output.pop().error, "SERVICES");
  }
  assert.deepEqual(calls, []);

  assert.equal(await runCli(["ready-one"], cli), 0);
  assert.equal(await runCli(["environment"], cli), 1);
  assert.deepEqual(calls, [["ready-one"], ["environment"]]);
  const [plan, success, , failure] = output;
  assert.equal(plan.mode, "integration");
  assert.equal(plan.budgetSeconds, 60);
  assert.deepEqual(plan.selected, [
    { scenario: "ready-one", cases: integrationCases["ready-one"] },
  ]);
  assert.deepEqual(plan.skipped, ["environment", "ready-two"]);
  assert.deepEqual(success.completed, ["ready-one"]);
  assert.equal(failure.error, "TEST");
  assert.deepEqual(failure.cleanup, { error: null, remaining: [] });
  assert.deepEqual(
    failure.missingCases,
    integrationCases.environment.map((entry) => JSON.stringify(entry)),
  );
});

await test("one project covers the registry and restores between ordered scenarios", async (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "server-debugger-shared-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const directory of ["src", "scripts", "tests"]) mkdirSync(join(root, directory));
  const registry = Object.keys(scenarios);
  for (const selection of [
    registry,
    ["ready-one", "ready-two"],
    ["ready-two", "ready-one"],
    ["reopen", "ready-one"],
  ]) {
    const { run, calls } = fakeRun(root, {
      testFailure(scope, [name]) {
        if (name === "reopen") scope.disconnected = true;
        scope.testCases.push(...integrationCases[name]);
        return [name];
      },
    });
    const rows = [];
    assert.equal(
      await runCli(selection.length === registry.length ? ["--full", ...selection] : selection, {
        scenarios: registry,
        run,
        announce() {},
        write: (line) => rows.push(JSON.parse(line)),
      }),
      0,
    );
    const [report] = rows;
    assert.equal(rows.length, 1);
    assert.deepEqual(report.completed, selection);
    assert.deepEqual(
      report.scenarios.map(({ name, testCases }) => [name, testCases]),
      selection.map((name) => [name, integrationCases[name]]),
    );
    assert.deepEqual(calls.projects, [report.runId]);
    assert.deepEqual(calls.services, ["server-1", "server-2", "test-runner"]);
    assert.deepEqual(calls.mutations, [
      "create",
      ...selection.slice(1).map(() => "restore"),
      "cleanup",
    ]);
    assert.equal(calls.snapshots.length, selection.length);
    for (const { containers } of calls.snapshots) {
      assert.deepEqual(containers, calls.snapshots[0].containers);
    }
  }

  const failed = fakeRun(root, { restoreFailure: true, cleanupFailure: true });
  const report = await failed.run(["reopen", "ready-one"]);
  assert.deepEqual(report.completed, ["reopen"]);
  assert.equal(report.stage, "restore");
  assert.equal(report.error, "RESTORE");
  assert.equal(report.cleanup.error, "CLEANUP");
  assert.deepEqual(failed.calls.mutations, ["create", "restore", "cleanup"]);
});

await test("reject a resolver image that differs from the prepared ID", async (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "server-debugger-resolver-"));
  const previous = process.cwd();
  process.chdir(root);
  t.after(() => {
    process.chdir(previous);
    rmSync(root, { recursive: true, force: true });
  });

  const listeners = ["SIGINT", "SIGTERM"].map((signal) => process.listenerCount(signal));
  const report = await runIntegration(["environment"]);
  assert.deepEqual([report.stage, report.error, report.exitCode], ["preflight", "ENGINE", 1]);
  assert.deepEqual(
    ["SIGINT", "SIGTERM"].map((signal) => process.listenerCount(signal)),
    listeners,
  );

  mkdirSync(".run");
  writeFileSync(".run/images.json", JSON.stringify({ resolverId: `sha256:${"a".repeat(64)}` }));
  const runtime = createRuntime(root, localEngine, {
    async docker(args) {
      assert.deepEqual(args.slice(0, 2), ["image", "inspect"]);
      return JSON.stringify([{ Id: `sha256:${"b".repeat(64)}` }]);
    },
  });
  await assert.rejects(runtime.prepare({}, ["environment"]), { code: "IMAGE" });
});

await test("shared runtime keeps Docker container identities and reuses observation channels", async (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "server-debugger-docker-mock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const directory of ["src", "scripts", "tests"]) mkdirSync(join(root, directory));
  const label = "com.docker.compose.";
  for (const replace of [false, true]) {
    const edits = [];
    const opened = [];
    let config;
    let inventory;
    let reset = false;
    const docker = async (args) => {
      if (args[0] === "compose") {
        const [command, ...operation] = args.slice(args.indexOf("--profile") + 2);
        if (command === "up") {
          edits.push(["up", args[args.indexOf("-p") + 1]]);
          inventory = Object.keys(config.services).map((_, index) => String(index + 1).repeat(64));
        }
        if (command === "down") edits.push(["down", args[args.indexOf("-p") + 1]]);
        if (command === "ps") {
          if (replace && reset) inventory[0] = "f".repeat(64);
          return inventory.join("\n");
        }
        if (command === "exec") {
          if (operation.includes("baseline")) return "2:100";
          if (operation.includes("-u")) reset = true;
          else return `${process.getuid()}\n${process.getgid()}`;
        }
        return "";
      }
      const { name, services, networks, volumes } = config;
      if (args[1] === "inspect") {
        if (args[0] === "container") {
          return JSON.stringify(
            Object.entries(services).map(([service, expected], index) => ({
              Id: inventory[index],
              Image: expected.image,
              Config: {
                Labels: {
                  [label + "service"]: service,
                  [label + "project"]: name,
                  [label + "oneoff"]: "False",
                },
              },
              State: { Running: true },
              HostConfig: {
                Tmpfs: Object.fromEntries((expected.tmpfs ?? []).map((path) => [path, ""])),
              },
              NetworkSettings: { Networks: { [networks.front.name]: { NetworkID: "front" } } },
              Mounts: (expected.volumes ?? []).map(({ type, source, target }) => ({
                Type: type,
                Name: volumes[source].name,
                Destination: target,
                RW: true,
              })),
            })),
          );
        }
        if (args[0] === "network") {
          return JSON.stringify([
            {
              Id: "front",
              Name: networks.front.name,
              Internal: true,
              Driver: "bridge",
              Labels: { [label + "network"]: "front", [label + "project"]: name },
              Containers: Object.fromEntries(inventory.map((id) => [id, {}])),
            },
          ]);
        }
        return JSON.stringify(
          Object.entries(volumes).map(([key, { name: Name }]) => ({
            Name,
            Driver: "local",
            Labels: { [label + "volume"]: key, [label + "project"]: name },
          })),
        );
      }
      assert.ok(["ps", "network", "volume"].includes(args[0]), args.join(" "));
      return "";
    };
    const controller = createRuntime(root, localEngine, {
      endpoint: localEngine.endpoint,
      connect: async () => localEngine.id,
      hasImage: async () => true,
      docker,
      async open(args) {
        opened.push(args[2]);
        const stdout = new PassThrough();
        const stdin = new Writable({
          write(_chunk, _encoding, done) {
            stdout.write("bytes 6f6b\n");
            done();
          },
        });
        return { child: { stdin, stdout }, close: () => stdout.end() };
      },
    });
    const run = createRun({
      root,
      engine: localEngine,
      controller: {
        ...controller,
        async waitReady(scope) {
          scope.images = { [runnerImage]: runnerImage, [serverImage]: serverImage };
          await controller.waitReady(scope);
        },
        async verifyInitial() {},
        async runTests(scope, selection) {
          for (const path of ["/output/one", "/output/two"]) {
            assert.equal(await scope.observe("test-runner", "read", path), "ok");
          }
          scope.testCases.push(...integrationCases[selection[0]]);
          return selection;
        },
        async compare() {},
      },
      resolveCompose(selection, name) {
        config = resolvedCompose(name, selection);
        return config;
      },
    });
    const selection = Object.keys(scenarios);
    // The run owns one Compose project even if restoration detects a replaced container.
    const report = await run(selection, { expectedCases: integrationCases });
    assert.deepEqual(edits, [
      ["up", report.runId],
      ["down", report.runId],
    ]);
    assert.equal(report.error, replace ? "SERVICES" : null);
    assert.deepEqual(report.completed, replace ? selection.slice(0, 1) : selection);
    assert.deepEqual(
      opened,
      report.completed.map(() => "1".repeat(64)),
    );
    assert.deepEqual(report.cleanup, { error: null, remaining: [] });
  }
});

await test("observer rejects unexpected file types and parents while preserving binary reads", async (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "server-debugger-reader-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (name) => join(root, name);
  writeFileSync(path("file"), Buffer.from([0, 128, 255]));
  writeFileSync(path("large"), Buffer.alloc(4097));
  mkdirSync(path("directory"));
  symlinkSync(path("file"), path("link"));
  execFileSync("mkfifo", [path("fifo")]);
  async function reader() {
    return openReader(
      async (args) => {
        const child = spawn(args[3], [args[4], args[5].replace("/output/", `${root}/`), args[6]]);
        const done = new Promise((resolve) => child.once("close", resolve));
        return {
          child,
          async close() {
            child.stdin.end();
            await done;
          },
        };
      },
      "container",
      "test-runner",
    );
  }
  const read = await reader();
  try {
    assert.deepEqual(await read.read("bytes", path("file")), Buffer.from([0, 128, 255]));
    assert.equal(await read.read("fifo", path("fifo")), true);
    assert.equal(await read.read("read", path("absent")), null);
  } finally {
    await read.close();
  }
  for (const name of ["directory", "link", "fifo", "large", "absent/file"]) {
    const invalid = await reader();
    try {
      await assert.rejects(invalid.read("read", path(name)), /Observer/, name);
    } finally {
      await invalid.close();
    }
  }
});

await test("readiness accepts a signal, expires and stops on cancellation", async () => {
  const { waitReady } = await import("../environment/readiness.mjs");
  let now = 0;
  let attempts = 0;
  const options = { timeout: 5000, code: "READY", now: () => now };
  assert.equal(await waitReady(() => (++attempts === 2 ? "ready" : false), options), "ready");
  assert.equal(attempts, 2);
  await assert.rejects(
    waitReady(() => {
      now += 5000;
      return true;
    }, options),
    { code: "READY" },
  );

  const abort = new AbortController();
  attempts = 0;
  await assert.rejects(
    waitReady(
      (stop) => {
        attempts++;
        abort.abort();
        stop.throwIfAborted();
      },
      { ...options, signal: abort.signal },
    ),
    { name: "AbortError" },
  );
  assert.equal(attempts, 1);
});
