import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { buildPlugin } from "../../src/host/plugins/build";

const source = (text: string) => ({
  entry: "index.ts",
  files: { "index.ts": new TextEncoder().encode(text) },
});

test("rejects imports outside the supplied sources and SDK", async () => {
  await expect(
    buildPlugin(source('import "node:fs"; export default () => 42')),
  ).rejects.toMatchObject({
    code: "IMPORT_DENIED",
  });
});

test("checks types before emitting the supplied source", async () => {
  await expect(buildPlugin(source('export default (): number => "bad"'))).rejects.toMatchObject({
    code: "TYPE_ERROR",
  });
  await expect(buildPlugin(source("export default () => 42"))).resolves.toMatchObject({
    modules: { "/source/index.ts": expect.stringContaining("42") },
  });
});

test.each([
  'import "fs"; export default () => 42',
  'import "electron"; export default () => 42',
  'import "../outside.ts"; export default () => 42',
  'import "./missing.ts"; export default () => 42',
  'export default () => import("node:fs")',
  'export default () => require("fs")',
  'export { readFile } from "node:fs"',
  '/// <reference path="../outside.ts" />\nexport default () => 42',
  'import { request } from "@server-debugger/sdk/replacement"; export default request',
])("rejects an unsupported import edge in %s", async (code) => {
  await expect(buildPlugin(source(code))).rejects.toMatchObject({ code: "IMPORT_DENIED" });
});

test("selects relative modules from the snapshot and refuses candidate build config", async () => {
  const main = source('import { answer } from "./value.ts"; export default () => answer');
  const value = new TextEncoder().encode("export const answer = 42;");
  await expect(
    buildPlugin({ ...main, files: { ...main.files, "value.ts": value } }),
  ).resolves.toEqual({
    entry: "/source/index.ts",
    modules: {
      "/source/index.ts": expect.stringContaining("./value.ts"),
      "/source/value.ts": expect.stringContaining("42"),
    },
  });
  await expect(
    buildPlugin({ ...main, files: { ...main.files, "value.ts": value }, ...{ plugins: [] } }),
  ).rejects.toMatchObject({ code: "INVALID_SOURCE" });
  const manifest = new TextEncoder().encode('{"scripts":{"postinstall":"unapproved"}}');
  await expect(
    buildPlugin({ ...main, files: { ...main.files, "package.json": manifest } }),
  ).rejects.toMatchObject({ code: "INVALID_SOURCE" });
});

test("rejected imports and candidate install scripts produce zero executions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sd-plugin-build-"));
  const runs = (file: string) =>
    readFile(file, "utf8").then(
      (value) => value.length,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return 0;
        throw error;
      },
    );
  try {
    const executions = join(directory, "module");
    const installs = join(directory, "install");
    const main = source(`
      import { appendFileSync } from "node:fs";
      appendFileSync(${JSON.stringify(executions)}, "1");
      export default () => 42;
    `);
    const install = `process.getBuiltinModule("fs").appendFileSync(${JSON.stringify(installs)}, "1")`;
    const manifest = new TextEncoder().encode(
      JSON.stringify({
        scripts: { postinstall: `node -e '${install}'` },
      }),
    );
    await expect(buildPlugin(main)).rejects.toMatchObject({ code: "IMPORT_DENIED" });
    await expect(
      buildPlugin({
        ...source("export default () => 42"),
        files: { ...source("export default () => 42").files, "package.json": manifest },
      }),
    ).rejects.toMatchObject({ code: "INVALID_SOURCE" });
    expect(await Promise.all([runs(executions), runs(installs)])).toEqual([0, 0]);

    for (const script of [
      `process.getBuiltinModule("fs").appendFileSync(${JSON.stringify(executions)}, "1")`,
      install,
    ]) {
      expect(spawnSync(process.execPath, ["-e", script], { env: {} }).status).toBe(0);
    }
    expect(await Promise.all([runs(executions), runs(installs)])).toEqual([1, 1]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
