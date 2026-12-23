import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SdkCapability } from "../../../src/contracts/sdk";

export const versionedId = "fixture.versioned";
export const examplesPath = "tests/contract.json";
export function version(number: number, source = `export default () => "code${number}";`) {
  const files = {
    "index.ts": source,
    [examplesPath]: JSON.stringify([{ args: {}, stdout: `code${number}` }]),
  };
  const manifest = {
    id: versionedId,
    name: "Versioned fixture",
    description: `schema${number}`,
    version: "1.0.0",
    sdkVersion: "1.0.0",
    input: {},
    capabilities: [] as SdkCapability[],
    templates: [],
    result: { type: "text", maxBytes: 1024 },
    streams: [],
    entry: "index.ts",
    files: Object.fromEntries(
      Object.entries(files).map(([path, value]) => [
        path,
        createHash("sha256").update(value).digest("hex"),
      ]),
    ),
  };
  return { files, manifest };
}

export async function versionDirectory(id = versionedId) {
  const root = await mkdtemp(join(tmpdir(), "sd-refresh-"));
  const directory = join(root, "plugins", id);
  await mkdir(join(directory, "tests"), { recursive: true });
  return {
    root,
    directory,
    write(path: string, value: string) {
      return writeFile(join(directory, path), value);
    },
    async install({ files, manifest }: ReturnType<typeof version>) {
      for (const [path, value] of Object.entries(files))
        await writeFile(join(directory, path), value);
      await writeFile(join(directory, "plugin.json"), JSON.stringify(manifest));
    },
    removeBundle: () => rm(directory, { recursive: true, force: true }),
    close: () => rm(root, { recursive: true, force: true }),
  };
}
