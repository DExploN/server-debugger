import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createContainers } from "../../src/application/containers";
import { createExecution } from "../../src/application/execute";
import { createCatalog } from "../../src/application/plugins/catalog";
import { createToolInvoker, createToolPreparation } from "../../src/application/plugins/invoke";
import { createSession } from "../../src/application/session";
import { parseManifest } from "../../src/contracts/plugin";
import { nginxLogsId } from "../../src/domain/container";
import { openAudit } from "../../src/host/audit/jsonl";
import { readPluginManifest } from "../../src/host/plugins/read";
import {
  containerCommand,
  createContainerEngine as createRemoteEngine,
} from "../../src/host/ssh/container-command";
import { gate } from "../fixtures/gate";
import { pendingRequest } from "../fixtures/session";
import { createContainerEngine, nginx } from "../fixtures/container-engine";

const logs = { kind: "logs" } as const;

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
