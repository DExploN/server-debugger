import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { createSession } from "../../src/application/session";
import { observeSshAliases } from "../../src/host/ssh/import";
import { createSystemTargetResolver } from "../../src/host/ssh/target";
import { openServerSudo } from "../../src/host/storage/server-sudo";

test("persists server settings atomically and clears a changed effective SSH endpoint", async () => {
  const home = await mkdtemp(join(tmpdir(), "server-sudo-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, ".ssh");
  const project = join(home, "project");
  const profile = join(project, "profile");
  await mkdir(directory, { mode: 0o700 });
  await mkdir(project);
  await chmod(project, 0o775);
  await mkdir(profile, { mode: 0o700 });
  const config = join(directory, "config");
  const file = join(profile, "server-sudo.json");
  const declarations = "Host stage\n HostName old.invalid\n Port 2222\n User tester\n";
  await writeFile(config, declarations, { mode: 0o600 });

  async function start() {
    const aliases = observeSshAliases(home, (snapshot) => session.updateTargets(snapshot));
    const readConfig = vi.fn(async (_file: string, args: readonly string[]) => {
      expect(args).toEqual(["-G", "--", "stage"]);
      const contents = await readFile(config, "utf8");
      return contents
        .trim()
        .toLowerCase()
        .split("\n")
        .map((line) => line.trim())
        .join("\n");
    });
    const session = createSession(aliases.snapshot(), undefined, undefined, {
      ...openServerSudo(file),
      resolve: (target, snapshot) => resolver.resolveEndpoint(target, snapshot),
      report: (error) => {
        throw error;
      },
    });
    const resolver = createSystemTargetResolver({
      system: { aliases },
      session,
      sshPath: "/usr/bin/true",
      readConfig,
    });
    await aliases.refresh();
    const chatId = session.openChat("Diagnostics");
    const draft = () => {
      const { revision, targetImport } = session.snapshot();
      return { chatId, revision, importRevision: targetImport!.revision };
    };
    const view = () => session.snapshot().targetImport?.servers[0];
    const close = async () => {
      aliases.close();
      await session.close();
    };
    onTestFinished(close);
    return { session, aliases, chatId, draft, view, close };
  }

  const first = await start();
  expect(first.view()).toEqual({ id: "stage", label: "stage", system: false, docker: false });
  const on = { id: "stage", system: true, docker: true };
  const off = { ...on, system: false, docker: false };
  const stale = first.draft();
  await first.session.applyServers({ ...stale, serverIds: [], sudo: [on] }, () => true);
  await expect(
    first.session.applyServers({ ...stale, serverIds: ["stage"], sudo: [off] }, () => true),
  ).rejects.toThrow("stale");
  await chmod(file, 0o644);
  await expect(
    first.session.applyServers({ ...first.draft(), serverIds: ["stage"], sudo: [off] }, () => true),
  ).rejects.toThrow("Unsafe profile snapshot");
  await chmod(file, 0o600);
  expect(first.session.snapshot().chats[0]?.serverIds).toEqual([]);
  expect(first.view()).toMatchObject(on);
  expect(openServerSudo(file).grants).toEqual([
    { ...on, hostname: "old.invalid", port: 2222, user: "tester" },
  ]);
  await first.close();

  const restored = await start();
  expect(restored.view()).toMatchObject(on);
  await writeFile(config, declarations.replace("Port 2222", "Port 2223"));
  await restored.aliases.refresh();
  await vi.waitFor(() => expect(restored.view()).toMatchObject(off));
  expect(openServerSudo(file).grants).toEqual([]);

  await restored.session.applyServers(
    { ...restored.draft(), serverIds: ["stage"], sudo: [on] },
    () => true,
  );
  await writeFile(config, 'Host "invalid\n');
  await restored.aliases.refresh();
  await restored.session.applyServers(
    { ...restored.draft(), serverIds: ["stage"], sudo: [{ ...on, docker: false }] },
    () => true,
  );
  expect(restored.session.authorizedTargets(restored.session.scope(restored.chatId)).size).toBe(0);
  await expect(
    restored.session.applyServers(
      { ...restored.draft(), serverIds: ["stage"], sudo: [on] },
      () => true,
    ),
  ).rejects.toThrow("unavailable");
  expect(restored.view()).toMatchObject({ ...on, docker: false });
  await restored.close();
  const offline = await start();
  expect(offline.view()).toMatchObject({ ...on, docker: false });
  await expect(
    offline.session.applyServers(
      { ...offline.draft(), serverIds: ["stage"], sudo: [off] },
      () => true,
    ),
  ).rejects.toThrow("unavailable target");
  await offline.session.applyServers(
    { ...offline.draft(), serverIds: [], sudo: [off] },
    () => true,
  );
  expect(offline.view()).toBeUndefined();
  expect(openServerSudo(file).grants).toEqual([]);
});

test("server selection works without the sudo registry and enabling sudo still fails", async () => {
  const target = { id: "stage", alias: "Stage" };
  const session = createSession({ status: "ready", revision: 1, targets: [target] });
  onTestFinished(() => session.close());
  const chatId = session.openChat("Settings");
  const settings = {
    chatId,
    serverIds: [target.id],
    sudo: [{ id: target.id, system: false, docker: false }],
    revision: session.snapshot().revision,
    importRevision: 1,
  };
  await session.applyServers(settings, () => true);
  expect(session.snapshot().chats[0]?.serverIds).toEqual([target.id]);
  await expect(
    session.applyServers(
      {
        ...settings,
        revision: session.snapshot().revision,
        serverIds: [],
        sudo: [{ id: target.id, system: true, docker: false }],
      },
      () => true,
    ),
  ).rejects.toThrow("Server settings are unavailable");
  expect(session.snapshot().chats[0]?.serverIds).toEqual([target.id]);
  expect(session.snapshot().targetImport?.servers[0]).toMatchObject(settings.sudo[0]!);
});

test("a route check clears both flags even after a concurrent partial revocation", async () => {
  const target = { id: "stage", alias: "Stage" };
  const first = { status: "ready", revision: 1, targets: [target] } as const;
  const endpoint = { hostname: "stage.invalid", port: 22, user: "tester" };
  const checked = Promise.withResolvers<typeof endpoint>();
  const save = vi.fn();
  const report = vi.fn();
  const session = createSession(first, undefined, undefined, {
    grants: [{ id: target.id, ...endpoint, system: true, docker: true }],
    save,
    resolve: () => checked.promise,
    report,
  });
  onTestFinished(() => session.close());
  const chatId = session.openChat("Settings");
  session.updateTargets({ ...first, revision: 2 });
  await session.applyServers(
    {
      chatId,
      serverIds: [],
      sudo: [{ id: target.id, system: true, docker: false }],
      revision: session.snapshot().revision,
      importRevision: 2,
    },
    () => true,
  );
  expect(session.sudoRevision(target.id, "system")).toBe(0);
  const dockerRevision = session.sudoRevision(target.id, "docker");
  expect(dockerRevision).toBeGreaterThan(0);
  const unavailable = new Error("Registry unavailable");
  save.mockImplementationOnce(() => {
    throw unavailable;
  });
  checked.resolve({ ...endpoint, port: 2222 });
  await vi.waitFor(() => expect(report).toHaveBeenCalledWith(unavailable));
  expect(session.sudoRevision(target.id, "system")).toBeGreaterThan(dockerRevision);
  expect(session.sudoRevision(target.id, "docker")).toBe(dockerRevision);
  expect(session.snapshot().targetImport?.servers[0]).toMatchObject({
    system: false,
    docker: false,
  });
  await session.applyServers(
    {
      chatId,
      serverIds: [target.id],
      sudo: [{ id: target.id, system: false, docker: false }],
      revision: session.snapshot().revision,
      importRevision: 2,
    },
    () => true,
  );
  expect(session.snapshot().chats[0]?.serverIds).toEqual([target.id]);
  expect(save).toHaveBeenCalledTimes(3);
  expect(save).toHaveBeenLastCalledWith([]);
  session.updateTargets({ ...first, revision: 3 });
  expect(session.snapshot().targetImport?.servers[0]).toMatchObject({
    system: false,
    docker: false,
  });
});
