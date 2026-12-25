import { coverage } from "./check-selection.mjs";
import { integrationCases } from "../tests/fixtures/verify-integration.mjs";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localSettings } from "./local-settings.mjs";
import { checkEngine, createEngineController, readEngine } from "../tests/environment/control.mjs";
import { createRuntime, images } from "../tests/environment/runtime.mjs";
import { sftpCases } from "../tests/environment/sftp.mjs";
import { scenarios } from "../tests/environment/scenarios.mjs";
import { topology, validateTopology } from "../tests/environment/topology.mjs";

function reportFor(selected) {
  return {
    runId: `sd-run-${randomUUID()}`,
    stage: "preflight",
    selected,
    completed: [],
    scenarios: [],
    error: null,
    cleanup: { error: null, remaining: [] },
    exitCode: 1,
  };
}

const safeCode = (error, fallback) =>
  typeof error?.code === "string" && /^[A-Z][A-Z_]{1,39}$/.test(error.code) ? error.code : fallback;

export function createRun({
  root,
  engine,
  controller,
  resolveCompose,
  signal,
  verificationId,
  registerCleanup = () => () => {},
}) {
  return async (selection, { onReady, expectedCases } = {}) => {
    const report = reportFor(selection);
    let scope;
    let release;
    let cleanup;
    try {
      signal?.throwIfAborted();
      if (
        !Array.isArray(selection) ||
        !selection.length ||
        new Set(selection).size !== selection.length ||
        Array.from(selection).some((name) => !Object.hasOwn(scenarios, name))
      ) {
        report.error = "SERVICES";
        return report;
      }

      await checkEngine(
        engine,
        controller,
        topology(selection).services.includes("server-1") ? images : images.slice(0, 1),
        signal,
      );
      signal?.throwIfAborted();
      const directory = mkdtempSync("/tmp/server-debugger-run-");
      scope = {
        runId: report.runId,
        directory,
        composeFile: join(directory, "compose.json"),
      };
      if (verificationId) report.verificationId = verificationId;
      report.stage = "config";
      scope.config = resolveCompose
        ? await resolveCompose(selection, scope.runId)
        : await controller.prepare(scope, selection);
      scope.exec = controller.exec?.bind(controller, scope);
      scope.observe = controller.observe?.bind(controller, scope);
      const workspace = resolveCompose ? root : join(directory, "workspace");
      validateTopology(scope.config, selection, workspace);
      const config = JSON.stringify(scope.config);
      if (scope.config.name !== scope.runId || config.includes("$")) {
        throw Object.assign(new Error("Invalid frozen Compose configuration"), { code: "CONFIG" });
      }
      writeFileSync(scope.composeFile, config, { flag: "wx", mode: 0o600 });

      signal?.throwIfAborted();
      let pendingCleanup;
      cleanup = () => {
        pendingCleanup ??= Promise.resolve().then(() => controller.cleanup(scope));
        return pendingCleanup;
      };
      release = registerCleanup(cleanup);
      if (readFileSync(scope.composeFile, "utf8") !== config) {
        throw Object.assign(new Error("Frozen Compose file changed"), { code: "CONFIG" });
      }

      report.stage = "create";
      await controller.create(scope, selection);
      signal?.throwIfAborted();
      report.stage = "ready";
      await controller.waitReady(scope, selection);
      signal?.throwIfAborted();
      for (const name of selection) {
        const selected = [name];
        const receipt = { name, testCases: [] };
        report.scenarios.push(receipt);
        if (report.completed.length) {
          report.stage = "restore";
          await controller.restore(scope, name);
          signal?.throwIfAborted();
        }
        scope.testCases = expectedCases ? receipt.testCases : undefined;
        report.stage = "initial";
        await controller.verifyInitial(scope, selected);
        signal?.throwIfAborted();
        report.stage = "test";
        const completed = await controller.runTests(scope, selected);
        signal?.throwIfAborted();
        if (!Array.isArray(completed) || completed.length !== 1 || completed[0] !== name) {
          throw Object.assign(new Error("Selected test did not complete"), { code: "TEST" });
        }
        if (expectedCases) {
          const result = coverage(
            expectedCases[name].map((entry) => JSON.stringify(entry)),
            receipt.testCases.map((entry) => ({ id: JSON.stringify(entry), status: "pass" })),
          );
          if (!result.valid) {
            report.missingCases = result.missing;
            throw Object.assign(new Error("Selected test cases did not complete"), {
              code: "TEST",
            });
          }
        }
        report.stage = "compare";
        const marker = await controller.compare(scope, selected);
        signal?.throwIfAborted();
        if (onReady)
          await onReady({
            runId: scope.runId,
            scenario: name,
            exec: scope.exec,
            observe: scope.observe,
            signal,
          });
        signal?.throwIfAborted();
        report.completed.push(name);
        if (marker !== undefined) {
          receipt.marker = marker;
          if (selection.length === 1) report.marker = marker;
        }
      }
      report.stage = "complete";
    } catch (error) {
      report.error = signal?.aborted ? "INTERRUPTED" : safeCode(error, report.stage.toUpperCase());
      if (!signal?.aborted && report.error === "IMAGE") console.error(error.message);
      if (
        report.stage === "test" &&
        ["exec", "tap"].includes(error?.testPhase) &&
        typeof error?.testCase === "string" &&
        (Object.hasOwn(scenarios, error.testCase) ||
          sftpCases.some((name) => `sftp-${name}` === error?.testCase))
      ) {
        report.testFailure = {
          caseId: error.testCase,
          phase: error.testPhase,
        };
      }
    } finally {
      if (release) {
        try {
          await cleanup();
        } catch (error) {
          report.cleanup = { error: "CLEANUP", remaining: error?.remaining ?? [] };
          report.composeFile = scope.composeFile;
        } finally {
          release();
        }
      }
      if (scope && !report.cleanup.error) {
        try {
          rmSync(scope.directory, { force: true, recursive: true });
        } catch {
          report.cleanup = { error: "CLEANUP", remaining: [scope.directory] };
        }
      }
      if (signal?.aborted) report.error ??= "INTERRUPTED";
      if (!report.error && !report.cleanup.error) report.exitCode = 0;
    }
    return report;
  };
}

export async function runCli(
  args,
  { scenarios: names, run, announce = console.error, write = console.log },
) {
  const full = args[0] === "--full";
  const selected = full ? args.slice(1) : args;
  if (
    !selected.length ||
    new Set(selected).size !== selected.length ||
    selected.some((name) => !names.includes(name) || !Object.hasOwn(integrationCases, name)) ||
    (full && selected.length !== names.length)
  ) {
    const report = reportFor(selected);
    report.error = "SERVICES";
    write(JSON.stringify(report));
    return report.exitCode;
  }

  announce(
    JSON.stringify({
      mode: full ? "full" : "integration",
      selected: selected.map((name) => ({ scenario: name, cases: integrationCases[name] })),
      skipped: names.filter((name) => !selected.includes(name)),
    }),
  );
  const report = await run(selected, { expectedCases: integrationCases });
  write(JSON.stringify(report));
  return report.exitCode;
}

async function withInterrupts(callback) {
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    return await callback(abort.signal);
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

async function runWithSignal(selection, signal, options) {
  try {
    signal.throwIfAborted();
    const root = process.cwd();
    localSettings(root).requireRunnerUser();
    const engine = readEngine(root);
    const controller = createRuntime(root, engine, createEngineController(root), signal);
    const verificationId = process.env.SD_VERIFY_RUN;
    return await createRun({ root, engine, controller, signal, verificationId })(
      selection,
      options,
    );
  } catch (error) {
    if (!signal.aborted) console.error(error.message);
    return {
      ...reportFor(selection),
      error: signal.aborted ? "INTERRUPTED" : safeCode(error, "ENGINE"),
    };
  }
}

export function run(selection, { onReady } = {}) {
  return withInterrupts((signal) => runWithSignal(selection, signal, { onReady }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await withInterrupts((signal) =>
    runCli(process.argv.slice(2), {
      scenarios: Object.keys(scenarios),
      run: (selection, options) => runWithSignal(selection, signal, options),
    }),
  );
}
