import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import logs from "../../plugins/nginx-logs/plugin.json";
import compare from "../../plugins/nginx-compare/plugin.json";
import locks from "../../plugins/postgres-locks/plugin.json";
import logCases from "../../plugins/nginx-logs/tests/cases.json";
import compareCases from "../../plugins/nginx-compare/tests/cases.json";
import lockCases from "../../plugins/postgres-locks/tests/cases.json";
import { createPluginRuntime } from "../../src/host/plugins/runtime";
import { watchPlugins } from "../../src/host/plugins/watch";
import { createPluginWorkspace } from "../../src/host/plugins/workspace";
import { version, versionDirectory, versionedId } from "../fixtures/plugins/versions";
import { sdkFixture } from "../fixtures/sdk";

function workingFiles(value: ReturnType<typeof version>) {
  return { ...value.files, "plugin.json": JSON.stringify(value.manifest) };
}

test("interruption and conflicts preserve the draft, catalog and external edit", async ({
  onTestFinished,
}) => {
  const f = await sdkFixture();
  const files = await versionDirectory();
  onTestFinished(async () => {
    await files.close();
    await f.session.close();
  });
  const out = join(files.root, "dist", "workers");
  const { build } = await import("vite");
  await build({ mode: "workers", build: { outDir: out } });
  execFileSync(process.execPath, ["scripts/build-plugin-sandbox.mjs"], {
    env: { PATH: process.env.PATH, SD_OUT: files.root },
  });
  const runtime = createPluginRuntime({
    node: process.execPath,
    worker: join(out, "index.cjs"),
    sandbox: join(out, "sandbox.node"),
  });
  const runPlugin = vi.fn(runtime.runPlugin);
  const ports = {
    projectRoot: files.root,
    stateRoot: files.root,
    catalog: f.catalog,
    installer: join(out, "plugin-install"),
    runPlugin,
  };
  const watch = watchPlugins({ ...ports, report: vi.fn(), intervalMs: 60_000 });
  const workspacePorts = { ...ports, beginInstall: watch.beginInstall };
  onTestFinished(async () => {
    await watch.close();
    await runtime.close();
  });
  await watch.ready;
  await files.install(version(1));
  await watch.scan();
  const current = () => f.catalog.describe(f.scope, versionedId);
  expect(current()?.description).toBe("schema1");
  const workspace = createPluginWorkspace(workspacePorts);
  await workspace.openDraft({ id: versionedId });
  const base = (await workspace.readDraft(versionedId))!.base;
  expect(base).not.toBeNull();

  await workspace.editDraft(
    versionedId,
    base,
    workingFiles(version(2, "export default () => missing;")),
  );
  await expect(workspace.saveDraft(versionedId, base)).resolves.toEqual({ code: "INVALID" });
  expect(current()?.description).toBe("schema1");

  const requestsSdk = version(
    2,
    `
    import { request } from "@server-debugger/sdk";
    export default async () => {
      await request({ op: "form" });
      return "code2";
    };
  `,
  );
  await workspace.editDraft(versionedId, base, workingFiles(requestsSdk));
  await expect(workspace.saveDraft(versionedId, base)).resolves.toEqual({ code: "INVALID" });
  expect(current()?.description).toBe("schema1");

  const candidate = workingFiles(version(2));
  await workspace.editDraft(versionedId, base, candidate);
  const sibling = createPluginWorkspace(workspacePorts);
  const otherRoot = join(files.root, "other");
  await mkdir(join(otherRoot, "plugins"), { recursive: true });
  const other = createPluginWorkspace({ ...workspacePorts, projectRoot: otherRoot });
  await other.openDraft({ id: versionedId });
  expect((await other.readDraft(versionedId))?.base).toBeNull();
  expect((await sibling.readDraft(versionedId))?.base).toBe(base);

  const beforeStage = new Set(await readdir(join(files.root, "plugins")));
  const displaced = join(files.root, "displaced");
  const replacedStage = createPluginWorkspace({
    ...workspacePorts,
    async beforeManifest() {
      await expect(sibling.editDraft(versionedId, base, workingFiles(version(7)))).rejects.toThrow(
        "CONFLICT",
      );
      const names = await readdir(join(files.root, "plugins"));
      const stage = names.find((name) => name.startsWith(".draft-") && !beforeStage.has(name));
      if (!stage) throw new Error("Missing staging directory");
      const path = join(files.root, "plugins", stage, versionedId);
      await rename(path, displaced);
      await symlink(displaced, path);
    },
  });
  await expect(replacedStage.saveDraft(versionedId, base)).resolves.toEqual({ code: "CONFLICT" });
  expect(await readdir(displaced)).toEqual(["index.ts", "tests"]);
  expect((await sibling.readDraft(versionedId))?.files).toEqual(candidate);

  async function installWith(script: string, name: string) {
    const flag = join(files.root, name + "-once");
    const wrapper = join(files.root, name);
    await writeFile(
      wrapper,
      `#!/bin/sh
if [ ! -e '${flag}' ]; then
  : > '${flag}'
  ${script}
fi
exec '${ports.installer}' "$@"
`,
      { mode: 0o700 },
    );
    return createPluginWorkspace({ ...workspacePorts, installer: wrapper });
  }
  const racing = await installWith(
    `printf '\n// last-second edit' >> "/proc/self/fd/4/$1/index.ts"`,
    "conflict",
  );
  await expect(racing.saveDraft(versionedId, base)).resolves.toEqual({ code: "CONFLICT" });
  const raced = await readFile(join(files.directory, "index.ts"), "utf8");
  expect(raced.endsWith("// last-second edit")).toBe(true);
  expect(current()?.description).toBe("schema1");
  expect((await sibling.readDraft(versionedId))?.files).toEqual(candidate);
  await files.install(version(1));

  const lost = await installWith(
    `printf '\n// edit before lost status' >> "/proc/self/fd/4/$1/index.ts"
    '${ports.installer}' "$@" || exit $?
    kill -KILL $$`,
    "lost",
  );
  const stagesBeforeLoss = new Set(await readdir(join(files.root, "plugins")));
  await expect(lost.saveDraft(versionedId, base)).resolves.toEqual({ code: "UNAVAILABLE" });
  const restored = await readFile(join(files.directory, "index.ts"), "utf8");
  expect(restored.endsWith("// edit before lost status")).toBe(true);
  expect((await sibling.readDraft(versionedId))?.files).toEqual(candidate);
  const backups = await readdir(join(files.root, "plugins"));
  const backup = backups.find((name) => name.startsWith(".draft-") && !stagesBeforeLoss.has(name));
  if (!backup) throw new Error("Missing preserved installation");
  expect(await readFile(join(files.root, "plugins", backup, versionedId, "index.ts"), "utf8")).toBe(
    candidate["index.ts"],
  );
  await files.install(version(1));
  await watch.scan();
  expect(current()?.description).toBe("schema1");

  const interrupted = createPluginWorkspace({
    ...workspacePorts,
    beforeManifest() {
      return Promise.reject(new Error("simulated interruption"));
    },
  });
  await expect(interrupted.saveDraft(versionedId, base)).resolves.toEqual({ code: "INVALID" });
  const original = await readFile(join(files.directory, "index.ts"), "utf8");
  expect(original === version(1).files["index.ts"]).toBe(true);
  const external = original + "\n// external edit";
  await files.write("index.ts", external);

  const reopened = createPluginWorkspace(workspacePorts);
  await reopened.openDraft({ id: versionedId });
  const changes: (string | undefined)[] = [];
  const unsubscribe = f.catalog.subscribe(() => changes.push(current()?.description));
  await watch.scan();
  await expect(reopened.saveDraft(versionedId, base)).resolves.toEqual({ code: "CONFLICT" });
  expect([
    (await readFile(join(files.directory, "index.ts"), "utf8")) === external,
    (await reopened.readDraft(versionedId))?.files["index.ts"] === candidate["index.ts"],
    changes.some((description) => description !== "schema1"),
  ]).toEqual([true, true, false]);
  unsubscribe();

  await files.write("index.ts", original);
  await expect(reopened.saveDraft(versionedId, base)).resolves.toBe("published");
  expect(current()?.description).toBe("schema2");
  expect(await reopened.readDraft(versionedId)).toBeUndefined();
  expect(runPlugin).toHaveBeenCalled();
  await files.install(version(1));
  await watch.scan();
  expect(current()?.description).toBe("schema1");
  await files.install(version(2));
  await watch.scan();

  const newId = "fixture.new";
  await workspace.openDraft({ id: newId });
  await workspace.editDraft(newId, null, {
    ...candidate,
    "plugin.json": JSON.stringify({ ...version(2).manifest, id: newId }),
  });
  expect(f.catalog.describe(f.scope, newId)).toBeUndefined();
  await expect(workspace.saveDraft(newId, null)).resolves.toBe("published");
  expect(f.catalog.describe(f.scope, newId)?.id).toBe(newId);
  await rm(join(files.root, "plugins", newId), { recursive: true });
  await watch.scan();
  expect(f.catalog.describe(f.scope, newId)).toBeUndefined();

  const outsideId = "fixture.outside";
  await workspace.openDraft({ id: outsideId });
  await workspace.editDraft(outsideId, null, candidate);
  await rename(files.directory, join(files.root, "external"));
  await symlink(join(files.root, "external"), join(files.root, "plugins", outsideId));
  await expect(workspace.saveDraft(outsideId, null)).resolves.toEqual({ code: "CONFLICT" });
  expect(
    (await readFile(join(files.root, "external", "index.ts"), "utf8")) === candidate["index.ts"],
  ).toBe(true);

  for (const [spec, cases] of [
    [logs, logCases],
    [compare, compareCases],
    [locks, lockCases],
  ] as const) {
    await workspace.openDraft({ id: spec.id });
    await workspace.editDraft(spec.id, null, {
      "plugin.json": JSON.stringify({ ...spec, description: "Verified test copy" }),
      "tests/cases.json": JSON.stringify(cases),
    });
    const before = runPlugin.mock.calls.length;
    await expect(workspace.saveDraft(spec.id, null)).resolves.toBe("published");
    expect(runPlugin.mock.calls.length).toBe(before);
  }
}, 20_000);
