import { spawnSync } from "node:child_process";

import { playwrightArgs } from "./check-selection.mjs";

let args;
try {
  args = playwrightArgs(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const artifact = args.some(
  (arg, index) =>
    arg === "--project=artifact" ||
    (arg === "--project" && args[index + 1] === "artifact") ||
    arg.endsWith("/artifact.spec.ts"),
);
if (!artifact && !args.includes("--list")) {
  const build = spawnSync("vite", ["build", "--mode", "desktop-test"], { stdio: "inherit" });
  if (build.status !== 0) process.exit(build.status ?? 1);
}
const project =
  artifact || args.some((arg) => arg === "--project" || arg.startsWith("--project="))
    ? []
    : ["--project=desktop"];
const test = spawnSync("playwright", ["test", ...project, ...args], { stdio: "inherit" });
process.exitCode = test.status ?? 1;
