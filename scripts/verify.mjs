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
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { checkBuild } from "./build-outputs.mjs";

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
  "lifecycle",
  "ssh-parallel",
  "parallel",
  "desktop",
  "package:dir",
  "artifact",
];
const packageSteps = suites.slice(-3);
export const caseSuites = [
  "unit",
  "ui",
  "codex-isolation",
  "contracts",
  "integration",
  "desktop",
  "artifact",
  "lifecycle",
  "ssh-parallel",
  "parallel",
  "codex-qemu",
];
export const mandatoryIntegration = [
  "environment",
  "ready-one",
  "ready-two",
  "ssh-trust",
  "ssh-exec",
  "paths",
  "sftp",
  "pipeline",
  "tunnel",
  "db-postgres",
  "db-mysql",
  "db-mariadb",
  "db-pair",
  "db-clickhouse",
  "db-locks",
  "plugin-stop",
  "sessions",
  "reopen",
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

export async function verify({ runId, expected, run, cleanup }) {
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
    report.passed.length === suites.length &&
    !report.remainingResources.length &&
    !report.cleanupErrors.length
  )
    report.exitCode = 0;
  return report;
}

function coverage(expected, cases) {
  const passed = new Set(cases.filter(({ status }) => status === "pass").map(({ id }) => id));
  const missing = expected.filter((id) => !passed.has(id));
  const valid =
    expected.length > 0 &&
    !missing.length &&
    cases.length === expected.length &&
    passed.size === expected.length &&
    new Set(expected).size === expected.length;
  return { valid, missing };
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

function runContainer(step) {
  const { SD_OUT: output, SD_VERIFY_RUN: runId } = process.env;
  if (!runId || !output || !existsSync("/.dockerenv")) throw new Error("Expected verify runner");
  const run = (...args) => command("pnpm", args);
  let report;
  if (["unit", "ui", "codex-isolation"].includes(step)) {
    const listed = collect("pnpm", [
      "exec",
      "vitest",
      "list",
      "--project",
      step,
      "--no-staticParse",
      "--json",
    ]);
    const files = globSync(
      step === "ui"
        ? "tests/ui/**/*.test.tsx"
        : step === "codex-isolation"
          ? "tests/contracts/codex-isolation.test.ts"
          : ["tests/unit/**/*.test.ts", "tests/contracts/**/*.test.ts"],
    ).filter((file) => step !== "unit" || file !== "tests/contracts/codex-isolation.test.ts");
    checkFiles(
      files,
      listed.map((test) => relativeFile(test.file)),
    );
    const expected = listed.map((test) => id(step, relativeFile(test.file), test.name));
    const file = join(output, `${step}-vitest.json`);
    const args =
      step === "codex-isolation" ? ["exec", "vitest", "run", "--project", step] : [`test:${step}`];
    const { exitCode } = run(
      ...args,
      ...(step === "unit" ? ["--maxWorkers=1"] : []),
      "--reporter=json",
      `--outputFile=${file}`,
    );
    const results = JSON.parse(readFileSync(file, "utf8")).testResults;
    const cases = results.flatMap((suite) =>
      suite.assertionResults.map((test) => ({
        id: id(step, relativeFile(suite.name), [...test.ancestorTitles, test.title].join(" > ")),
        status: test.status === "passed" ? "pass" : "fail",
      })),
    );
    report = { exitCode, expected, cases };
  } else if (step === "desktop" || step === "artifact") {
    const selection = step === "desktop" ? "--project=desktop" : "tests/e2e/artifact.spec.ts";
    const list = collect("pnpm", [
      "exec",
      "playwright",
      "test",
      selection,
      "--list",
      "--reporter=json",
    ]);
    const expected = playwrightCases(list.suites).map((test) => test.id);
    const files = globSync("tests/e2e/**/*.spec.ts")
      .map((file) => file.slice("tests/e2e/".length))
      .filter((file) => (file === "artifact.spec.ts") === (step === "artifact"));
    checkFiles(
      files,
      expected.map((test) => JSON.parse(test)[1]),
    );
    const file = join(output, `${step}-playwright.json`);
    const result = command("pnpm", ["test:e2e", selection, "--reporter=json"], {
      capture: true,
      env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: file },
    });
    const results = JSON.parse(readFileSync(file, "utf8"));
    const cases = playwrightCases(results.suites);
    if (step === "artifact" && result.exitCode === 0) {
      const observations = results.suites.flatMap((suite) =>
        suite.specs.flatMap((spec) =>
          spec.tests.flatMap((test) =>
            test.results.flatMap((result) =>
              result.attachments.filter((item) => item.name === "startup-observations"),
            ),
          ),
        ),
      );
      if (observations.length !== 1) throw new Error("Missing artifact observations");
      console.log(
        JSON.stringify({
          startup: JSON.parse(Buffer.from(observations[0].body, "base64").toString("utf8")),
        }),
      );
    }
    report = { exitCode: result.exitCode, expected, cases };
  } else if (step === "contracts") {
    const files = nodeContracts();
    const expected = JSON.parse(readFileSync("tests/fixtures/verify-contracts.json", "utf8"));
    checkFiles(
      files,
      expected.map((test) => JSON.parse(test)[0]),
    );
    const result = command(
      process.execPath,
      ["--test", "--test-reporter=./tests/fixtures/verify-reporter.mjs", ...files],
      { capture: true },
    );
    const cases = JSON.parse(result.stdout);
    report = { exitCode: result.exitCode, expected, cases };
  } else if (step === "docs") {
    report = command(process.execPath, ["--test", "tests/contracts/docs.test.mjs"]);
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
        }),
      );
    }
  }
  writeFileSync(join(output, `${step}.json`), JSON.stringify({ ...report, runId, step }), {
    flag: "wx",
  });
  return report.exitCode;
}

async function runHost() {
  const { integrationCases } = await import("../tests/fixtures/verify-integration.mjs");
  const { readWorkspaceInput, workspaceMounts } = await import("../tests/environment/inputs.mjs");
  const { cleanupRun } = await import("../tests/environment/cleanup.mjs");
  const { createEngineController } = await import("../tests/environment/control.mjs");
  const { validateTopology } = await import("../tests/environment/topology.mjs");
  const runId = randomUUID();
  const hostTests = {
    "codex-qemu": ["scripts/codex-qemu.mjs"],
    lifecycle: ["scripts/lifecycle.mjs"],
    "ssh-parallel": ["scripts/ssh-parallel.mjs"],
    parallel: ["--test", "--test-reporter=tap", "tests/contracts/parallel.test.mjs"],
  };
  const expected = {
    "codex-qemu": ["T30_GUEST_RESULT=0"],
    lifecycle: [
      "source edits are visible with the prepared images, but a changed lockfile is rejected",
      "lifecycle keeps concurrent runs independent and cleans successful and negative runs",
    ],
    "ssh-parallel": ["parallel ready-one runs isolate files across cleanup"],
    parallel: ["parallel acceptance keeps independent files and SQL rows through cleanup"],
    integration: mandatoryIntegration.flatMap((scenario) => [
      scenario,
      ...integrationCases[scenario].map((test) => id(scenario, ...test)),
    ]),
  };
  const destination = process.argv[2];
  if (destination && (!destination.startsWith("/") || existsSync(destination)))
    throw new Error("Pass a new absolute package destination");
  if (destination) {
    const parent = lstatSync(resolve(destination, ".."));
    if (!parent.isDirectory() || parent.uid !== process.getuid() || parent.mode & 0o077)
      throw new Error("Package destination parent must be private");
  }
  const root = mkdtempSync(join(tmpdir(), "server-debugger-verify-"));
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const output = join(root, "out");
    const home = join(root, "home");
    mkdirSync(output, { mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    const env = { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: root };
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
          ":(glob)docs/**/*.md",
          ":(glob).agents/**/*.md",
          "mockups",
          "Makefile",
          "tests/environment/sshd_config",
        ],
        { env, capture: true },
      );
      if (docs.exitCode !== 0) throw new Error("Could not list verification inputs");
      for (const path of docs.stdout.split("\0").filter(Boolean))
        add(path, readWorkspaceInput(path));
      return hash.digest("hex");
    }
    let original;
    let buildDigest;
    const uid = process.getuid();
    const gid = process.getgid();
    const remaining = new Set();
    const cleanupErrors = [];
    const recover = [];
    const report = await verify({
      runId,
      expected,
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
            signalGroup: step === "codex-qemu" || step === "parallel",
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
          const args = process.env.npm_execpath
            ? [process.env.npm_execpath, "--silent", "test:integration"]
            : ["scripts/integration.mjs"];
          const result = await invoke(process.execPath, args, {
            env: { ...env, SD_VERIFY_RUN: runId },
            capture: true,
          });
          const seen = new Set();
          const cases = result.stdout
            .trim()
            .split("\n")
            .filter(Boolean)
            .flatMap((line) => {
              const entry = JSON.parse(line);
              const [selected] = entry.selected;
              const valid =
                entry.verificationId === runId &&
                !seen.has(entry.runId) &&
                /^sd-run-[a-f0-9-]{36}$/.test(entry.runId) &&
                entry.selected.length === 1 &&
                entry.completed.length === 1 &&
                entry.completed[0] === selected &&
                entry.stage === "complete" &&
                entry.exitCode === 0 &&
                entry.error === null &&
                entry.cleanup.error === null &&
                entry.cleanup.remaining.length === 0;
              seen.add(entry.runId);
              if (!valid)
                console.error(
                  JSON.stringify({
                    scenario: selected,
                    stage: entry.stage,
                    error: entry.error,
                    cleanup: entry.cleanup,
                  }),
                );
              if (entry.cleanup?.error) {
                cleanupErrors.push(`integration cleanup: ${selected}`);
                if (entry.verificationId === runId && entry.composeFile) recover.push(entry);
                else for (const resource of entry.cleanup.remaining) remaining.add(resource);
              }
              const status = valid ? "pass" : "fail";
              return [
                { id: selected, status },
                ...(entry.testCases ?? []).map((test) => ({ id: id(selected, ...test), status })),
              ];
            });
          return { runId, step, expected: expected.integration, cases, exitCode: result.exitCode };
        }
        const desktop = packageSteps.includes(step);
        if (step === "package:dir" && checkBuild(output, runId).digest !== buildDigest)
          throw new Error("Build differs from the tested outputs");
        const image =
          step === "codex"
            ? "server-debugger-codex:probe"
            : step === "codex-isolation"
              ? "server-debugger-codex:qemu-t30"
              : `server-debugger-${desktop ? "desktop" : step === "contracts" ? "topology" : "runner"}:${uid}-${gid}`;
        const artifactOutput = join(root, "artifact");
        if (step === "artifact") mkdirSync(artifactOutput, { mode: 0o700 });
        const current = step === "artifact" ? artifactOutput : output;
        const result = await invoke(
          "make",
          [
            "check",
            `RUNNER_IMAGE=${image}`,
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
          const docker = (...args) =>
            command("/usr/bin/docker", ["--host=unix:///var/run/docker.sock", ...args], {
              env,
              capture: true,
            });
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode =
    process.argv[2] === "--container" ? runContainer(process.argv[3]) : await runHost();
}
