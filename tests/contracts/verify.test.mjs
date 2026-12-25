import assert from "node:assert/strict";
import { test } from "node:test";
import {
  coverage,
  playwrightArgs,
  playwrightGrep,
  routeSelection,
  selectCases,
} from "../../scripts/check-selection.mjs";
import { playwrightCases, verify } from "../../scripts/verify.mjs";
import { fixture } from "../fixtures/verify.mjs";

await test("no green on missing suite or case", async () => {
  for (const fault of [
    "engine",
    "empty",
    "assertion",
    "cleanup",
    "preload",
    "link",
    "skip",
    "absent",
    "duplicate",
    "stale",
    "stale-dist",
    "changed-dist",
    "missing-receipt",
    "no-cases",
    "foreign-step",
    "foreign-run",
  ]) {
    const report = await verify(fixture(fault));
    assert.equal(report.exitCode, 1, fault);
    if (["stale", "preload", "stale-dist", "changed-dist"].includes(fault)) {
      assert.deepEqual(report.packageSteps, ["desktop", "package:dir"]);
    }
  }
  const complete = await verify(fixture());
  assert.equal(complete.exitCode, 0);
  assert.equal(complete.passed.includes("lifecycle"), true);
  assert.equal(complete.passed.includes("topology"), true);
  assert.equal(complete.passed.includes("plugin-qemu"), true);
  assert.equal(complete.passed.includes("ssh-parallel"), true);
  assert.deepEqual(complete.packageSteps, ["desktop", "package:dir", "artifact"]);
  assert.deepEqual(complete.missingScenarios, []);
  assert.deepEqual(complete.remainingResources, []);

  const cases = playwrightCases([
    {
      title: "investigation.spec.ts",
      suites: ["mouse", "keyboard"].map((title) => ({
        title,
        specs: [
          {
            file: "investigation.spec.ts",
            title: "read both targets",
            tests: [{ projectName: "desktop" }],
          },
        ],
      })),
    },
  ]);
  assert.deepEqual(
    cases.map(({ id }) => JSON.parse(id)[3]),
    ["mouse", "keyboard"],
  );
});

await test("verification routes only the explicit selection before starting work", () => {
  const calls = [];
  const cases = ["signed input (cached)", "cancelled input"];
  const desktop = "tests/e2e/studio.spec.ts";
  const unit = "tests/unit/policy.test.ts";
  const routes = {
    suites: ["unit", "desktop", "integration"],
    scenarios: ["ready-one", "ready-two"],
    isFile: (file) => [desktop, unit].includes(file),
    announce: (plan) => calls.push(["plan", plan]),
    full: (destination) => calls.push(["full", destination]),
    integration: (scenarios) => calls.push(["integration", scenarios]),
    target: (selection) => calls.push(["target", selection]),
  };
  for (const args of [
    [],
    ["local", "unit"],
    ["submit", "desktop", unit],
    ["local", "unit", unit, "--case"],
    ["integration", "unknown"],
    ["full", "unit"],
  ]) {
    assert.throws(() => routeSelection(args, routes));
  }
  assert.deepEqual(calls, []);
  routeSelection(["local", "unit", unit], routes);
  routeSelection(["submit", "desktop", desktop, "--case", cases[0]], routes);
  routeSelection(["integration", "ready-two"], routes);
  routeSelection(["full", "/private/package"], routes);

  assert.deepEqual(
    calls.filter(([type]) => type !== "plan"),
    [
      ["target", { suite: "unit", files: [unit], names: [] }],
      ["target", { suite: "desktop", files: [desktop], names: [cases[0]] }],
      ["integration", ["ready-two"]],
      ["full", "/private/package"],
    ],
  );
  assert.deepEqual(calls[4][1].skipped, ["ready-one"]);

  const { selected, skipped } = selectCases(cases, [cases[0]], (name) => name);
  assert.deepEqual(selected, [cases[0]]);
  assert.deepEqual(skipped, [cases[1]]);
  assert.throws(() => selectCases(cases, ["unknown"], (name) => name), /Missing or ambiguous/);
  assert.throws(() => selectCases([], [], (name) => name), /Missing or ambiguous/);
  assert.equal(coverage(selected, []).valid, false);
  assert.equal(coverage(selected, [{ id: cases[0], status: "skip" }]).valid, false);
  assert.equal(coverage(selected, [{ id: cases[0], status: "pass" }]).valid, true);
});

await test("Playwright selects concrete files and complete test titles", () => {
  const file = "tests/e2e/studio.spec.ts";
  const isFile = (path) => path === file;
  for (const args of [
    [],
    ["--output=foo.spec.ts"],
    [".spec.ts"],
    ["--output", file],
    ["tests/e2e/missing.spec.ts"],
  ])
    assert.throws(() => playwrightArgs(args, isFile), /Pass existing/);
  assert.deepEqual(playwrightArgs([file, "--grep", "save"], isFile), [
    "/tests/e2e/studio\\.spec\\.ts$",
    "--project=desktop",
    "--grep",
    "save",
  ]);
  const grep = new RegExp(
    playwrightGrep([
      JSON.stringify(["desktop", "studio.spec.ts", "studio.spec.ts", "drafts", "save"]),
    ]),
  );
  assert.equal(grep.test("desktop studio.spec.ts drafts save"), true);
  assert.equal(grep.test("desktop studio.spec.ts drafts save @smoke"), true);
  assert.equal(grep.test("desktop studio.spec.ts drafts cannot save"), false);
  assert.equal(grep.test("desktop studio.spec.ts cannot drafts save"), false);
});
