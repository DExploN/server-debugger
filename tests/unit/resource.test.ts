import { ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import { createApproval } from "../../src/application/approval";
import { createExecution } from "../../src/application/execute";
import { createCatalog } from "../../src/application/plugins/catalog";
import { createToolInvoker } from "../../src/application/plugins/invoke";
import { createSession } from "../../src/application/session";
import { parseManifest } from "../../src/contracts/plugin";
import {
  permits,
  resourceAccess,
  type ResourceBoundary,
  type ResourceProof,
} from "../../src/domain/resource";
import { openAudit } from "../../src/host/audit/jsonl";
import { createSshCommands } from "../../src/host/ssh/hostname";

type Spawn = NonNullable<Parameters<typeof createSshCommands>[0]["spawn"]>;

function successfulSsh(stdoutText: string) {
  const stdout = new PassThrough();
  const child = Object.assign(new ChildProcess(), { stdout });
  queueMicrotask(() => {
    stdout.end(Buffer.from(stdoutText));
    child.emit("close", 0, null);
  });
  return child;
}

async function withFileRead(
  spawn: Spawn,
  run: (calls: {
    raw: () => ReturnType<ReturnType<typeof createToolInvoker>>;
    typed: () => ReturnType<ReturnType<typeof createToolInvoker>>;
    readAudit: () => Promise<string>;
  }) => Promise<void>,
) {
  const directory = await mkdtemp("/tmp/resource-");
  const target = { id: "server-1", alias: "test-prod" };
  const session = createSession([target], "resource-test");
  try {
    const identity = join(directory, "identity");
    const knownHosts = join(directory, "known_hosts");
    await Promise.all([
      writeFile(
        join(directory, "config"),
        `Host test-prod\n    HostName server-1.invalid\n    User tester\n    IdentityFile ${identity}\n    UserKnownHostsFile ${knownHosts}\n`,
        { mode: 0o600 },
      ),
      writeFile(identity, "synthetic identity\n", { mode: 0o600 }),
      writeFile(knownHosts, "synthetic host key\n", { mode: 0o600 }),
    ]);
    const catalog = createCatalog(parseManifest);
    async function register(plugin: "cat" | "ssh-exec") {
      const manifest: unknown = JSON.parse(
        await readFile(
          new URL(`../../src/main/stock-plugins/${plugin}/plugin.json`, import.meta.url),
          "utf8",
        ),
      );
      const registered = catalog.register(manifest);
      if (registered.code !== "OK") throw new Error(registered.message);
      return registered.tool;
    }
    const cat = await register("cat");
    const sshCommand = await register("ssh-exec");
    const chat = session.openChat("File reads");
    session.setServers(chat, [target.id]);
    const scope = session.scope(chat);
    const path = "/var/log/nginx/access-log";
    const facts: Parameters<typeof createSshCommands>[0]["facts"] = () => ({
      targetIds: new Set([target.id]),
      grants: { serverIds: new Set([target.id]), containerDecisions: new Map() },
      resourceAccess: (resource) =>
        resource.kind === "file" && resource.path === path ? "allow" : "deny",
      isTemplateAllowed: () => false,
    });
    const approval = createApproval({
      current: (candidate) => session.current(candidate),
      binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
      evaluate: () => "auto",
      revise: () => undefined,
      publish(prompt) {
        approval.decide(prompt.id, { kind: "allow" });
      },
      maxPending: 1,
      timeoutMs: 2000,
    });
    const audit = await openAudit(directory, {
      sessionId: scope.sessionId,
      now: Date.now,
      maxValueBytes: 1024,
      describe: () => ({ chat: "File reads", target: target.id }),
    });
    const ssh = createSshCommands({
      session,
      catalog,
      facts,
      profile: { directory, configFile: "config", targets: [target] },
      sshPath: "/usr/bin/true",
      async readConfig(_file, args) {
        const config = await readFile(args[args.indexOf("-F") + 1]!, "utf8");
        const identity = /^identityfile (.+)$/im.exec(config)?.[1];
        const knownHosts = /^userknownhostsfile (.+)$/im.exec(config)?.[1];
        if (!identity || !knownHosts) throw new Error("Expected pinned SSH resources");
        return [
          "host test-prod",
          "hostname server-1.invalid",
          "user tester",
          "port 2222",
          `identityfile ${identity}`,
          `userknownhostsfile ${knownHosts}`,
          "globalknownhostsfile /dev/null",
          "hostkeyalias server-1",
          "identitiesonly yes",
          "identityagent none",
          "batchmode yes",
          "stricthostkeychecking true",
          "updatehostkeys false",
          "",
        ].join("\n");
      },
      spawn,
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
    const invoke = createToolInvoker(catalog, execute, { session });
    const call = (tool: { id: string; revision: string }, args: unknown) =>
      invoke(scope, {
        key: {
          profileId: "resource-test",
          sessionId: scope.sessionId,
          chatId: chat,
          dialogId: "resource-test",
          turnId: "turn-1",
          callId: tool.id,
        },
        toolId: tool.id,
        revision: tool.revision,
        args,
      });
    await run({
      raw: () =>
        call(sshCommand, {
          target: target.alias,
          command: `/usr/bin/cat ${path}`,
          purpose: "Read fixture",
          details: "cat prints the file",
        }),
      typed: () => call(cat, { target: target.alias, args: ["/outside/it's ; $(literal) | >"] }),
      readAudit: () =>
        readFile(join(directory, "logs", scope.sessionId, chat, `${target.id}.jsonl`), "utf8"),
    });
  } finally {
    try {
      await session.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

test("a filesystem grant without transport proof cannot open a file", async () => {
  const spawn = vi.fn<Spawn>(() => {
    throw new Error("No proof-capable transport");
  });
  await withFileRead(spawn, async ({ raw }) => {
    expect(await raw()).toEqual({ status: "denied", code: "PREPARE_FAILED" });
    expect(spawn).not.toHaveBeenCalled();
  });
});

test("cat keeps successful output private without an output classifier", async () => {
  const marker = "PRIVATE_CAT_OUTPUT_MARKER";
  const spawn = vi.fn<Spawn>(() => successfulSsh(`${marker}\n`));
  await withFileRead(spawn, async ({ typed, readAudit }) => {
    const reply = await typed();
    expect(reply.status).toBe("ok");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.lastCall?.[1].at(-1)).toBe(
      "exec cat -- '/outside/it'\\''s ; $(literal) | >'",
    );
    const journal = await readAudit();
    expect(JSON.stringify(reply)).not.toContain(marker);
    expect(journal).not.toContain(marker);
  });
});

test("a lexical denial takes precedence over missing evidence", () => {
  const boundary = {
    targetId: "server-1",
    namespace: { kind: "host", id: "server-1" },
    root: "/var/log/nginx",
    exclusions: ["/var/log/nginx/restricted"],
  } satisfies ResourceBoundary;
  for (const path of [
    "/var/log/nginx-other/access.log",
    "/home/tester/paths-alias/access.log",
    "/var/log/nginx/restricted/access.log",
    "/var/log/nginx/../access.log",
    "/var/log/nginx/access.log\0",
  ]) {
    const unresolved = { boundary, path, op: "read" } as const;
    expect(resourceAccess(unresolved, "read"), path).toBe("deny");
    expect(permits(unresolved, "read"), path).toBe(false);
  }

  const unresolved = { boundary, path: "/var/log/nginx/access.log", op: "read" } as const;
  expect(resourceAccess(unresolved, "read")).toBe("unknown");
  expect(permits(unresolved, "read")).toBe(false);
  expect(resourceAccess(unresolved, "write")).toBe("deny");
});

test("create requires a matching container parent and proof of absence", () => {
  const root = "/var/log/nginx";
  const path = `${root}/new.log`;
  const namespace = { kind: "container", id: "nginx-1" } as const;
  const proof = {
    boundary: { targetId: "server-1", namespace, root, exclusions: [] },
    path,
    op: "create",
    evidence: {
      targetId: "server-1",
      namespace,
      parent: { path: root, id: "directory-1" },
      object: null,
      symlinks: "none",
      mount: "same",
      basis: "held",
    },
  } satisfies ResourceProof;
  expect(permits(proof, "create")).toBe(true);

  const { parent, object: absent, ...withoutParentOrObject } = proof.evidence;
  expect(
    resourceAccess({ ...proof, evidence: { ...withoutParentOrObject, parent } }, "create"),
  ).toBe("unknown");
  expect(
    resourceAccess({ ...proof, evidence: { ...withoutParentOrObject, object: absent } }, "create"),
  ).toBe("unknown");

  for (const mismatch of [
    { targetId: "server-2" },
    { namespace: { kind: "host", id: namespace.id } },
    { namespace: { kind: "container", id: "nginx-2" } },
    { parent: { ...parent, path: "/var/log" } },
    { object: { path, id: "file-1", kind: "file", links: 1 } },
  ] as const) {
    expect(
      resourceAccess({ ...proof, evidence: { ...proof.evidence, ...mismatch } }, "create"),
    ).toBe("deny");
  }
});
