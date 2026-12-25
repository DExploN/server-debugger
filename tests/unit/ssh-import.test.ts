import { mkdir, mkdtemp, open, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test as base, vi } from "vitest";
import { observeSshAliases } from "../../src/host/ssh/import";

vi.mock("node:fs/promises", { spy: true });

const test = base.extend<{ home: string }>({
  home: async ({ task: _task }, run) => {
    const home = await mkdtemp(join(tmpdir(), "ssh-import-"));
    try {
      await run(home);
    } finally {
      vi.restoreAllMocks();
      vi.clearAllMocks();
      vi.useRealTimers();
      await rm(home, { recursive: true, force: true });
    }
  },
});

test("imports explicit aliases across applicable Includes without opening keys", async ({
  home,
}) => {
  const directory = join(home, ".ssh");
  await mkdir(join(directory, "config parts", "deep"), { recursive: true });
  await writeFile(
    join(directory, "config"),
    [
      'Include "config parts/base"',
      "hOsT = Prod stage !old *.example masked !masked # comment",
      "HostName route.invalid",
      "IdentityFile key",
      "ProxyJump bastion",
      "Host * !blocked",
      'Include "config parts/deep/site[12].conf"',
      "Match originalhost=match-ok,!blocked",
      'Include "config parts/match"',
      'Match exec "touch never-run"',
      'Include "config parts/exec"',
      "Match final all",
      'Include "config parts/exec"',
      "Match canonical all",
      'Include "config parts/exec"',
      "Host *",
      "Include ~/.ssh/config\\ parts/global",
    ].join("\n"),
  );
  await writeFile(join(directory, "config parts/base"), "Host base prod\nHostName base.invalid\n");
  await writeFile(
    join(directory, "config parts/deep/site1.conf"),
    'Host nested blocked *\nInclude "config parts/end"\n',
  );
  await writeFile(join(directory, "config parts/deep/site3.conf"), "Host ignored\n");
  await writeFile(join(directory, "config parts/end"), "Host nested other\n");
  await writeFile(join(directory, "config parts/match"), "Host match-ok match-no\n");
  await writeFile(join(directory, "config parts/exec"), "Host hidden elsewhere\n");
  await writeFile(
    join(directory, "config parts/global"),
    "Host elsewhere # visible without Match\n",
  );
  await writeFile(join(directory, "key"), "synthetic private material", { mode: 0o000 });
  const source = observeSshAliases(home, vi.fn());
  try {
    const snapshot = await source.refresh();
    expect(snapshot.status).toBe("ready");
    expect(snapshot.targets.map(({ id }) => id)).toEqual([
      "base",
      "prod",
      "stage",
      "nested",
      "other",
      "match-ok",
      "elsewhere",
    ]);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.targets)).toBe(true);
    expect(snapshot.targets.every(Object.isFrozen)).toBe(true);
    expect(vi.mocked(open).mock.calls.map(([path]) => path)).not.toContain(join(directory, "key"));
  } finally {
    source.close();
  }
});

test("observes glob creation replacement and deletion and rechecks before an effect", async ({
  home,
}) => {
  const directory = join(home, ".ssh");
  const config = join(directory, "config");
  const child = join(directory, "aliases.conf");
  vi.useFakeTimers();
  const created = Promise.withResolvers<void>();
  const source = observeSshAliases(home, (snapshot) => {
    if (snapshot.targets.length) created.resolve();
  });
  try {
    const empty = await source.refresh();
    expect(empty).toMatchObject({ status: "ready", targets: [] });
    await mkdir(directory);
    await writeFile(config, "Include *.conf\n");
    const unmatched = await source.refresh();
    expect(unmatched).toMatchObject({ status: "ready", targets: [] });
    await writeFile(child, "Host prod\nHostName first.invalid\n");
    await vi.advanceTimersByTimeAsync(1000);
    await created.promise;
    const first = source.snapshot();
    expect(first.targets).toEqual([{ id: "prod", alias: "prod" }]);

    await writeFile(join(directory, "replacement"), "Host prod\nHostName second.invalid\n");
    await rename(join(directory, "replacement"), child);
    const second = await source.refresh();
    expect(second.targets).toEqual(first.targets);
    expect(second.revision).toBeGreaterThan(first.revision);
    await rm(child);
    expect(source.snapshot()).toBe(second);
    const current = await source.refresh();
    expect(current).toMatchObject({ status: "ready", targets: [] });
    expect(current.revision).toBeGreaterThan(second.revision);
    await rm(config);
    expect(await source.refresh()).toMatchObject({ status: "ready", targets: [] });
  } finally {
    source.close();
  }
});

test("reports safe failure reasons for unreadable and cyclic Includes and recovers", async ({
  home,
}) => {
  const directory = join(home, ".ssh");
  const config = join(directory, "config");
  const child = join(directory, "private.conf");
  await mkdir(directory);
  await writeFile(config, "Host stable\n");
  const source = observeSshAliases(home, vi.fn());
  try {
    const good = await source.refresh();
    await writeFile(config, "Host partial\nHost *\nInclude private.conf\n");
    await writeFile(child, "Host private-name\n", { mode: 0o000 });
    const unreadable = await source.refresh();
    expect(unreadable).toEqual({
      status: "unavailable",
      reason: "unreadable",
      targets: good.targets,
      revision: good.revision + 1,
    });
    await rm(child);
    await writeFile(child, "Include config\n");
    expect(await source.refresh()).toMatchObject({
      status: "unavailable",
      reason: "invalid-config",
      targets: good.targets,
    });
    await writeFile(child, 'Host "unfinished\n');
    expect(await source.refresh()).toMatchObject({
      status: "unavailable",
      reason: "invalid-config",
      targets: good.targets,
    });
    await writeFile(child, "Host restored\n");
    expect(await source.refresh()).toMatchObject({
      status: "ready",
      targets: [
        { id: "partial", alias: "partial" },
        { id: "restored", alias: "restored" },
      ],
    });
  } finally {
    source.close();
  }
});

test("discards a superseded read and closes polling during an in-flight read", async ({ home }) => {
  const directory = join(home, ".ssh");
  const config = join(directory, "config");
  await mkdir(directory);
  await writeFile(config, "Host original\n");
  vi.useFakeTimers();
  const changed = vi.fn();
  const { stat: read } =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  function delayStat() {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.mocked(stat).mockImplementationOnce(async (...args) => {
      const captured = await read(...args);
      entered.resolve();
      await release.promise;
      return captured;
    });
    return { entered: entered.promise, release: release.resolve };
  }
  const first = delayStat();
  const source = observeSshAliases(home, changed);
  try {
    await first.entered;
    await writeFile(config, "Host replacement\n");
    const latest = source.refresh();
    first.release();
    expect(await latest).toMatchObject({
      status: "ready",
      targets: [{ id: "replacement", alias: "replacement" }],
    });
    expect(changed).toHaveBeenCalledTimes(1);

    const second = delayStat();
    const pending = source.refresh();
    try {
      await second.entered;
      source.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      second.release();
    }
    expect(await pending).toMatchObject({ status: "unavailable", reason: "closed" });
    expect(changed).toHaveBeenCalledTimes(1);
  } finally {
    first.release();
    source.close();
  }
});

test("rechecks previously read files and glob directories before publishing", async ({ home }) => {
  const directory = join(home, ".ssh");
  const config = join(directory, "config");
  const child = join(directory, "first.conf");
  await mkdir(directory);
  await writeFile(config, "Host original\nHost *\nInclude *.conf\n");
  await writeFile(child, "Host child\n");
  const { open: read } =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const source = observeSshAliases(home, vi.fn());
  try {
    const baseline = await source.refresh();
    expect(baseline.targets.map(({ id }) => id)).toEqual(["original", "child"]);
    for (const change of [
      () => writeFile(join(directory, "extra.conf"), "Host extra\n"),
      async () => {
        const replacement = join(home, "replacement");
        await writeFile(replacement, "Host current\n");
        await rename(replacement, config);
      },
    ]) {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      vi.mocked(open).mockImplementation(async (...args) => {
        if (args[0] === child) {
          entered.resolve();
          await release.promise;
        }
        return read(...args);
      });
      const pending = source.refresh();
      try {
        await entered.promise;
        await change();
      } finally {
        release.resolve();
      }
      expect(await pending).toMatchObject({ status: "unavailable", targets: expect.any(Array) });
      expect((await source.refresh()).status).toBe("ready");
    }
    expect(source.snapshot().targets.map(({ id }) => id)).toEqual(["current"]);
  } finally {
    source.close();
  }
});

test("resolves Include paths through the OS and blocks known identities before opening", async ({
  home,
}) => {
  const directory = join(home, ".ssh");
  const config = join(directory, "config");
  const key = join(directory, "keys/private");
  const alias = join(directory, "key-link.conf");
  await mkdir(join(directory, "nested/sub"), { recursive: true });
  await mkdir(join(directory, "keys"));
  await writeFile(join(directory, "other.conf"), "Host wrong\n");
  await writeFile(join(directory, "nested/other.conf"), "Host right\n");
  await symlink("nested/sub", join(directory, "link"));
  await writeFile(config, "Include missing/../other.conf link/../other.conf\n");
  const source = observeSshAliases(home, vi.fn());
  try {
    expect((await source.refresh()).targets.map(({ id }) => id)).toEqual(["right"]);
    await writeFile(key, "synthetic private material\n", { mode: 0o600 });
    await symlink(key, alias);
    await writeFile(config, "Include key-*.conf\nIdentityFile keys/private\n");
    expect(await source.refresh()).toMatchObject({
      status: "unavailable",
      reason: "invalid-config",
    });
    const paths = vi.mocked(open).mock.calls.map(([path]) => path);
    expect(paths).not.toContain(key);
    expect(paths).not.toContain(alias);
  } finally {
    source.close();
  }
});
