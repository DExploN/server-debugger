import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { codexSetting, localDirectory, readCodexCompatibility } from "./local-settings.mjs";

function isPrivateDirectory(info) {
  return info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700;
}

function privateProfile(configured) {
  if (configured && isAbsolute(configured)) {
    try {
      const profile = realpathSync(configured);
      if (isPrivateDirectory(statSync(profile))) return profile;
    } catch (error) {
      throw new Error("Cannot access the SD_PROFILE directory", { cause: error });
    }
  }
  throw new Error(
    "SD_PROFILE must name an absolute, existing directory owned by you with mode 0700",
  );
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

try {
  const profile = privateProfile(process.env.SD_PROFILE);
  const cache = join(profile, "cache");
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  if (!isPrivateDirectory(lstatSync(cache))) {
    throw new Error("SD_PROFILE/cache must be a directory owned by you with mode 0700");
  }
  process.env.SD_PROFILE = profile;
  process.env.CODEX_VERSION = codexSetting();
  process.env.SD_CODEX_VERIFIED_VERSION = readCodexCompatibility(localDirectory()) ?? "";
  process.env.SD_PLUGIN_NODE = process.execPath;
  process.env.XDG_CACHE_HOME = cache;
  process.env.MESA_SHADER_CACHE_DIR = cache;
  run("pnpm", ["build"]);
  run("electron", [resolve(process.env.SD_OUT ?? ".", "dist/main/index.cjs")]);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
