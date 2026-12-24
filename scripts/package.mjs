import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { isAbsolute, join } from "node:path";
import { buildOutputs, checkBuild } from "./build-outputs.mjs";

const { SD_OUT: output, ELECTRON_OVERRIDE_DIST_PATH: electron } = process.env;
assert(process.platform === "linux" && process.arch === "x64", "Package requires Linux x64");
assert(output && isAbsolute(output) && realpathSync(output) === output, "SD_OUT must be canonical");
const info = lstatSync(output);
assert(
  info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o077) === 0,
  "SD_OUT must be owned and private",
);
assert(
  electron && isAbsolute(electron) && realpathSync(electron) === electron,
  "Expected local prepared Electron",
);

function copy(source, destination) {
  const info = lstatSync(source);
  if (info.isDirectory()) {
    mkdirSync(destination, { recursive: true });
    for (const name of readdirSync(source)) copy(join(source, name), join(destination, name));
  } else {
    assert(info.isFile(), "Package inputs must be regular files");
    cpSync(source, destination, { force: false, errorOnExist: true });
  }
}

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
assert.equal(
  readFileSync(join(electron, "version"), "utf8").trim(),
  manifest.devDependencies.electron,
);
assert.equal(process.versions.node, manifest.engines.node);
const { runId, digest, targets } = checkBuild(output, process.env.SD_VERIFY_RUN);
const destination = join(output, "package");
assert(!lstatSync(destination, { throwIfNoEntry: false }), "Package already exists");
const staging = join(output, "package-building");
mkdirSync(staging, { mode: 0o700 });
try {
  copy(electron, staging);
  renameSync(join(staging, "electron"), join(staging, "server-debugger"));
  const resources = join(staging, "resources");
  const app = join(resources, "app");
  mkdirSync(app);
  const node = join(resources, "node");
  copy(realpathSync(process.execPath), node);
  const dist = join(app, "dist");
  for (const { target, directory, names, externals } of targets) {
    const to = join(dist, target);
    for (const external of externals) {
      // mysql2 catches the optional SQL debug highlighter and prints plain SQL without it.
      assert(
        external === "electron" ||
          (target === "main" && external === "cardinal") ||
          isBuiltin(external),
        `Unpackaged import: ${external}`,
      );
    }
    mkdirSync(to, { recursive: true });
    for (const name of names) {
      if (name.startsWith("assets/")) mkdirSync(join(to, "assets"), { recursive: true });
      copy(join(directory, name), join(to, name));
    }
  }
  assert.equal(buildOutputs(app).digest, digest, "Copied outputs differ from the verified build");
  const compiler = join(app, "node_modules/typescript");
  copy(realpathSync("node_modules/typescript"), compiler);
  writeFileSync(
    join(app, "package.json"),
    JSON.stringify({
      name: manifest.name,
      version: manifest.version,
      main: manifest.main,
      runId,
      buildDigest: digest,
    }),
    { flag: "wx" },
  );
  for (const file of [
    join(staging, "server-debugger"),
    node,
    ...["plugin-install", "plugin-launcher", "sandbox.node"].map((name) =>
      join(dist, "workers", name),
    ),
  ]) {
    const linked = execFileSync("/usr/bin/ldd", [file], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin" },
    });
    assert(!linked.includes("not found"), "Missing system library");
  }
  execFileSync(node, ["-e", "require(process.argv[1])", join(dist, "workers/sandbox.node")], {
    env: {},
  });
  writeFileSync(
    join(staging, "start"),
    `#!/bin/sh
set -eu
: "\${SD_PROFILE:?Set SD_PROFILE to an existing private directory}"
case "$SD_PROFILE" in /*) ;; *) exit 1 ;; esac
test -d "$SD_PROFILE"
test "$(stat -Lc '%u:%a' -- "$SD_PROFILE")" = "$(id -u):700"
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
export XDG_CACHE_HOME="$SD_PROFILE" MESA_SHADER_CACHE_DIR="$SD_PROFILE"
exec "$here/server-debugger" "$@"
`,
    { flag: "wx", mode: 0o755 },
  );
  chmodSync(join(staging, "chrome-sandbox"), 0o755);
  renameSync(staging, destination);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
