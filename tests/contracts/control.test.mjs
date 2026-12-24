import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRun, run as runIntegration, runCli } from "../../scripts/integration.mjs";
import { integrationCases } from "../fixtures/verify-integration.mjs";
import { createRuntime } from "../environment/runtime.mjs";

const localEngine = { endpoint: "unix:///project/docker.sock", id: "test-engine" };
const runnerImage = "server-debugger-integration:local";
const serverImage = "server-debugger-ssh:local";

function resolvedCompose(name) {
  const service = (image, networks) => ({
    image,
    networks,
    command: ["sleep", "infinity"],
    entrypoint: null,
    pull_policy: "never",
  });
  return {
    name,
    services: {
      "server-1": service(serverImage, { front: null }),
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
  function resolveCompose(_selection, projectName) {
    const config = resolvedCompose(projectName);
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
      async create() {
        calls.mutations.push("create");
        calls.cleanupRegisteredBeforeCreate = typeof cleanup === "function";
      },
      async waitReady() {},
      async verifyInitial() {},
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
    ["image", { missingImage: serverImage }, selection, "IMAGE"],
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
    if (name === "image") assert.ok(calls.images.includes(serverImage));
    if (name === "identity") assert.deepEqual(calls.connections, [localEngine.endpoint]);
  }

  const successful = fakeRun(root);
  const success = await successful.run(selection);
  assert.equal(success.exitCode, 0);
  assert.deepEqual(success.completed, selection);
  assert.deepEqual(successful.calls.connections, [localEngine.endpoint]);
  assert.deepEqual(new Set(successful.calls.images), new Set([runnerImage, serverImage]));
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
