import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const versionPattern =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export class CodexVersionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CodexVersionError";
  }
}

export function isCodexVersion(value: string) {
  return (
    value.length <= 64 &&
    value.trim() === value &&
    versionPattern.test(value) &&
    !value
      .slice(value.indexOf("-") + 1)
      .split(".")
      .some((part) => /^0[0-9]+$/.test(part))
  );
}

export async function readCodexVersion(binary: string, path = "/usr/bin:/bin") {
  const { stdout } = await exec(binary, ["--version"], {
    cwd: "/",
    env: { PATH: path, HOME: "/nonexistent", CODEX_HOME: "/nonexistent" },
    encoding: "utf8",
    timeout: 3_000,
    killSignal: "SIGKILL",
    maxBuffer: 4096,
  });
  const output = stdout.trim();
  const version = output.slice("codex-cli ".length);
  if (!output.startsWith("codex-cli ") || !isCodexVersion(version))
    throw new Error("Unexpected response to codex --version");
  return version;
}

export async function selectCodexVersion(
  setting = process.env.CODEX_VERSION ?? "auto",
  detect = () => readCodexVersion("codex", process.env.PATH),
) {
  if (setting === "auto") {
    try {
      const version = await detect();
      if (!isCodexVersion(version)) throw new Error("Invalid release from codex --version");
      return version;
    } catch (cause) {
      const reason =
        cause instanceof Error && "code" in cause && cause.code === "ENOENT"
          ? "CLI not found on PATH"
          : "codex --version did not report a valid release";
      throw new CodexVersionError(
        `Cannot determine Codex version (${reason}). Set CODEX_VERSION explicitly.`,
        { cause },
      );
    }
  }
  if (!isCodexVersion(setting))
    throw new CodexVersionError("CODEX_VERSION must be auto or an exact version such as 0.179.0.");
  return setting;
}

function unsafePath(): never {
  throw new CodexVersionError("Cannot trust the installed native Codex executable or its path.");
}

async function trustedPath(candidate: string, workspace: string) {
  if (!isAbsolute(candidate) || normalize(candidate) !== candidate) unsafePath();
  const parts = candidate.split("/").filter(Boolean);
  let directory = "/";
  let links = 0;
  while (parts.length) {
    const part = parts.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      directory = dirname(directory);
      continue;
    }
    const path = join(directory, part);
    if (path === workspace) unsafePath();
    const stat = await lstat(path, { bigint: true });
    if (stat.uid !== 0n && Number(stat.uid) !== process.getuid?.()) unsafePath();
    if (stat.isSymbolicLink()) {
      if (++links > 40) unsafePath();
      const target = await readlink(path);
      if (isAbsolute(target)) directory = "/";
      parts.unshift(...target.split("/").filter(Boolean));
    } else if (parts.length) {
      const stickyRoot = stat.uid === 0n && (stat.mode & 0o1000n) !== 0n;
      if (!stat.isDirectory() || (!stickyRoot && stat.mode & 0o022n)) unsafePath();
      directory = path;
    } else {
      if (!stat.isFile() || stat.nlink !== 1n || stat.mode & 0o6022n || !(stat.mode & 0o111n))
        unsafePath();
      return { path, stat };
    }
  }
  return unsafePath();
}

async function* candidates(env: NodeJS.ProcessEnv, home: string) {
  if (env.SD_CODEX_LOCAL) {
    yield env.SD_CODEX_LOCAL;
    return;
  }
  for (const dir of (env.PATH ?? "").split(":")) {
    if (isAbsolute(dir) && normalize(dir) === dir) yield join(dir, "codex");
  }
  for (const dir of [
    join(home, ".local/bin"),
    join(home, ".npm-global/bin"),
    "/usr/local/bin",
    "/usr/bin",
  ])
    yield join(dir, "codex");
  const nvm = join(env.NVM_DIR ?? join(home, ".nvm"), "versions/node");
  if (!isAbsolute(nvm)) return;
  const versions = await readdir(nvm).catch(() => []);
  for (const name of versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))) {
    if (/^v\d+\.\d+\.\d+$/.test(name)) yield join(nvm, name, "bin/codex");
  }
}

async function findNative(env: NodeJS.ProcessEnv, home: string, workspace: string) {
  for await (const candidate of candidates(env, home)) {
    try {
      const file = await trustedPath(candidate, workspace);
      if (!file.path.endsWith("/@openai/codex/bin/codex.js")) return file;
      const root = dirname(dirname(file.path));
      const vendor = "vendor/x86_64-unknown-linux-musl";
      for (const base of [
        join(root, "node_modules/@openai/codex-linux-x64"),
        join(dirname(root), "codex-linux-x64"),
        root,
      ]) {
        for (const suffix of ["bin/codex", "codex/codex"]) {
          try {
            return await trustedPath(join(base, vendor, suffix), workspace);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      }
    } catch (error) {
      if (error instanceof CodexVersionError && env.SD_CODEX_LOCAL) throw error;
      if (env.SD_CODEX_LOCAL) break;
    }
  }
  throw new CodexVersionError("No trusted Codex installation found. Check SD_CODEX_LOCAL or PATH.");
}

export async function binaryDigest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function discoverCodex(workspace: string, env: NodeJS.ProcessEnv, sha256: string) {
  const home = env.HOME;
  const codexHome = env.CODEX_HOME ?? (home && join(home, ".codex"));
  if (
    process.platform !== "linux" ||
    process.arch !== "x64" ||
    !home ||
    !isAbsolute(home) ||
    !codexHome ||
    !isAbsolute(codexHome) ||
    !workspace.endsWith("/workspace") ||
    (await realpath(workspace).catch(() => null)) !== workspace
  )
    throw new CodexVersionError(
      "Expected Linux amd64 and absolute Codex profile and workspace paths.",
    );
  const { path: binary, stat } = await findNative(env, home, workspace);

  async function withBinary<T>(run: (executable: string) => Promise<T>): Promise<T> {
    const checked = await trustedPath(binary, workspace).catch(unsafePath);
    if (checked.path !== binary) unsafePath();
    const file = await open(
      binary,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    ).catch(unsafePath);
    try {
      const header = Buffer.alloc(20);
      await file.read(header, 0, header.length, 0);
      if (
        !header.subarray(0, 7).equals(Buffer.from([127, 69, 76, 70, 2, 1, 1])) ||
        header.readUInt16LE(18) !== 62
      )
        unsafePath();
      const actual = await file.stat({ bigint: true });
      if (actual.dev !== stat.dev || actual.ino !== stat.ino || actual.ctimeNs !== stat.ctimeNs)
        unsafePath();
      // Pin the checked inode through exec, even if npm replaces the directory entry.
      return await run(`/proc/${process.pid}/fd/${file.fd}`);
    } finally {
      await file.close();
    }
  }

  if ((await withBinary(binaryDigest)) !== sha256)
    throw new CodexVersionError("Unverified Codex binary.");
  const version = await withBinary((path) => readCodexVersion(path)).catch(() => {
    throw new CodexVersionError("Cannot verify the installed native Codex version.");
  });
  if ((await selectCodexVersion(env.CODEX_VERSION ?? "auto", async () => version)) !== version)
    throw new CodexVersionError("Installed Codex does not match CODEX_VERSION.");
  return { binary, version, home, codexHome, withBinary };
}
