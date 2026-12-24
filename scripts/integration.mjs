import { budgets, coverage } from "./check-selection.mjs";
import { integrationCases } from "../tests/fixtures/verify-integration.mjs";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkEngine, createEngineController, readEngine } from "../tests/environment/control.mjs";
import { createRuntime, images } from "../tests/environment/runtime.mjs";
import { sftpCases } from "../tests/environment/sftp.mjs";
import { scenarios } from "../tests/environment/scenarios.mjs";
import { validateTopology } from "../tests/environment/topology.mjs";

function reportFor(selected) {
  return {
    runId: `sd-run-${randomUUID()}`,
    stage: "preflight",
    selected,
    completed: [],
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
        selection.length !== 1 ||
        !Object.hasOwn(scenarios, selection[0])
      ) {
        report.error = "SERVICES";
        return report;
      }

      await checkEngine(engine, controller, images);
      signal?.throwIfAborted();
      const directory = mkdtempSync("/tmp/server-debugger-run-");
      scope = { runId: report.runId, directory, composeFile: join(directory, "compose.json") };
      if (verificationId || expectedCases) {
        scope.testCases = [];
        report.verificationId = verificationId;
        report.testCases = scope.testCases;
      }
      report.stage = "config";
      scope.config = resolveCompose
        ? await resolveCompose(selection, scope.runId)
        : await controller.prepare(scope, selection);
      scope.exec = controller.exec?.bind(controller, scope);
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
      report.stage = "initial";
      await controller.verifyInitial(scope, selection);
      signal?.throwIfAborted();
      report.stage = "test";
      const completed = await controller.runTests(scope, selection);
      signal?.throwIfAborted();
      if (!Array.isArray(completed) || completed.length !== 1 || completed[0] !== selection[0]) {
        throw Object.assign(new Error("Selected test did not complete"), { code: "TEST" });
      }
      if (expectedCases) {
        const observed = scope.testCases.map((entry) => ({
          id: JSON.stringify(entry),
          status: "pass",
        }));
        const result = coverage(
          expectedCases.map((entry) => JSON.stringify(entry)),
          observed,
        );
        if (!result.valid) {
          report.missingCases = result.missing;
          throw Object.assign(new Error("Selected test cases did not complete"), { code: "TEST" });
        }
      }
      report.stage = "compare";
      const marker = await controller.compare(scope, selection);
      signal?.throwIfAborted();
      await onReady?.({
        runId: scope.runId,
        exec: scope.exec,
        ...(scope.probeClient && { probeClient: scope.probeClient }),
      });
      signal?.throwIfAborted();
      report.completed = completed;
      if (marker !== undefined) report.marker = marker;
      report.stage = "complete";
    } catch (error) {
      report.error = signal?.aborted ? "INTERRUPTED" : safeCode(error, report.stage.toUpperCase());
      if (
        report.stage === "test" &&
        ["exec", "tap"].includes(error?.testPhase) &&
        typeof error?.testCase === "string" &&
        (Object.hasOwn(scenarios, error.testCase) ||
          sftpCases.some((name) => `sftp-${name}` === error?.testCase)) &&
        Number.isSafeInteger(error?.elapsedMs) &&
        error.elapsedMs >= 0
      ) {
        report.testFailure = {
          caseId: error.testCase,
          phase: error.testPhase,
          elapsedMs: error.elapsedMs,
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
      budgetSeconds: full ? budgets.full : budgets.integration,
      selected: selected.map((name) => ({ scenario: name, cases: integrationCases[name] })),
      skipped: names.filter((name) => !selected.includes(name)),
    }),
  );
  let exitCode = 0;
  for (const name of selected) {
    const report = await run([name], { expectedCases: integrationCases[name] });
    write(JSON.stringify(report));
    exitCode = Math.max(exitCode, report.exitCode);
  }
  return exitCode;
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
    const engine = readEngine(root);
    const controller = createRuntime(root, engine, createEngineController(root), signal);
    const verificationId = process.env.SD_VERIFY_RUN;
    return await createRun({ root, engine, controller, signal, verificationId })(
      selection,
      options,
    );
  } catch (error) {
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
