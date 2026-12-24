import { existsSync, lstatSync } from "node:fs";

export const budgets = { local: 10, submit: 30, integration: 60, full: 180 };

const isRegularFile = (file) => existsSync(file) && lstatSync(file).isFile();
const playwrightFile = /^tests\/e2e\/(?:[\w-]+\/)*[\w.-]+\.spec\.ts$/;

const testFiles = {
  contracts: /^tests\/contracts\/[\w.-]+\.test\.mjs$/,
  unit: /^tests\/(?:unit|contracts)\/(?:[\w-]+\/)*[\w.-]+\.test\.ts$/,
  ui: /^tests\/ui\/(?:[\w-]+\/)*[\w.-]+\.test\.tsx$/,
  desktop: playwrightFile,
  "codex-isolation": /^tests\/contracts\/codex-isolation\.test\.ts$/,
};

export function readSelection([mode, ...args], { suites, scenarios, isFile }) {
  if (mode === "full" && args.length <= 1 && (!args.length || args[0].startsWith("/")))
    return {
      mode,
      budgetSeconds: budgets.full,
      selected: suites,
      skipped: [],
      destination: args[0],
    };
  if (mode === "integration") {
    if (
      !args.length ||
      new Set(args).size !== args.length ||
      args.some((name) => !scenarios.includes(name))
    )
      throw new Error("Expected distinct integration scenario IDs: " + scenarios.join(", "));
    return {
      mode,
      budgetSeconds: budgets.integration,
      selected: args,
      skipped: scenarios.filter((name) => !args.includes(name)),
    };
  }
  if (mode !== "local" && mode !== "submit")
    throw new Error(
      "Usage: verify <local|submit> <suite> <files...> [--case <name> ...] | integration <scenarios...> | full [/package/destination]",
    );

  const [suite, ...selection] = args;
  if (!Object.hasOwn(testFiles, suite)) throw new Error("Unknown test suite: " + suite);
  const split = selection.indexOf("--case");
  const files = split === -1 ? selection : selection.slice(0, split);
  const names = [];
  for (let i = files.length; i < selection.length; i += 2) {
    const name = selection[i + 1];
    if (selection[i] !== "--case" || !name?.trim() || name === "--case")
      throw new Error("Expected a nonempty name after --case");
    names.push(name);
  }
  if (
    !files.length ||
    new Set(files).size !== files.length ||
    files.some(
      (file) =>
        !testFiles[suite].test(file) ||
        (suite === "unit" && file === "tests/contracts/codex-isolation.test.ts") ||
        (suite === "desktop" && file === "tests/e2e/artifact.spec.ts") ||
        !isFile(file),
    )
  )
    throw new Error("Expected existing distinct test files in " + suite);
  if ((names.length && files.length !== 1) || new Set(names).size !== names.length)
    throw new Error("Case names must be distinct and refer to one file");
  return {
    mode,
    budgetSeconds: budgets[mode],
    selected: [{ suite, files, names }],
    skipped: suites.filter((name) => name !== suite),
  };
}

export function routeSelection(
  args,
  { suites, scenarios, announce, full, integration, target, isFile = isRegularFile },
) {
  const plan = readSelection(args, { suites, scenarios, isFile });
  announce(plan);
  if (plan.mode === "full") return full(plan.destination);
  if (plan.mode === "integration") return integration(plan.selected);
  return target(plan.selected[0]);
}

export function selectCases(available, names, nameOf) {
  const selected = names.length
    ? available.filter((entry) => names.includes(nameOf(entry)))
    : available;
  if (
    !selected.length ||
    new Set(available).size !== available.length ||
    names.some((name) => selected.filter((entry) => nameOf(entry) === name).length !== 1)
  )
    throw new Error("Missing or ambiguous expected test case");
  return { selected, skipped: available.filter((entry) => !selected.includes(entry)) };
}

export const escapePattern = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function coverage(expected, cases) {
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

export function playwrightArgs(args, isFile = isRegularFile) {
  if (args[0] === "--full-suite") return args.slice(1);

  const firstOption = args.findIndex((arg) => arg.startsWith("-"));
  const files = firstOption === -1 ? args : args.slice(0, firstOption);
  if (!files.length || files.some((file) => !playwrightFile.test(file) || !isFile(file)))
    throw new Error(
      "Pass existing tests/e2e/*.spec.ts files before options, or use pnpm verify full",
    );
  const project = files.includes("tests/e2e/artifact.spec.ts") ? "artifact" : "desktop";
  return [
    ...files.map((file) => `/${escapePattern(file)}$`),
    `--project=${project}`,
    ...args.slice(files.length),
  ];
}

export function playwrightGrep(selected) {
  const titles = selected.map((entry) => {
    const [project, , ...titles] = JSON.parse(entry);
    return escapePattern([project, ...titles].join(" "));
  });
  return `^(?:${titles.join("|")})(?: @[^ ]+)*$`;
}
