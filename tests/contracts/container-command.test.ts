import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createApproval } from "../../src/application/approval";
import { createContainers } from "../../src/application/containers";
import { createExecution } from "../../src/application/execute";
import { createCatalog } from "../../src/application/plugins/catalog";
import { createToolInvoker, createToolPreparation } from "../../src/application/plugins/invoke";
import { createSession, type Scope } from "../../src/application/session";
import { reviewTemplate } from "../../src/application/templates";
import { isSessionView } from "../../src/contracts/session";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import { parseManifest } from "../../src/contracts/plugin";
import { templateKey } from "../../src/domain/action";
import { containerTemplate, nginxLogsId } from "../../src/domain/container";
import { openAudit } from "../../src/host/audit/jsonl";
import { readPluginManifest } from "../../src/host/plugins/read";
import {
  containerCommand,
  createContainerEngine as createRemoteEngine,
} from "../../src/host/ssh/container-command";
import { createSshCommands } from "../../src/host/ssh/hostname";
import { gate } from "../fixtures/gate";
import { pendingRequest } from "../fixtures/session";
import { createContainerEngine, nginx } from "../fixtures/container-engine";

const restart = { kind: "restart" } as const;
const logs = { kind: "logs" } as const;

test("container commands stay pinned to one instance through access and action approvals", async () => {
  const directory = await mkdtemp(join(tmpdir(), "server-debugger-container-"));
  const target = { id: "stage", alias: "stage" };
  const session = createSession([target], "containers");
  try {
    const chatId = session.openChat("A");
    session.setServers(chatId, [target.id]);
    const scope = session.scope(chatId);
    const { engine, commands, reads, restarts, put, fingerprints } = createContainerEngine();
    const catalog = createCatalog(parseManifest);
    const manifest = await readPluginManifest(process.cwd(), nginxLogsId);
    expect(catalog.register(manifest).code).toBe("OK");
    const tool = catalog.describe(scope, nginxLogsId);
    if (!tool) throw new Error("Missing nginx tool");

    const allowedTemplates = new Set<string>();
    let access = Promise.withResolvers<string>();
    session.onChange(() => {
      const request = session.snapshot().chats.flatMap((chat) => chat.containerRequests)[0];
      if (request) access.resolve(request.requestId);
    });
    let review = Promise.withResolvers<ApprovalPrompt>();
    const approval = createApproval({
      current: (owner) => session.current(owner),
      binding: () => ({ documentId: 1, routeRevision: 1 }),
      evaluate: () => "auto",
      revise: () => undefined,
      publish: (prompt) => review.resolve(prompt),
      maxPending: 8,
      timeoutMs: 2000,
    });
    const answer = async (kind: "allow" | "deny") => {
      const prompt = await review.promise;
      review = Promise.withResolvers<ApprovalPrompt>();
      approval.decide(prompt.id, { kind });
      return prompt;
    };

    const auditOptions = {
      sessionId: scope.sessionId,
      now: Date.now,
      maxValueBytes: 1024,
      describe: () => ({ chat: "A", target: "stage" }),
    };
    const journal = await openAudit(directory, auditOptions);
    const ssh = createSshCommands({
      profile: { directory, configFile: join(directory, "config"), targets: [target] },
      sshPath: "/never-spawn-ssh",
      session,
      catalog,
      facts: () => {
        throw new Error("Expected the container preparation");
      },
      containerEngine: engine,
      isContainerTemplateAllowed: (key) => allowedTemplates.has(key),
    });
    const { containers } = ssh;
    if (!containers) throw new Error("Missing container preparation");
    const execute = createExecution({
      session,
      approval,
      audit: journal,
      executor: ssh.executor,
      authorizeReplay: (owner, key) => owner.chatId === key.chatId,
      maxPending: 8,
      prepareAction: ssh.prepareAction,
    });
    const invoke = createToolInvoker(catalog, execute);
    const key = (callId: string, owner = scope) => ({
      callId,
      sessionId: scope.sessionId,
      chatId: owner.chatId,
      profileId: "fixture",
      dialogId: "a",
      turnId: "1",
    });
    const callLogs = (
      id: string,
      args: unknown = { target: "stage", container: "nginx" },
      owner: Scope = scope,
    ) => invoke(owner, { key: key(id, owner), toolId: nginxLogsId, revision: tool.revision, args });

    expect(commands).toEqual([]);
    for (const extra of [
      { path: "/var/run/docker.sock" },
      { command: "exec" },
      { service: "nginx" },
    ]) {
      expect(await callLogs("invalid", { target: "stage", container: "nginx", ...extra })).toEqual({
        status: "denied",
        code: "INVALID",
      });
    }
    expect(commands).toEqual([]);

    const initial = callLogs("logs-1");
    const accessId = await access.promise;
    expect(isSessionView(session.snapshot())).toBe(true);
    expect(reads).toEqual([]);
    expect(approval.pendingCount()).toBe(0);
    session.decideContainer(accessId, true);

    expect(await review.promise).toMatchObject({
      effect: "read",
      delivery: "private",
      action: { containerId: nginx.id },
    });
    expect(reads).toEqual([]);
    put("stage", { ...nginx, name: "nginx-2", id: "2".repeat(64) });
    await answer("allow");
    expect(await initial).toEqual({ status: "ok" });
    expect(reads).toEqual([nginx.id]);
    expect(await callLogs("logs-1")).toEqual({ status: "ok" });
    expect(reads).toEqual([nginx.id]);

    const templateReview = reviewTemplate(
      { ...containerTemplate(logs), input: tool.input },
      (key) => {
        allowedTemplates.add(key);
      },
    );
    templateReview.allowTemplate(templateReview.key);
    expect(await callLogs("logs-2")).toEqual({ status: "ok" });
    expect(reads).toEqual([nginx.id, nginx.id]);

    const oldRef = await containers.resolveContainer(scope, "stage", "nginx", restart);
    const staleForm = execute(scope, containers.restartRequest(scope, key("old-a"), oldRef));
    await review.promise;
    const prepared = await ssh.prepareAction(
      scope,
      containers.restartRequest(scope, key("prepared-a"), oldRef),
      true,
    );
    const local = prepared.local;
    if (!local) throw new Error("Missing prepared restart");

    const bindStage = async (fingerprint: string) => {
      fingerprints.set("stage", fingerprint);
      access = Promise.withResolvers<string>();
      const resolve = containers.resolveContainer(scope, "stage", "nginx", restart);
      session.decideContainer(await access.promise, true);
      return resolve;
    };

    let ref: typeof oldRef;
    try {
      expect((await bindStage("stage-b")).id).toBe(nginx.id);
      ref = await bindStage("fixture:stage");
      expect(ref.id).toBe(nginx.id);
      await expect(answer("allow")).rejects.toThrow("Approval prompt is no longer active");
      expect((await staleForm).status).toBe("denied");
      expect(await local.start(prepared.plan)).toEqual({ status: "notSent" });
      expect(restarts).toEqual([]);
    } finally {
      await local.release();
    }
    await expect(containers.planContainer(scope, oldRef, restart)).rejects.toThrow();

    const callRestart = (id: string) =>
      execute(scope, containers.restartRequest(scope, key(id), ref));
    expect(await containers.planContainer(scope, ref, restart)).toMatchObject({ effect: "write" });
    allowedTemplates.add(templateKey(containerTemplate(restart)));
    const cancelled = callRestart("cancel-restart");
    await review.promise;
    expect(restarts).toEqual([]);
    await answer("deny");
    expect((await cancelled).status).toBe("denied");
    expect(restarts).toEqual([]);

    const confirmed = callRestart("restart");
    const prompt = await answer("allow");
    expect(prompt).toMatchObject({ effect: "write", action: { containerId: nginx.id } });
    expect(await confirmed).toEqual({ status: "ok" });
    expect(await callRestart("restart")).toEqual({ status: "ok" });
    expect(restarts).toEqual([nginx.id]);

    allowedTemplates.clear();
    const replacement = { ...nginx, id: "3".repeat(64) };
    put("stage", replacement);
    access = Promise.withResolvers<string>();
    const anotherGrant = containers.resolveContainer(scope, "stage", "nginx");
    session.decideContainer(await access.promise, true);
    const replacementRef = await anotherGrant;
    expect(replacementRef.id).toBe(replacement.id);
    put("stage", nginx);

    const replaced = callLogs("logs-replaced");
    await review.promise;
    put("stage", replacement);
    await answer("allow");
    expect((await replaced).status).toBe("denied");
    expect((await callRestart("restart-stale")).status).toBe("denied");
    expect(
      await execute(scope, containers.restartRequest(scope, key("restart"), replacementRef)),
    ).toEqual({ status: "denied", code: "ID_REUSED" });
    expect(reads).toEqual([nginx.id, nginx.id]);
    expect(restarts).toEqual([nginx.id]);
    const reopened = await openAudit(directory, auditOptions);
    const entries = await reopened.entries({ chatId, serverId: "stage" });
    expect(entries.map((entry) => entry.type === "SSH" && entry.container)).toEqual(
      ["logs", "logs", "restart"].map((operation) => ({ id: nginx.id, operation })),
    );
    expect(JSON.stringify(entries)).not.toContain("fixture private logs");

    const args = { target: "stage", container: "nginx" };
    const b = session.openChat("B");
    session.setServers(b, ["stage"]);
    access = Promise.withResolvers<string>();
    const denied = callLogs("b-1", args, session.scope(b));
    session.decideContainer(await access.promise, false);
    expect((await denied).status).toBe("denied");
    expect((await callLogs("b-2", args, session.scope(b))).status).toBe("denied");

    for (const action of ["revoke", "close"] as const) {
      const chat = session.openChat(action);
      session.setServers(chat, ["stage"]);
      access = Promise.withResolvers<string>();
      const pending = callLogs(action, args, session.scope(chat));
      const id = await access.promise;
      if (action === "close") await session.closeChat(chat);
      else session.setServers(chat, []);
      expect(() => session.decideContainer(id, true)).toThrow();
      expect((await pending).status).toBe("denied");
    }
    expect(
      commands.filter(({ text }) => !text.includes(" inspect ")).map(({ text }) => text),
    ).toEqual([
      `/usr/bin/docker --host=unix:///var/run/docker.sock container logs --since=2m --tail=50 -- ${nginx.id}`,
      `/usr/bin/docker --host=unix:///var/run/docker.sock container logs --since=2m --tail=50 -- ${nginx.id}`,
      `/usr/bin/docker --host=unix:///var/run/docker.sock container restart -- ${nginx.id}`,
    ]);
  } finally {
    await session.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("container adapter requires an explicit exact-ID transport", () => {
  expect(() =>
    Reflect.apply(createRemoteEngine, undefined, [
      () => {
        throw new Error("Route should never be opened");
      },
    ]),
  ).toThrow("Exact-ID container transport is required");
});

test("command builder rejects service-wide, file, socket and arbitrary invocation", () => {
  const ref = { ...nginx, serverId: "stage" };
  for (const operation of [
    { kind: "compose-logs", project: "shop", service: "nginx" },
    { kind: "logs", path: "/var/log/nginx/access.log" },
    { kind: "exec" },
    { kind: "socket" },
    { kind: "restart", service: "nginx" },
  ]) {
    expect(() => containerCommand(ref, operation as typeof logs)).toThrow();
  }
  expect(() => containerCommand({ ...ref, id: "nginx" }, logs)).toThrow();
  expect(() => containerCommand({ ...ref, project: "other" }, logs)).toThrow();
});

test("metadata failures and invalid names produce no access prompt", async () => {
  const { engine, commands, bad } = createContainerEngine();
  const targets = [{ id: "stage", alias: "stage" }];
  const session = createSession(targets, "containers");
  const id = session.openChat("A");
  session.setServers(id, ["stage"]);
  const scope = session.scope(id);
  const { resolveContainer } = createContainers({ session, engine, targets });
  for (const name of ["nginx\n", "--help", "nginx;other", "/var/run/docker.sock"]) {
    await expect(resolveContainer(scope, "stage", name)).rejects.toThrow();
  }
  await expect(resolveContainer(scope, "prod", "nginx")).rejects.toThrow();
  expect(commands).toEqual([]);
  bad.add("stage");
  await expect(resolveContainer(scope, "stage", "nginx")).rejects.toThrow();
  expect(session.snapshot().chats[0]?.containerRequests).toEqual([]);
  expect(commands).toHaveLength(1);
});

test.each(["waiting", "shared", "inspect"] as const)(
  "deleting nginx-logs revokes only its container access consumer (%s)",
  async (phase) => {
    const directory = await mkdtemp(join(tmpdir(), "sd-container-refresh-"));
    const target = { id: "stage", alias: "stage" };
    const session = createSession([target], "containers-refresh");
    const chat = session.openChat("Container logs");
    session.setServers(chat, [target.id]);
    const scope = session.scope(chat);
    const inspect = gate();
    const released = vi.fn();
    const { engine, reads } = createContainerEngine();
    const opened = vi.fn(async () => {
      const route = await engine(scope, target.id);
      return {
        ...route,
        async inspect(name: string) {
          if (phase === "inspect") await inspect.wait();
          return route.inspect(name);
        },
        async release() {
          released();
          await route.release();
        },
      };
    });
    const containers = createContainers({ session, targets: [target], engine: opened });
    const catalog = createCatalog(parseManifest);
    catalog.register(await readPluginManifest(process.cwd(), nginxLogsId));
    const tool = catalog.describe(scope, nginxLogsId)!;
    const audit = await openAudit(directory, {
      sessionId: scope.sessionId,
      now: Date.now,
      maxValueBytes: 1024,
      describe: () => ({ chat: "A", target: "stage" }),
    });
    const propose = vi.fn(() => Promise.resolve({ kind: "deny" } as const));
    const prepare = createToolPreparation(catalog, {
      resolveTarget: () => target,
      facts: () => {
        throw new Error("Expected the container preparation");
      },
      prepareLogs: containers.prepareLogs,
    });
    let preparationError: unknown;
    const execute = createExecution({
      session,
      audit,
      maxPending: 4,
      authorizeReplay: () => true,
      approval: { propose, consume: () => false },
      executor: {
        start() {
          throw new Error("Unexpected start");
        },
      },
      async prepareAction(owner, request, final) {
        try {
          return await prepare(owner, request, final);
        } catch (error) {
          preparationError = error;
          throw error;
        }
      },
    });
    const invoke = createToolInvoker(catalog, execute);
    const call = invoke(scope, {
      toolId: tool.id,
      revision: tool.revision,
      key: {
        profileId: "fixture",
        sessionId: scope.sessionId,
        chatId: chat,
        dialogId: "test",
        turnId: "1",
        callId: phase,
      },
      args: { target: target.alias, container: nginx.name },
    });
    try {
      const id = await Promise.race([
        phase === "inspect" ? inspect.entered : pendingRequest(session, chat, target.id, nginx.id),
        call.then((reply) => {
          throw new Error(
            `Container preparation ended before the checkpoint: ${JSON.stringify(reply)}`,
            { cause: preparationError },
          );
        }),
      ]);
      let shared: Promise<boolean> | undefined;
      if (phase === "shared") {
        const binding = session.bindContainerRoute(scope, target.id, "fixture:stage")!;
        shared = session.requestContainer(scope, target.id, nginx.id, undefined, binding);
      }
      catalog.remove(tool.id);
      inspect.release();
      expect(await call).toMatchObject({ status: "denied" });
      expect(released).toHaveBeenCalledOnce();
      expect(propose).not.toHaveBeenCalled();
      expect(reads).toEqual([]);
      if (id && shared) {
        expect(session.snapshot().chats[0]?.containerRequests).toHaveLength(1);
        session.decideContainer(id, true);
        expect(await shared).toBe(true);
      } else {
        expect(session.snapshot().chats[0]?.containerRequests).toEqual([]);
        if (id) expect(() => session.decideContainer(id, true)).toThrow();
        expect(session.containerDecisions(scope, target.id, "fixture:stage").has(nginx.id)).toBe(
          false,
        );
      }
    } finally {
      inspect.release();
      await session.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
