import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

if (process.platform === "linux" && process.arch === "x64") {
  const directory = resolve(process.env.SD_OUT ?? ".", "dist/workers");
  const headers = resolve(dirname(process.execPath), "../include/node");
  mkdirSync(directory, { recursive: true });
  for (const build of [
    ["src/host/plugins/native/launcher.c", "-o", join(directory, "plugin-launcher")],
    [
      "-fPIC",
      "-shared",
      "-I",
      headers,
      "src/host/ssh/native/io.c",
      "-o",
      join(directory, "ssh-io.node"),
    ],
    [
      "-fPIC",
      "-shared",
      "-I",
      headers,
      "src/host/plugins/native/sandbox.c",
      "-o",
      join(directory, "sandbox.node"),
    ],
  ]) {
    const result = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror", ...build], {
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      break;
    }
  }
}
