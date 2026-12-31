import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, type FileHandle } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { parseManifest, pluginExamples, pluginId } from "../../contracts/plugin";
import type { SourceSet } from "./build";

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const maxBytes = 1024 * 1024;

function child(directory: FileHandle, name: string) {
  return `/proc/self/fd/${directory.fd}/${name}`;
}

export type PluginRoot = string | { cwd: string; id: string };

async function openRoot(root: PluginRoot) {
  const projectRoot = typeof root === "string" ? root : root.cwd;
  if (process.platform !== "linux" || !isAbsolute(projectRoot)) {
    throw new Error("Plugin reading requires an absolute Linux project root");
  }
  const directory = await open(projectRoot, directoryFlags);
  try {
    if (typeof root !== "string") {
      const { dev, ino } = await directory.stat({ bigint: true });
      if (root.id !== dev + ":" + ino) throw new Error("Plugin workspace changed.");
    }
    return directory;
  } catch (error) {
    await directory.close();
    throw error;
  }
}

async function openBundle<T>(
  projectRoot: PluginRoot,
  bundle: string,
  read: (directory: FileHandle) => Promise<T>,
) {
  if (!pluginId(bundle)) throw new Error("Invalid plugin bundle name");
  await using root = await openRoot(projectRoot);
  await using plugins = await open(child(root, "plugins"), directoryFlags);
  await using directory = await open(child(plugins, bundle), directoryFlags);
  return await read(directory);
}

export async function listPluginBundles(projectRoot: PluginRoot): Promise<string[]> {
  await using root = await openRoot(projectRoot);
  const pluginsPath = child(root, "plugins");
  // Only absence of the catalog entry itself is an empty catalog.
  await using plugins = await open(pluginsPath, directoryFlags).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!plugins) return [];
  return (await readdir(`/proc/self/fd/${plugins.fd}`)).filter(pluginId).sort();
}

async function readBytes(directory: FileHandle, path: string, limit: number): Promise<Buffer> {
  const slash = path.indexOf("/");
  if (slash !== -1) {
    await using next = await open(child(directory, path.slice(0, slash)), directoryFlags);
    return await readBytes(next, path.slice(slash + 1), limit);
  }
  await using file = await open(
    child(directory, path),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  const stats = await file.stat();
  if (!stats.isFile() || stats.nlink !== 1 || stats.size > limit) {
    throw new Error(
      path === "plugin.json" ? "Invalid plugin manifest file" : "Invalid plugin file",
    );
  }
  const bytes = Buffer.alloc(limit + 1);
  let length = 0;
  while (length < bytes.length) {
    const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
    if (!bytesRead) break;
    length += bytesRead;
  }
  if (length > limit) throw new Error("Plugin file is too large");
  return bytes.subarray(0, length);
}

function parseJson(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

/** Read one bundle explicitly selected by the application under its trusted project root. */
export async function readPluginManifest(projectRoot: string, bundle: string): Promise<unknown> {
  return openBundle(projectRoot, bundle, async (directory) =>
    parseJson(await readBytes(directory, "plugin.json", maxBytes)),
  );
}

export async function readPluginSnapshot(projectRoot: PluginRoot, id: string) {
  return openBundle(projectRoot, id, (directory) => readBundleSnapshot(directory, id));
}

async function readBundleSnapshot(directory: FileHandle, id: string) {
  const manifest = await readBytes(directory, "plugin.json", maxBytes);
  const raw = parseJson(manifest);
  const spec = parseManifest(raw);
  if (spec.id !== id) throw new Error("ID_MISMATCH");
  const fingerprint = createHash("sha256").update(manifest).digest("hex");
  if (!spec.program) return { raw, spec, fingerprint };
  const files: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
  let examples: unknown;
  let remaining = 128 * 1024;
  for (const [path, expected] of Object.entries(spec.program.files)) {
    const bytes = await readBytes(directory, path, path === pluginExamples ? 64 * 1024 : remaining);
    if (createHash("sha256").update(bytes).digest("hex") !== expected)
      throw new Error("INPUT_MISMATCH");
    if (path === pluginExamples) examples = parseJson(bytes);
    else {
      files[path] = bytes;
      remaining -= bytes.length;
    }
  }
  const source: SourceSet = { entry: spec.program.entry, files };
  return { raw, spec, fingerprint, source, examples };
}
