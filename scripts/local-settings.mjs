import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function readSettings(root) {
  const file = join(root, ".env");
  const options = new Map();
  if (lstatSync(file, { throwIfNoEntry: false })) {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024)
        throw new Error("Expected .env to be a small regular file.");
      for (const line of readFileSync(fd, "utf8").split(/\r?\n/)) {
        const entry =
          /^\s*(HOST_UID|HOST_GID|CODEX_VERSION|SD_CODEX_LOCAL|SD_PLUGIN_PROJECT|SD_CODEX_MODEL)(?=\s|=|$)(.*)$/.exec(
            line,
          );
        if (!entry) continue;
        const [, key, assignment] = entry;
        if (options.has(key) || !/^\s*=/.test(assignment))
          throw new Error(`Expected one KEY=value assignment for ${key} in .env.`);
        options.set(key, assignment.slice(assignment.indexOf("=") + 1).trim());
      }
    } finally {
      closeSync(fd);
    }
  }

  return options;
}

export function codexSetting(root = process.cwd()) {
  return process.env.CODEX_VERSION ?? readSettings(root).get("CODEX_VERSION") ?? "auto";
}

export function localSettings(root = process.cwd()) {
  const options = readSettings(root);
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  const hostUid = options.get("HOST_UID") ?? (options.has("HOST_GID") ? "" : String(uid));
  const hostGid = options.get("HOST_GID") ?? (options.has("HOST_UID") ? "" : String(gid));
  if (
    ![hostUid, hostGid].every(
      (value) => /^[1-9][0-9]{0,9}$/.test(value) && Number(value) < 4_294_967_295,
    )
  )
    throw new Error("Set both HOST_UID and HOST_GID to positive numeric IDs in .env.");
  const user = `${hostUid}:${hostGid}`;
  return {
    user,
    tag: `${hostUid}-${hostGid}`,
    version: process.env.CODEX_VERSION ?? options.get("CODEX_VERSION") ?? "auto",
    requireRunnerUser() {
      if (user !== `${uid}:${gid}`)
        throw new Error(
          `Configured HOST_UID:HOST_GID ${user} differs from the current user ${uid}:${gid}. Adjust .env and repeat the relevant make prepare command.`,
        );
    },
  };
}

export function integrationImages(tag = `${process.getuid()}-${process.getgid()}`) {
  return [`server-debugger-integration:${tag}`, `server-debugger-ssh:${tag}`];
}

export async function codexSettings(settings) {
  if (process.platform !== "linux" || process.arch !== "x64")
    throw new Error("The Codex probe and QEMU images require Linux amd64.");
  const { selectCodexVersion } = await import("../src/host/codex/version.ts");
  const version = await selectCodexVersion(settings.version);
  const suffix = `${version}-linux-amd64-${settings.tag}`;
  return {
    version,
    probe: `server-debugger-codex:probe-${suffix}`,
    qemu: `server-debugger-codex:qemu-${suffix}`,
  };
}

export function localDirectory() {
  const git = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin" },
  }).trimEnd();
  const directory = join(dirname(git), ".local");
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0)
    throw new Error("Expected a local artifact directory owned by the current user.");
  return directory;
}

export function readCodexCompatibility(directory) {
  try {
    const path = join(directory ?? localDirectory(), "codex-compatibility.json");
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 4096) return;
    const record = JSON.parse(readFileSync(path, "utf8"));
    if (
      record?.platform === "linux/amd64" &&
      typeof record.version === "string" &&
      /^[0-9A-Za-z.-]{1,64}$/.test(record.version)
    )
      return record.version;
  } catch {
    // A missing or malformed receipt supplies no compatibility evidence.
  }
}

export function announceCodexCompatibility(directory, version) {
  if (readCodexCompatibility(directory) !== version)
    console.error(
      `Codex ${version} compatibility is unconfirmed. Run pnpm verify full to confirm it.`,
    );
}

export function recordCodexCompatibility(directory, version) {
  const scratch = mkdtempSync(join(directory, "codex-compatibility-"));
  try {
    const record = join(scratch, "record.json");
    writeFileSync(record, `${JSON.stringify({ version, platform: "linux/amd64" })}\n`, {
      mode: 0o600,
    });
    renameSync(record, join(directory, "codex-compatibility.json"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function desktopLauncher(build) {
  if (!/^server-debugger-build\.[a-zA-Z0-9]+$/.test(build))
    throw new Error("Expected a generated build directory name.");
  return [
    "#!/bin/sh",
    "set -eu",
    'here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)',
    `package="$here/builds/${build}/package"`,
    'settings=$(env -u NODE_OPTIONS -u NODE_PATH "$package/resources/node" "$here/../scripts/local-settings.mjs" desktop "$here/..")',
    "{ IFS= read -r version; IFS= read -r codex; IFS= read -r project; IFS= read -r model; } <<SETTINGS",
    "$settings",
    "SETTINGS",
    'export CODEX_VERSION="${CODEX_VERSION-${version#*=}}"',
    "codex=${SD_CODEX_LOCAL-${codex#*=}}",
    'if [ -n "$codex" ]; then export SD_CODEX_LOCAL="$codex"; fi',
    'export SD_PLUGIN_PROJECT="${SD_PLUGIN_PROJECT-${project#*=}}"',
    'export SD_CODEX_MODEL="${SD_CODEX_MODEL-${model#*=}}"',
    'export SD_PROFILE="$here/profile"',
    'exec "$package/start" "$@"',
  ].join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [mode, option] = process.argv.slice(2);
    if (mode === "directory") {
      console.log(localDirectory());
    } else if (mode === "launcher") {
      console.log(desktopLauncher(option));
    } else if (mode === "desktop") {
      const options = readSettings(option);
      if (!options.has("CODEX_VERSION")) options.set("CODEX_VERSION", "auto");
      for (const key of [
        "CODEX_VERSION",
        "SD_CODEX_LOCAL",
        "SD_PLUGIN_PROJECT",
        "SD_CODEX_MODEL",
      ]) {
        console.log(`${key}=${options.get(key) ?? ""}`);
      }
    } else {
      const settings = localSettings();
      if (mode === "run") settings.requireRunnerUser();
      const values = [settings.tag.replace("-", " ")];
      if (option === "codex") {
        const { version, probe, qemu } = await codexSettings(settings);
        announceCodexCompatibility(localDirectory(), version);
        values.push(version, probe, qemu);
      }
      console.log(values.join(" "));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
