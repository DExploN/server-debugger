import { ChildProcess } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, test as base, vi } from "vitest";
import { createApproval } from "../../src/application/approval";
import { createExecution } from "../../src/application/execute";
import { createCatalog, sshExecId } from "../../src/application/plugins/catalog";
import { createToolInvoker } from "../../src/application/plugins/invoke";
import { createSession } from "../../src/application/session";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import { parseManifest } from "../../src/contracts/plugin";
import { evaluate } from "../../src/domain/policy";
import { openAudit } from "../../src/host/audit/jsonl";
import { openSsh, prepareSshDiagnostics } from "../../src/host/ssh/client";
import { createSshCommands, createSshHostname } from "../../src/host/ssh/hostname";
import { createTargetResolver, loadSshProfile } from "../../src/host/ssh/target";

const target = { id: "server-1", alias: "test-prod" };
const test = base.extend<{ directory: string }>({
  directory: async ({ task: _task }, run) => {
    const directory = await mkdtemp(join(tmpdir(), "ssh-target-"));
    try {
      await run(directory);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
});

async function fixture(directory: string, config: string) {
  const configPath = join(directory, "config");
  const knownHosts = join(directory, "known_hosts");
  const trust = Buffer.from("synthetic trust fixture\n");
  await writeFile(knownHosts, trust, { mode: 0o600 });
  await writeFile(join(directory, "id_ed25519"), "synthetic identity fixture\n", { mode: 0o600 });
  const writeConfig = (content: string) =>
    writeFile(
      configPath,
      `${content}    HostName server-1.invalid
    User tester
    IdentityFile ${directory}/id_ed25519
    UserKnownHostsFile ${knownHosts}
`,
      { mode: 0o600 },
    );
  await writeConfig(config);
  await writeFile(join(directory, "targets.json"), JSON.stringify([target]), { mode: 0o600 });

  const profile = await loadSshProfile(directory);
  const session = createSession(profile.targets, "ssh-target");
  const chat = session.openChat("SSH");
  session.setServers(chat, [target.id]);
  const scope = session.scope(chat);
  const facts = () => ({
    targetIds: new Set(profile.targets.map(({ id }) => id)),
    grants: {
      serverIds: new Set(session.snapshot().chats.find(({ id }) => id === chat)?.serverIds),
      containerDecisions: new Map(),
    },
    resourceAccess: () => "deny" as const,
    isTemplateAllowed: () => false,
  });
  const shown = Promise.withResolvers<ApprovalPrompt>();
  const publish = vi.fn(shown.resolve);
  const approval = createApproval({
    current: (scope) => session.current(scope),
    binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
    evaluate: (plan) => evaluate(plan, facts()),
    revise: () => undefined,
    publish,
    maxPending: 1,
    timeoutMs: 2000,
  });
  const catalog = createCatalog(parseManifest);
  const raw: Record<string, unknown> = JSON.parse(
    await readFile(
      new URL("../../src/main/stock-plugins/hostname/plugin.json", import.meta.url),
      "utf8",
    ),
  );
  const { allowedArgs: _allowedArgs, ...legacy } = raw;
  const registered = catalog.register({ ...legacy, id: "hostname.legacy" });
  if (registered.code !== "OK") throw new Error(registered.message);

  const audit = await openAudit(directory, {
    sessionId: scope.sessionId,
    now: Date.now,
    maxValueBytes: 1024,
    describe: () => ({ chat: "SSH", target: target.alias }),
  });
  // Model only the effective values from ssh -G. No SSH binary is run in these tests.
  const readConfig = vi.fn(async (_file: string, args: readonly string[]) => {
    const path = args[args.indexOf("-F") + 1];
    if (!args.includes("-G") || !args.includes("-F") || !path) {
      throw new Error("Expected an explicit profile for ssh -G");
    }
    const config = await readFile(path, "utf8");
    const port = /^port (\d+)$/im.exec(config)?.[1] ?? "2222";
    const identity = /^identityfile (.+)$/im.exec(config)?.[1];
    const trustFile = /^userknownhostsfile (.+)$/im.exec(config)?.[1];
    if (!identity || !trustFile) throw new Error("Expected pinned SSH resources");
    return `host ${target.alias}
hostname server-1.invalid
user tester
port ${port}
identityfile ${identity}
userknownhostsfile ${trustFile}
globalknownhostsfile /dev/null
hostkeyalias server-1
identitiesonly yes
identityagent none
batchmode yes
stricthostkeychecking true
updatehostkeys false
`;
  });
  const spawnWork = vi.fn<NonNullable<Parameters<typeof createSshHostname>[0]["spawn"]>>(() => {
    throw new Error("Unexpected work connection");
  });
  const ssh = createSshHostname({
    profile,
    sshPath: "/usr/bin/true",
    session,
    catalog,
    facts,
    readConfig,
    spawn: spawnWork,
  });
  const execute = createExecution({
    ...ssh,
    session,
    audit,
    approval,
    maxPending: 1,
    authorizeReplay: (caller, key) =>
      caller.sessionId === key.sessionId && caller.chatId === key.chatId,
  });
  const invokeTool = createToolInvoker(catalog, execute);
  return {
    invoke: (alias = target.alias) =>
      invokeTool(scope, {
        key: {
          profileId: "synthetic",
          sessionId: scope.sessionId,
          chatId: chat,
          dialogId: "ssh-target",
          turnId: "turn-1",
          callId: alias,
        },
        toolId: registered.tool.id,
        revision: registered.tool.revision,
        args: { target: alias },
      }),
    profile,
    facts,
    catalog,
    approval,
    shown: shown.promise,
    publish,
    spawnWork,
    readConfig,
    writeConfig,
    session,
    chat,
    audit,
    async expectNoExecution() {
      expect(spawnWork).not.toHaveBeenCalled();
      expect(await audit.entries({})).toEqual([]);
      expect(await audit.unresolved()).toEqual([]);
      expect(await readFile(knownHosts)).toEqual(trust);
    },
  };
}

test("wildcard is not enrollment", async ({ directory }) => {
  const ssh = await fixture(directory, "Host *\n");
  try {
    expect(await ssh.invoke("unregistered")).toMatchObject({ status: "denied" });
    expect(await ssh.invoke()).toMatchObject({ status: "denied" });
    expect(ssh.readConfig).not.toHaveBeenCalled();
    expect(ssh.publish).not.toHaveBeenCalled();
    await ssh.expectNoExecution();
  } finally {
    await ssh.session.close();
  }
});

async function startHostname(ssh: Awaited<ReturnType<typeof fixture>>) {
  const child = Object.assign(new ChildProcess(), {
    pid: 1,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const killed = Promise.withResolvers<"kill">();
  const kill = vi.spyOn(child, "kill").mockImplementation(() => {
    killed.resolve("kill");
    return true;
  });
  const spawned = Promise.withResolvers<readonly string[]>();
  ssh.spawnWork.mockImplementationOnce((_file, args) => {
    spawned.resolve(args);
    return child;
  });
  const pending = ssh.invoke();
  const prompt = await Promise.race([ssh.shown, pending.then(() => undefined)]);
  if (!prompt) throw new Error("Hostname completed before asking for approval");
  ssh.approval.decide(prompt.id, { kind: "allow" });
  const args = await Promise.race([spawned.promise, pending.then(() => undefined)]);
  if (!args) throw new Error("Hostname completed before spawning the test process");

  const pathFor = (option: string) => {
    const index = args.indexOf(option);
    const path = args[index + 1];
    if (index < 0 || !path) throw new Error(`Missing SSH option ${option}`);
    return path;
  };

  return { child, kill, killed: killed.promise, pending, pathFor };
}

test("closing the chat stops SSH and waits for close before releasing its descriptors", async ({
  directory,
}) => {
  const ssh = await fixture(directory, "Host test-prod\n");
  try {
    const { child, kill, killed, pending, pathFor } = await startHostname(ssh);
    const closed = vi.fn(() => "closed" as const);
    const closing = ssh.session.closeChat(ssh.chat).then(closed);
    try {
      const paths = ["-F", "-E"].map(pathFor);
      let descriptors: Awaited<ReturnType<typeof stat>>[];
      try {
        expect(await Promise.race([killed, closing])).toBe("kill");
        expect(kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
        child.emit("exit", null, "SIGKILL");
        descriptors = await Promise.all(paths.map((path) => stat(path)));
        expect(descriptors[0]?.isFile()).toBe(true);
        expect(descriptors[1]?.isFIFO()).toBe(true);
        expect(closed).not.toHaveBeenCalled();
      } finally {
        child.stdout.end();
        child.stderr.end();
        child.emit("close", null, "SIGKILL");
      }
      await closing;
      for (const [index, path] of paths.entries()) {
        const before = descriptors[index];
        // The audit writer can reuse the descriptor number as soon as SSH releases it.
        const after = await stat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        });
        expect([after?.dev, after?.ino]).not.toEqual([before?.dev, before?.ino]);
      }
    } finally {
      await pending;
    }
  } finally {
    await ssh.session.close();
  }
});

test("ambiguous local diagnostics leave SSH exit 255 unknown", async ({ directory }) => {
  const ssh = await fixture(directory, "Host test-prod\n");
  try {
    const { child, pending, pathFor } = await startHostname(ssh);
    try {
      await writeFile(
        pathFor("-E"),
        "No ED25519 host key is known for server-1 and you have requested strict checking.\n" +
          "Connection closed by remote host.\n" +
          "Host key verification failed.\n",
      );
    } finally {
      child.stdout.end();
      child.stderr.end();
      child.emit("close", 255, null);
    }
    expect(await pending).toEqual({ status: "unknown" });
    expect(await ssh.audit.entries({})).toMatchObject([{ status: "unknown" }]);
  } finally {
    await ssh.session.close();
  }
});

test.for([
  ["malformed JSON", "[", SyntaxError],
  ["invalid schema", JSON.stringify([target, { ...target, alias: 42 }]), /Invalid SSH target/],
  [
    "duplicate ID",
    JSON.stringify([target, { ...target, alias: "test-stage" }]),
    /Duplicate SSH target ID/,
  ],
] as const)(
  "rejects a targets.json with %s during profile loading",
  async ([_name, json, error], { directory }) => {
    await writeFile(join(directory, "config"), "Host test-prod\n", { mode: 0o600 });
    await writeFile(join(directory, "targets.json"), json, { mode: 0o600 });
    await expect(loadSshProfile(directory)).rejects.toThrow(error);
  },
);

test.for([
  ["symbolic", symlink],
  ["hard", link],
] as const)("rejects a %s link at targets.json", async ([_kind, createLink], { directory }) => {
  const original = join(directory, "targets.source");
  await writeFile(original, JSON.stringify([target]), { mode: 0o600 });
  await writeFile(join(directory, "config"), "Host test-prod\n", { mode: 0o600 });
  await createLink(original, join(directory, "targets.json"));
  await expect(loadSshProfile(directory)).rejects.toThrow(/ELOOP|Unsafe SSH profile file/);
});

test.for(["file link", "directory link", "absolute path", "parent path"] as const)(
  "refuses an Include using a %s before ssh -G",
  async (kind, { directory }) => {
    const profile = join(directory, "profile");
    const outside = join(directory, "profile-other");
    await mkdir(profile, { mode: 0o700 });
    await mkdir(outside, { mode: 0o700 });
    const external = join(outside, "extra.conf");
    await writeFile(external, "# synthetic include\n", { mode: 0o600 });
    await symlink(external, join(profile, "linked.conf"));
    await symlink(outside, join(profile, "linked-directory"));

    const path = {
      "file link": "linked.conf",
      "directory link": "linked-directory/extra.conf",
      "absolute path": external,
      "parent path": "../profile-other/extra.conf",
    }[kind];
    const ssh = await fixture(profile, `Include ${path}\nHost test-prod\n`);
    try {
      expect(await ssh.invoke()).toMatchObject({ status: "denied", code: "PREPARE_FAILED" });
      expect(ssh.readConfig).not.toHaveBeenCalled();
      expect(ssh.publish).not.toHaveBeenCalled();
      await ssh.expectNoExecution();
    } finally {
      await ssh.session.close();
    }
  },
);

test("a port change after the approval prompt invalidates consent", async ({ directory }) => {
  const ssh = await fixture(directory, "Host test-prod\n    Port 2222\n");
  try {
    const pending = ssh.invoke();
    const prompt = await Promise.race([ssh.shown, pending.then(() => undefined)]);
    if (!prompt) throw new Error("Hostname completed before asking for approval");
    expect(prompt.targetIds).toEqual([target.id]);
    expect(ssh.readConfig).toHaveBeenCalled();
    expect(ssh.spawnWork).not.toHaveBeenCalled();
    await ssh.writeConfig("Host test-prod\n    Port 2223\n");
    ssh.approval.decide(prompt.id, { kind: "allow" });
    expect(await pending).toMatchObject({ status: "denied" });
    await ssh.expectNoExecution();
  } finally {
    await ssh.session.close();
  }
});

test("a prepared SSH request cannot launch after the chat deselects its target", async ({
  directory,
}) => {
  const run = await fixture(directory, "Host test-prod\n");
  try {
    const resolve = createTargetResolver({
      profile: run.profile,
      sshPath: "/usr/bin/true",
      session: run.session,
      readConfig: run.readConfig,
    });
    const pinned = await resolve(run.session.scope(run.chat), target.id);
    try {
      const request = Object.freeze({ target: pinned, command: "/usr/bin/hostname" });
      const diagnostics = await prepareSshDiagnostics();
      run.session.setServers(run.chat, []);
      expect(await openSsh(request, diagnostics, run.spawnWork)).toEqual({
        status: "notStarted",
        code: "PERMISSION",
      });
      expect(diagnostics.fd).toBe(-1);
      await run.expectNoExecution();
    } finally {
      await pinned.release();
    }
  } finally {
    await run.session.close();
  }
});

test("rejects an executable directive in a nested Include before ssh -G", async ({ directory }) => {
  await writeFile(join(directory, "outer.conf"), `Include ${directory}/inner.conf\n`, {
    mode: 0o600,
  });
  await writeFile(join(directory, "inner.conf"), 'Match exec "/usr/bin/true"\n', { mode: 0o600 });
  const ssh = await fixture(directory, `Include ${directory}/outer.conf\nHost test-prod\n`);
  try {
    expect(await ssh.invoke()).toMatchObject({ status: "denied" });
    expect(ssh.readConfig).not.toHaveBeenCalled();
    expect(ssh.publish).not.toHaveBeenCalled();
    await ssh.expectNoExecution();
  } finally {
    await ssh.session.close();
  }
});

test("free-form SSH does not offer an override for a denied container ID", async ({
  directory,
}) => {
  const run = await fixture(directory, "Host test-prod\n");
  try {
    const scope = run.session.scope(run.chat);
    const { id, alias } = target;
    const containerId = "1".repeat(64);
    const ports = {
      profile: run.profile,
      sshPath: "/usr/bin/true",
      session: run.session,
      catalog: run.catalog,
      facts: run.facts,
      readConfig: run.readConfig,
      spawn: run.spawnWork,
    };
    const pinned = await createTargetResolver(ports)(scope, id);
    const fingerprint = pinned.nodeFingerprint ?? pinned.fingerprint;
    await pinned.release();
    const binding = run.session.bindContainerRoute(scope, id, fingerprint);
    if (!binding) throw new Error("Missing binding");
    const deny = run.session.requestContainer(scope, id, containerId, undefined, binding);
    const request = run.session.snapshot().chats[0]?.containerRequests[0];
    if (!request) throw new Error("Missing request");
    run.session.decideContainer(request.requestId, false);
    expect(await deny).toBe(false);

    const manifest: unknown = JSON.parse(
      await readFile(
        new URL("../../src/main/stock-plugins/ssh-exec/plugin.json", import.meta.url),
        "utf8",
      ),
    );
    const tool = run.catalog.register(manifest);
    if (tool.code !== "OK" || !tool.tool.revision) throw new Error("Missing shell tool");
    const execution = createExecution({
      ...createSshCommands(ports),
      session: run.session,
      audit: run.audit,
      approval: run.approval,
      maxPending: 1,
      authorizeReplay: () => true,
    });
    const invokeTool = createToolInvoker(run.catalog, execution);
    expect(
      await invokeTool(scope, {
        toolId: sshExecId,
        revision: tool.tool.revision,
        key: {
          profileId: "fixture",
          sessionId: scope.sessionId,
          chatId: scope.chatId,
          dialogId: "test",
          turnId: "1",
          callId: "text",
        },
        args: {
          target: alias,
          command: `/usr/bin/docker container logs -- "${containerId}"`,
          purpose: "Read fixture logs",
          details: "docker container logs reads the selected instance",
        },
      }),
    ).toMatchObject({ status: "denied" });
    expect(run.publish).not.toHaveBeenCalled();
    await run.expectNoExecution();
  } finally {
    await run.session.close();
  }
});
