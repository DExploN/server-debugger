import hostname from "../../src/main/stock-plugins/hostname/plugin.json";
import { expect, test, vi } from "vitest";
import { createCatalog } from "../../src/application/plugins/catalog";
import { createRefresh } from "../../src/application/plugins/refresh";
import type { Scope } from "../../src/application/session";
import { parseManifest } from "../../src/contracts/plugin";
import { watchPlugins } from "../../src/host/plugins/watch";
import { version, versionDirectory, versionedId } from "../fixtures/plugins/versions";

const scope = {} as Scope;

test("never mix revisions", async () => {
  const files = await versionDirectory();
  const catalog = createCatalog(parseManifest);
  const report = vi.fn();
  const pairs: string[][] = [];
  const slow = Promise.withResolvers<void>();
  const building = Promise.withResolvers<void>();
  const older = version(2);
  const newest = version(3);
  const deleted = version(4);
  const removing = Promise.withResolvers<void>();
  const finishing = Promise.withResolvers<void>();
  const one = version(1);
  const decode = new TextDecoder();
  await files.install(one);

  catalog.subscribe(() => {
    const tool = catalog.describe(scope, versionedId);
    if (!tool) return;
    const lease = catalog.acquire(tool.id, tool.revision);
    pairs.push([tool.description, lease?.value.bundle?.modules.index ?? "missing"]);
    lease?.release();
  });
  const watch = watchPlugins({
    projectRoot: files.root,
    catalog,
    report,
    intervalMs: 60_000,
    async build(source) {
      const input = decode.decode(source.files["index.ts"]);
      if (input === older.files["index.ts"]) {
        building.resolve();
        await slow.promise;
      }
      if (input === deleted.files["index.ts"]) {
        removing.resolve();
        await finishing.promise;
      }
      return { entry: "index", modules: { index: /code\d/.exec(input)?.[0] ?? "broken" } };
    },
    runPlugin: (bundle) => Promise.resolve({ ok: true, stdout: bundle.modules.index ?? "" }),
  });
  try {
    await watch.ready;
    const first = catalog.describe(scope, versionedId)!;
    const lease = catalog.acquire(first.id, first.revision)!;
    const approval = catalog.actionGuard(first.id, first.revision);
    const cancelled = vi.fn();
    const unsubscribe = approval.subscribe(cancelled);

    // Complete scans on both sides of the pause. Neither mixed snapshot reaches the builder.
    await files.write("plugin.json", JSON.stringify(older.manifest));
    await watch.scan();
    await watch.scan();
    expect(catalog.describe(scope, versionedId)).toEqual(first);
    expect(report).toHaveBeenCalledWith(versionedId, "INPUT_MISMATCH");
    expect(cancelled).not.toHaveBeenCalled();
    await files.install(older);
    const olderScan = watch.scan();
    await building.promise;

    for (const [path, value] of Object.entries(newest.files)) await files.write(path, value);
    await watch.scan();
    await watch.scan();
    expect(catalog.describe(scope, versionedId)).toEqual(first);
    await files.install(newest);
    await watch.scan();
    expect(cancelled).toHaveBeenCalledOnce();
    unsubscribe();
    expect(approval.current()).toBe(false);
    slow.resolve();
    await olderScan;

    const broken = version(5, 'export default () => "wrong"');
    await files.install(broken);
    await watch.scan();
    expect(report).toHaveBeenCalledWith(versionedId, "CONTRACT_FAILED");
    expect(catalog.describe(scope, versionedId)?.description).toBe("schema3");

    await files.install(deleted);
    const deletingScan = watch.scan();
    await removing.promise;
    await files.removeBundle();
    await watch.scan();
    expect(catalog.describe(scope, versionedId)).toBeUndefined();
    finishing.resolve();
    await deletingScan;
    expect(catalog.describe(scope, versionedId)).toBeUndefined();
    expect(lease.value.bundle?.modules.index).toBe("code1");
    lease.release();
    expect(pairs).toEqual([
      ["schema1", "code1"],
      ["schema3", "code3"],
    ]);
  } finally {
    slow.resolve();
    finishing.resolve();
    await watch.close();
    await files.close();
  }
});

test("retired implementation is released exactly once after its last call", async () => {
  const dispose = vi.fn();
  const registry = createRefresh<{ revision: string }>(dispose);
  const previous = { revision: "old" };
  registry.publish("id", previous);
  const a = registry.acquire("id", "old")!;
  const b = registry.acquire("id", "old")!;
  await registry.refresh(
    "id",
    () => Promise.resolve({ revision: "new" }),
    () => Promise.resolve(true),
  );
  a.release();
  a.release();
  expect(dispose).not.toHaveBeenCalled();
  expect(registry.acquire("id", "old")).toBeUndefined();
  b.release();
  b.release();
  expect(dispose).toHaveBeenCalledExactlyOnceWith(previous);
});

test("temporary isolation failure retries the unchanged candidate with a bounded rate", async () => {
  const files = await versionDirectory();
  const catalog = createCatalog(parseManifest);
  const runPlugin = vi.fn<NonNullable<Parameters<typeof watchPlugins>[0]["runPlugin"]>>(() =>
    Promise.resolve({ ok: true, stdout: "code1" }),
  );
  runPlugin.mockImplementationOnce(() =>
    Promise.resolve({ ok: false, code: "ISOLATION_UNAVAILABLE" }),
  );
  let time = 0;
  await files.install(version(1));
  const watch = watchPlugins({
    projectRoot: files.root,
    catalog,
    report: vi.fn(),
    runPlugin,
    now: () => time,
    intervalMs: 60_000,
    build: () => Promise.resolve({ entry: "fixture", modules: {} }),
  });
  try {
    await watch.ready;
    expect(catalog.describe(scope, versionedId)).toBeUndefined();
    time = 999;
    await watch.scan();
    expect(runPlugin).toHaveBeenCalledOnce();
    time++;
    await watch.scan();
    expect(runPlugin).toHaveBeenCalledTimes(2);
    expect(catalog.describe(scope, versionedId)?.description).toBe("schema1");
  } finally {
    await watch.close();
    await files.close();
  }
});

test.each(["pipeline", "container-restart"])(
  "disk manifests cannot claim reserved ID %s",
  async (id) => {
    const files = await versionDirectory(id);
    const catalog = createCatalog(parseManifest);
    const report = vi.fn();
    await files.write("plugin.json", JSON.stringify({ ...hostname, id }));
    const watch = watchPlugins({ projectRoot: files.root, catalog, report, intervalMs: 60_000 });
    try {
      await watch.ready;
      expect(report).toHaveBeenCalledWith(id, "INVALID_MANIFEST");
      expect(catalog.describe(scope, id)).toBeUndefined();
      const compiled = version(1);
      compiled.manifest.id = id;
      await files.install(compiled);
      await watch.scan();
      expect(catalog.describe(scope, id)).toBeUndefined();
    } finally {
      await watch.close();
      await files.close();
    }
  },
);
