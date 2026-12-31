import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  globSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { checkBuild } from "./build-outputs.mjs";
import {
  announceCodexCompatibility,
  codexSettings,
  integrationImages,
  localDirectory,
  localSettings,
  recordCodexCompatibility,
} from "./local-settings.mjs";
import {
  coverage,
  escapePattern,
  playwrightArgs,
  playwrightGrep,
  routeSelection,
  selectCases,
} from "./check-selection.mjs";

const suites = [
  "install",
  "build",
  "check",
  "codex",
  "codex-isolation",
  "codex-qemu",
  "unit",
  "contracts",
  "ui",
  "docs",
  "images",
  "integration",
  "ssh-parallel",
  "lifecycle",
  "topology",
  "plugin-qemu",
  "desktop",
  "package:dir",
  "artifact",
];
const packageSteps = suites.slice(-3);
const codexSteps = ["codex", "codex-isolation", "codex-qemu"];
const checkImages = {
  codex: "probe",
  "codex-isolation": "qemu",
  contracts: "topology",
  desktop: "desktop",
  topology: "topology",
  "plugin-qemu": "plugin-qemu",
};
export const caseSuites = [
  "unit",
  "ui",
  "codex-isolation",
  "contracts",
  "integration",
  "desktop",
  "artifact",
  "ssh-parallel",
  "codex-qemu",
  "lifecycle",
  "topology",
  "plugin-qemu",
  "docs",
];
export const mandatoryIntegration = [
  "environment",
  "ready-one",
  "ready-two",
  "ssh-trust",
  "ssh-exec",
  "paths",
  "pipeline",
  "plugin-stop",
  "sessions",
  "ssh-window",
];

export function checkPackage(directory, runId, buildDigest) {
  const app = join(directory, "resources/app");
  const manifest = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
  assert.equal(manifest.runId, runId);
  if (buildDigest) assert.equal(manifest.buildDigest, buildDigest);
  for (const entry of [
    "main/index.cjs",
    "preload/index.cjs",
    "renderer/index.html",
    "workers/index.cjs",
  ]) {
    const file = lstatSync(join(app, "dist", entry));
    assert(file.isFile() && file.size > 0, `Unavailable package entry: ${entry}`);
  }
}

export async function verify({ runId, expected, run, cleanup, confirmCodex }) {
  const report = {
    runId,
    exitCode: 1,
    passed: [],
    failed: [],
    caseCounts: {},
    packageSteps: [],
    missingScenarios: [],
    remainingResources: [],
    cleanupErrors: [],
  };
  try {
    for (const step of suites) {
      if (packageSteps.includes(step)) {
        if (report.failed.length) break;
        report.packageSteps.push(step);
      }
      try {
        const result = await run(step);
        if (result?.runId !== runId || result.step !== step)
          throw new Error("failed, missing or foreign receipt");
        if (caseSuites.includes(step)) {
          const required = expected[step] ?? result.expected;
          if (
            !Array.isArray(result.expected) ||
            !Array.isArray(result.cases) ||
            (expected[step] && JSON.stringify(expected[step]) !== JSON.stringify(result.expected))
          )
            throw new Error("missing or foreign case manifest");
          const { valid, missing } = coverage(required, result.cases);
          report.missingScenarios.push(...missing.map((id) => [step, id]));
          if (!valid) throw new Error("case coverage");
          report.caseCounts[step] = required.length;
        }
        if (result.exitCode !== 0) throw new Error("step failed");
        report.passed.push(step);
      } catch (error) {
        report.failed.push(step);
        console.error(`verify ${step}: ${error.message}`);
      }
    }
  } finally {
    try {
      const result = await cleanup(report.passed.length === suites.length);
      report.remainingResources = result.remaining;
      report.cleanupErrors = result.errors;
    } catch {
      report.cleanupErrors = ["verification cleanup did not finish"];
    }
  }
  if (
    confirmCodex &&
    codexSteps.every((step) => report.passed.includes(step)) &&
    !report.remainingResources.length &&
    !report.cleanupErrors.length
  ) {
    try {
      confirmCodex();
    } catch {
      report.cleanupErrors.push("could not record Codex compatibility");
    }
  }
  if (
    report.passed.length === suites.length &&
    !report.remainingResources.length &&
    !report.cleanupErrors.length
  )
    report.exitCode = 0;
  return report;
}

function command(program, args, { env = process.env, capture = false } = {}) {
  const result = spawnSync(program, args, {
    env,
    encoding: "utf8",
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return { exitCode: result.status ?? 1, stdout: result.stdout };
}

function hostCommand(program, args, { env, signal, capture = false, signalGroup = true }) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      env,
      detached: true,
      stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
    });
    let stdout = "";
    const abort = () => {
      if (!child.pid) return;
      try {
        process.kill(signalGroup ? -child.pid : child.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") console.error("Could not signal verification controller");
      }
    };
    child.stdout?.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", reject);
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      resolve({ exitCode: signal.aborted ? 1 : (code ?? 1), stdout });
    });
  });
}

function collect(program, args) {
  const result = command(program, args, { capture: true });
  if (result.exitCode !== 0) throw new Error(`Collection failed: ${program}`);
  return JSON.parse(result.stdout);
}

const id = (...parts) => JSON.stringify(parts);
const relativeFile = (file) => file.replace(/^\/workspace\//, "");
function checkFiles(required, actual) {
  const files = new Set(actual);
  if (
    !required.length ||
    files.size !== required.length ||
    required.some((file) => !files.has(file))
  )
    throw new Error("Collected test files differ from the source suite");
}
const nodeContracts = () =>
  readdirSync("tests/contracts")
    .filter((name) => name.endsWith(".test.mjs"))
    .map((name) => `tests/contracts/${name}`);

export function playwrightCases(suites = [], parents = []) {
  return suites.flatMap((suite) => {
    const titles = [...parents, suite.title];
    return [
      ...(suite.specs ?? []).flatMap((spec) =>
        spec.tests.map((test) => ({
          id: id(test.projectName, spec.file, ...titles, spec.title),
          status:
            test.status === "expected" &&
            test.expectedStatus === "passed" &&
            test.results.length === 1 &&
            test.results[0].status === "passed"
              ? "pass"
              : "fail",
        })),
      ),
      ...playwrightCases(suite.suites, titles),
    ];
  });
}

function runContainer(step, target) {
  const { SD_OUT: output, SD_VERIFY_RUN: runId } = process.env;
  if ((!runId && !target) || !output || !existsSync("/.dockerenv"))
    throw new Error("Expected verify runner");
  const run = (...args) => command("pnpm", args);
  let report;
  function planCases(available, nameOf) {
    if (!target) return available;
    const { selected, skipped } = selectCases(available, target.names, nameOf);
    console.log(JSON.stringify({ step, selected, skipped }));
    return selected;
  }
  const pattern = target?.names.map(escapePattern).join("|");
  if (["unit", "ui", "codex-isolation"].includes(step)) {
    if (step === "unit" && target && run("build:plugin-sandbox").exitCode !== 0) return 1;
    const list = (...options) =>
      collect("pnpm", [
        "exec",
        "vitest",
        "list",
        "--project",
        step,
        "--no-staticParse",
        ...(target?.files ?? []),
        ...options,
        // A value after --json is interpreted as an output path.
        "--json",
      ]).map((test) => id(step, relativeFile(test.file), test.name));
    const listed = list();
    const files =
      target?.files ??
      globSync(
        step === "ui"
          ? "tests/ui/**/*.test.tsx"
          : step === "codex-isolation"
            ? "tests/contracts/codex-isolation.test.ts"
            : ["tests/unit/**/*.test.ts", "tests/contracts/**/*.test.ts"],
      ).filter((file) => step !== "unit" || file !== "tests/contracts/codex-isolation.test.ts");
    checkFiles(
      files,
      listed.map((entry) => JSON.parse(entry)[1]),
    );
    const expected = planCases(listed, (entry) => JSON.parse(entry)[2]);
    const filter = pattern ? ["--testNamePattern", `^(?:${pattern.replaceAll(" > ", " ")})$`] : [];
    if (filter.length) {
      const filtered = list(...filter).map((id) => ({ id, status: "pass" }));
      if (!coverage(expected, filtered).valid)
        throw new Error("Vitest filter differs from the selected cases");
    }
    const file = join(output, `${step}-vitest.json`);
    const args = ["exec", "vitest", "run", "--project", step];
    const { exitCode } = run(
      ...args,
      ...(target?.files ?? []),
      ...filter,
      ...(step === "unit" ? ["--maxWorkers=1"] : []),
      "--reporter=json",
      `--outputFile=${file}`,
    );
    const results = JSON.parse(readFileSync(file, "utf8")).testResults;
    const cases = results.flatMap((suite) =>
      suite.assertionResults
        .filter(
          (test) =>
            !pattern ||
            !["pending", "skipped"].includes(test.status) ||
            expected.includes(
              id(step, relativeFile(suite.name), [...test.ancestorTitles, test.title].join(" > ")),
            ),
        )
        .map((test) => ({
          id: id(step, relativeFile(suite.name), [...test.ancestorTitles, test.title].join(" > ")),
          status: test.status === "passed" ? "pass" : "fail",
        })),
    );
    report = { exitCode, expected, cases };
  } else if (step === "desktop" || step === "artifact") {
    const baseArgs = target?.files ?? [
      "--full-suite",
      step === "desktop" ? "--project=desktop" : "tests/e2e/artifact.spec.ts",
    ];
    const list = (...options) =>
      collect("pnpm", [
        "exec",
        "playwright",
        "test",
        ...playwrightArgs([...baseArgs, ...options]),
        "--list",
        "--reporter=json",
      ]);
    const available = playwrightCases(list().suites).map((test) => test.id);
    const expected = planCases(available, (entry) => JSON.parse(entry).at(-1));
    const files = (target?.files ?? globSync("tests/e2e/**/*.spec.ts"))
      .map((file) => file.slice("tests/e2e/".length))
      .filter(
        (file) =>
          file !== "ssh-window.spec.ts" && (file === "artifact.spec.ts") === (step === "artifact"),
      );
    checkFiles(
      files,
      available.map((test) => JSON.parse(test)[1]),
    );
    const filter = pattern ? ["--grep", playwrightGrep(expected)] : [];
    if (filter.length) {
      const listed = playwrightCases(list(...filter).suites).map(({ id }) => ({
        id,
        status: "pass",
      }));
      if (!coverage(expected, listed).valid)
        throw new Error("Playwright filter differs from the selected cases");
    }
    const file = join(output, `${step}-playwright.json`);
    if (step === "desktop" && target && run("build").exitCode !== 0) return 1;
    const result = command(
      "pnpm",
      ["exec", "node", "scripts/test-e2e.mjs", ...baseArgs, ...filter, "--reporter=json"],
      {
        capture: true,
        env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: file },
      },
    );
    const results = JSON.parse(readFileSync(file, "utf8"));
    const cases = playwrightCases(results.suites);
    if (step === "artifact" && target && result.exitCode)
      console.error(JSON.stringify(results.suites).slice(-4500));
    report = { exitCode: result.exitCode, expected, cases };
  } else if (["contracts", "docs", "topology"].includes(step)) {
    const allFiles = nodeContracts();
    const files =
      target?.files ??
      allFiles.filter((file) => {
        const suite = ["docs", "topology"].find(
          (name) => file === `tests/contracts/${name}.test.mjs`,
        );
        return step === (suite ?? "contracts");
      });
    const registry = JSON.parse(readFileSync("tests/fixtures/verify-contracts.json", "utf8"));
    if (!target)
      checkFiles(
        allFiles,
        registry.map((entry) => JSON.parse(entry)[0]),
      );
    const available = registry.filter((entry) => files.includes(JSON.parse(entry)[0]));
    const expected = planCases(available, (entry) => JSON.parse(entry)[1]);
    checkFiles(
      files,
      available.map((test) => JSON.parse(test)[0]),
    );
    if (target && files.includes("tests/contracts/outputs.test.mjs") && run("build").exitCode !== 0)
      return 1;
    const result = command(
      process.execPath,
      [
        "--test",
        ...(pattern ? [`--test-name-pattern=^(?:${pattern})$`] : []),
        "--test-reporter=./tests/fixtures/verify-reporter.mjs",
        ...files,
      ],
      { capture: true },
    );
    const cases = JSON.parse(result.stdout).filter(
      (test) => !pattern || test.status !== "skip" || expected.includes(test.id),
    );
    report = { exitCode: result.exitCode, expected, cases };
  } else if (step === "plugin-qemu") {
    const result = command("sh", ["docker/plugin-qemu/plugin-qemu.sh"], { capture: true });
    console.log(result.stdout);
    const expected = ["T26_GUEST_RESULT=0"];
    const cases = result.stdout
      .split(/\r?\n/)
      .filter((line) => /^T26_GUEST_RESULT=/.test(line))
      .map((id) => ({ id, status: "pass" }));
    report = { exitCode: result.exitCode, expected, cases };
  } else if (step === "install") {
    report = run(
      "install",
      "--offline",
      "--frozen-lockfile",
      "--ignore-scripts",
      "--store-dir=/home/node/tmp",
    );
  } else {
    report = run(step === "codex" ? "check:codex" : step);
  }
  if (caseSuites.includes(step)) {
    const { valid, missing } = coverage(report.expected, report.cases);
    if (!valid) {
      report.exitCode = 1;
      console.error(
        JSON.stringify({
          step,
          expected: report.expected.length,
          distinct: new Set(report.expected).size,
          observed: report.cases.length,
          missing,
          ...(target && {
            unexpected: report.cases.filter(({ id }) => !report.expected.includes(id)),
          }),
        }),
      );
    }
  }
  if (target) {
    console.log(JSON.stringify({ step, exitCode: report.exitCode, cases: report.cases }));
    return report.exitCode;
  }
  writeFileSync(join(output, `${step}.json`), JSON.stringify({ ...report, runId, step }), {
    flag: "wx",
  });
  return report.exitCode;
}

async function runHost(destination) {
  const settings = localSettings();
  settings.requireRunnerUser();
  const { version } = await codexSettings(settings);
  const { integrationCases } = await import("../tests/fixtures/verify-integration.mjs");
  const { dockerInputs, readWorkspaceInput, workspaceMounts } =
    await import("../tests/environment/inputs.mjs");
  const { cleanupRun } = await import("../tests/environment/cleanup.mjs");
  const { createEngineController } = await import("../tests/environment/control.mjs");
  const { validateTopology } = await import("../tests/environment/topology.mjs");
  const runId = randomUUID();
  const hostTests = {
    "codex-qemu": ["scripts/codex-qemu.mjs"],
    "ssh-parallel": ["scripts/ssh-parallel.mjs"],
    lifecycle: ["scripts/lifecycle.mjs"],
  };
  const expected = {
    "codex-qemu": ["T30_GUEST_RESULT=0"],
    "ssh-parallel": [
      "parallel ready-one runs isolate files across cleanup",
      "observation failure cleans only its run and preserves inputs",
    ],
    lifecycle: [
      "lifecycle keeps concurrent runs independent and cleans successful and negative runs",
      "source edits are visible with the prepared images, but a changed lockfile is rejected",
    ],
    integration: mandatoryIntegration.flatMap((scenario) => [
      scenario,
      ...integrationCases[scenario].map((test) => id(scenario, ...test)),
    ]),
  };
  if (destination && (!destination.startsWith("/") || existsSync(destination)))
    throw new Error("Pass a new absolute package destination");
  if (destination) {
    const parent = lstatSync(resolve(destination, ".."));
    if (!parent.isDirectory() || parent.uid !== process.getuid() || parent.mode & 0o077)
      throw new Error("Package destination parent must be private");
  }
  const directory = localDirectory();
  announceCodexCompatibility(directory, version);
  const root = mkdtempSync(join(directory, "server-debugger-verify-"));
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const output = join(root, "out");
    const home = join(root, "home");
    mkdirSync(output, { mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    const env = {
      HOME: home,
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      TMPDIR: root,
      CODEX_VERSION: version,
    };
    const invoke = (program, args, options = {}) =>
      hostCommand(program, args, { env, signal: interrupt.signal, ...options });
    const qemuImage = `server-debugger-codex:verify-${runId}`;
    function snapshot() {
      const hash = createHash("sha256");
      const add = (path, bytes) => hash.update(JSON.stringify([path, bytes.length])).update(bytes);
      workspaceMounts(process.cwd(), add);
      const docs = command(
        "git",
        [
          "ls-files",
          "-z",
          "--cached",
          "--others",
          "--exclude-standard",
          "--",
          "README.md",
          "AGENTS.md",
          "problems.md",
          ":(glob)docs/**/*.md",
          ":(glob).agents/**/*.md",
          "mockups",
          "Makefile",
          ".env.example",
        ],
        { env, capture: true },
      );
      if (docs.exitCode !== 0) throw new Error("Could not list verification inputs");
      for (const path of docs.stdout.split("\0").filter(Boolean))
        add(path, readWorkspaceInput(path));
      for (const path of dockerInputs) add(path, readWorkspaceInput(path));
      return hash.digest("hex");
    }
    let original;
    let buildDigest;
    const remaining = new Set();
    const cleanupErrors = [];
    const recover = [];
    const report = await verify({
      runId,
      expected,
      confirmCodex() {
        if (!interrupt.signal.aborted && snapshot() === original)
          recordCodexCompatibility(directory, version);
      },
      async run(step) {
        console.log(`verify ${step}`);
        original ??= snapshot();
        if (snapshot() !== original) throw new Error("Verification inputs changed");
        if (step === "images") {
          const result = await invoke("make", ["check-images"]);
          return { ...result, runId, step };
        }
        if (Object.hasOwn(hostTests, step)) {
          const result = await invoke(process.execPath, hostTests[step], {
            env: { ...env, SD_VERIFY_RUN: runId },
            capture: true,
            signalGroup: step === "codex-qemu",
          });
          if (result.exitCode !== 0) console.error(result.stdout);
          const names =
            step === "codex-qemu"
              ? result.stdout.split(/\r?\n/).filter((line) => /^T30_GUEST_RESULT=/.test(line))
              : [...result.stdout.matchAll(/^ok \d+ - (.+)$/gm)].map((match) => match[1]);
          return {
            runId,
            step,
            exitCode: result.exitCode,
            expected: expected[step],
            cases: names.map((id) => ({ id, status: "pass" })),
          };
        }
        if (step === "integration") {
          const result = await invoke(
            process.execPath,
            ["scripts/integration.mjs", "--full", ...mandatoryIntegration],
            {
              env: { ...env, SD_VERIFY_RUN: runId },
              capture: true,
            },
          );
          const lines = result.stdout.trim().split("\n").filter(Boolean);
          const entry = lines.length === 1 ? JSON.parse(lines[0]) : null;
          const owned =
            entry?.verificationId === runId &&
            /^sd-run-[a-f0-9-]{36}$/.test(entry.runId) &&
            JSON.stringify(entry.selected) === JSON.stringify(mandatoryIntegration);
          const valid =
            owned &&
            JSON.stringify(entry.completed) === JSON.stringify(mandatoryIntegration) &&
            JSON.stringify(entry.scenarios.map(({ name }) => name)) ===
              JSON.stringify(mandatoryIntegration) &&
            entry.stage === "complete" &&
            entry.exitCode === 0 &&
            entry.error === null &&
            entry.cleanup.error === null &&
            entry.cleanup.remaining.length === 0;
          if (!valid) {
            console.error(
              JSON.stringify({
                selected: entry?.selected,
                stage: entry?.stage,
                error: entry?.error,
                cleanup: entry?.cleanup,
              }),
            );
          }
          if (entry?.cleanup?.error) {
            cleanupErrors.push(`integration cleanup: ${entry.runId}`);
            if (owned && entry.composeFile) recover.push(entry);
            else for (const resource of entry.cleanup.remaining) remaining.add(resource);
          }
          const status = valid ? "pass" : "fail";
          const cases = (entry?.scenarios ?? []).flatMap(({ name, testCases }) => [
            { id: name, status },
            ...testCases.map((test) => ({ id: id(name, ...test), status })),
          ]);
          return {
            runId,
            step,
            expected: expected.integration,
            cases,
            exitCode: result.exitCode,
          };
        }
        const desktop = packageSteps.includes(step);
        if (step === "package:dir" && checkBuild(output, runId).digest !== buildDigest)
          throw new Error("Build differs from the tested outputs");
        const image = checkImages[desktop ? "desktop" : step] ?? "";
        const artifactOutput = join(root, "artifact");
        if (step === "artifact") mkdirSync(artifactOutput, { mode: 0o700 });
        const current = step === "artifact" ? artifactOutput : output;
        const result = await invoke(
          "make",
          [
            "check",
            `CHECK_IMAGE=${image}`,
            `CHECK_OUTPUT=${current}`,
            `CHECK_VERIFY_ID=${runId}`,
            `CHECK_COMMAND=SD_VERIFY_RUN=${runId} node scripts/verify.mjs --container ${step}`,
            ...(desktop ? ["CHECK_DESKTOP=1"] : []),
            ...(step === "contracts" || step === "docs" ? ["CHECK_DOCS=1"] : []),
            ...(step === "artifact" ? [`CHECK_ARTIFACT=${join(output, "package")}`] : []),
          ],
          { env },
        );
        const file = join(current, `${step}.json`);
        const evidence = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
        if (step === "build" && result.exitCode === 0)
          buildDigest = checkBuild(output, runId).digest;
        if (step === "package:dir" && result.exitCode === 0)
          checkPackage(join(output, "package"), runId, buildDigest);
        return { ...evidence, exitCode: result.exitCode || evidence.exitCode };
      },
      async cleanup(complete) {
        try {
          for (const entry of recover) {
            try {
              const { composeFile, runId, selected } = entry;
              if (
                !/^\/tmp\/server-debugger-run-[a-zA-Z0-9]{6}\/compose\.json$/.test(composeFile) ||
                !lstatSync(composeFile).isFile() ||
                !lstatSync(resolve(composeFile, "..")).isDirectory()
              )
                throw new Error("Invalid recovery configuration");
              const directory = resolve(composeFile, "..");
              const config = JSON.parse(readFileSync(composeFile, "utf8"));
              validateTopology(config, selected, join(directory, "workspace"));
              await cleanupRun({
                composeFile,
                runId,
                config,
                docker: createEngineController(process.cwd()).docker,
              });
              rmSync(directory, { recursive: true });
            } catch (error) {
              for (const resource of error.remaining ?? entry.cleanup.remaining)
                remaining.add(resource);
              remaining.add(entry.composeFile);
            }
          }
          const docker = (...args) => {
            return command("/usr/bin/docker", ["--host=unix:///var/run/docker.sock", ...args], {
              env,
              capture: true,
            });
          };
          function inventory(...args) {
            const result = docker(...args);
            if (result.exitCode) cleanupErrors.push(`could not list ${args[0]}`);
            return result.stdout.trim().split("\n").filter(Boolean);
          }
          const filter = ["ps", "-aq", "--filter", `label=server-debugger.verify=${runId}`];
          const containers = inventory(...filter);
          if (containers.length && !interrupt.signal.aborted)
            cleanupErrors.push("runner required recovery");
          for (const container of containers) {
            if (/^[a-f0-9]{12,64}$/.test(container)) docker("rm", "-f", container);
          }
          for (const container of inventory(...filter)) remaining.add(container);
          const imageFilter = ["image", "ls", "-q", qemuImage];
          if (inventory(...imageFilter).length) {
            if (!interrupt.signal.aborted) cleanupErrors.push("QEMU image required recovery");
            docker("image", "rm", qemuImage);
          }
          if (inventory(...imageFilter).length) remaining.add(qemuImage);
          if (interrupt.signal.aborted) cleanupErrors.push("verification interrupted");
          if (complete && snapshot() !== original)
            cleanupErrors.push("verification inputs changed");
          if (complete && destination && !remaining.size && !cleanupErrors.length)
            renameSync(join(output, "package"), destination);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
        if (existsSync(root)) remaining.add(root);
        return { remaining: [...remaining], errors: cleanupErrors };
      },
    });
    console.log(JSON.stringify(report));
    return report.exitCode;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    rmSync(root, { recursive: true, force: true });
  }
}

async function runArtifact(target, payload) {
  const settings = localSettings();
  settings.requireRunnerUser();
  const { version } = await codexSettings(settings);
  const runId = randomUUID();
  const root = mkdtempSync(join(localDirectory(), "project-artifact-"));
  const output = join(root, "out");
  const results = join(root, "results");
  const project = target.names.includes("checks project diagnostics from source and package");
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const runner = integrationImages(settings.tag)[0];
  const run = async (directory, script, ...options) =>
    (
      await hostCommand(
        "make",
        [
          "check",
          "CHECK_IMAGE=desktop",
          "CHECK_DESKTOP=1",
          "CHECK_OUTPUT=" + directory,
          ...(project ? ["RUNNER_IMAGE=" + runner] : []),
          "CHECK_COMMAND=export SD_OUT=/home/node/out SD_VERIFY_RUN=" + runId + "; " + script,
          ...options,
        ],
        { env: process.env, signal: interrupt.signal },
      )
    ).exitCode;
  const test = "node scripts/verify.mjs --target " + payload;
  try {
    mkdirSync(output, { mode: 0o700 });
    mkdirSync(results, { mode: 0o700 });
    const extra = project
      ? "pnpm exec vite build --configLoader native --mode project-test && node scripts/build-outputs.mjs && node scripts/verify.mjs --preliminary " +
        version +
        " && "
      : "";
    if (await run(output, "pnpm build && " + extra + "pnpm package:dir")) return 1;
    const pkg = join(output, "package");
    checkPackage(pkg, runId, checkBuild(output, runId).digest);
    if (project) {
      const receipt = readFileSync(join(output, "dist/main/preliminary.json"));
      if (await run(results, "SD_PROJECT_CASE=missing " + test, "CHECK_ARTIFACT=" + pkg)) return 1;
      writeFileSync(join(pkg, "resources/app/dist/main/preliminary.json"), receipt, { flag: "wx" });
      const { readWorkspaceInput } = await import("../tests/environment/inputs.mjs");
      writeFileSync(
        join(pkg, "hostname.json"),
        readWorkspaceInput("plugins/hostname/plugin.json"),
        {
          flag: "wx",
        },
      );
      if (await run(output, "SD_PROJECT_CASE=source " + test)) return 1;
    }
    return await run(
      results,
      (project ? "SD_PROJECT_CASE=package " : "") + test,
      "CHECK_ARTIFACT=" + pkg,
    );
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    rmSync(root, { recursive: true, force: true });
    assert(!existsSync(root));
    console.log("Removed test package and preliminary evidence", runId);
  }
}

async function preliminary(version) {
  const { binaryDigest, readCodexVersion } = await import("../src/host/codex/version.ts");
  const binary = "/usr/lib/server-debugger/codex";
  assert(existsSync("/.dockerenv") && process.platform === "linux" && process.arch === "x64");
  assert.equal(await readCodexVersion(binary), version);
  const receipt = {
    runId: process.env.SD_VERIFY_RUN,
    version,
    sha256: await binaryDigest(binary),
    platform: "linux/amd64",
    policy: "project-v1",
  };
  console.log("Preliminary only", receipt);
  writeFileSync(join(process.env.SD_OUT, "dist/main/preliminary.json"), JSON.stringify(receipt), {
    flag: "wx",
    mode: 0o600,
  });
}

function runTargetHost(target) {
  const { suite, files } = target;
  const image = checkImages[suite] ?? "";
  // Keep file names and case titles out of the Make and shell command syntax.
  const payload = Buffer.from(JSON.stringify(target)).toString("base64");
  if (suite === "artifact") return runArtifact(target, payload);
  return command("make", [
    "check",
    `CHECK_IMAGE=${image}`,
    `CHECK_COMMAND=node scripts/verify.mjs --target ${payload}`,
    ...(suite === "desktop" ? ["CHECK_DESKTOP=1"] : []),
    ...(files.includes("tests/contracts/docs.test.mjs") ? ["CHECK_DOCS=1"] : []),
  ]).exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === "--preliminary") await preliminary(args[1]);
    else if (args[0] === "--container") process.exitCode = runContainer(args[1]);
    else if (args[0] === "--target") {
      const target = JSON.parse(Buffer.from(args[1], "base64").toString("utf8"));
      process.exitCode = runContainer(target.suite, target);
    } else {
      const { scenarios } = await import("../tests/environment/scenarios.mjs");
      process.exitCode = await routeSelection(args, {
        suites,
        scenarios: Object.keys(scenarios),
        announce: (plan) => console.error(JSON.stringify(plan)),
        full: runHost,
        integration: (names) =>
          command(process.execPath, ["scripts/integration.mjs", ...names]).exitCode,
        target: runTargetHost,
      });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
