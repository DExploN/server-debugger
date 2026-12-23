import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const maxBytes = 1024 * 1024;

/** Read one bundle explicitly selected by the application under its trusted project root. */
export async function readPluginManifest(projectRoot: string, bundle: string): Promise<unknown> {
  if (process.platform !== "linux" || !isAbsolute(projectRoot)) {
    throw new Error("Plugin reading requires an absolute Linux project root");
  }
  if (!/^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$/.test(bundle) || bundle.length > 128) {
    throw new Error("Invalid plugin bundle name");
  }

  // Resolve each child relative to a held directory descriptor to prevent parent replacement races.
  await using root = await open(resolve(projectRoot), directoryFlags);
  await using plugins = await open(`/proc/self/fd/${root.fd}/plugins`, directoryFlags);
  await using directory = await open(`/proc/self/fd/${plugins.fd}/${bundle}`, directoryFlags);
  await using file = await open(
    `/proc/self/fd/${directory.fd}/plugin.json`,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  const stats = await file.stat();
  if (!stats.isFile() || stats.nlink !== 1 || stats.size > maxBytes) {
    throw new Error("Invalid plugin manifest file");
  }

  const bytes = Buffer.alloc(maxBytes + 1);
  let length = 0;
  while (length < bytes.length) {
    const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
    if (!bytesRead) break;
    length += bytesRead;
  }
  if (length > maxBytes) throw new Error("Plugin manifest is too large");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
}
