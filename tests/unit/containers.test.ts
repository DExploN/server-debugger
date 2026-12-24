import { expect, test, vi } from "vitest";
import { createContainers } from "../../src/application/containers";
import { createSession } from "../../src/application/session";
import { createContainerEngine, nginx } from "../fixtures/container-engine";

test("container consent is chat local", async () => {
  const targets = ["stage", "prod"].map((id) => ({ id, alias: id }));
  const session = createSession(targets, "session");
  const engine = createContainerEngine();
  const containers = createContainers({ session, engine: engine.engine, targets });
  const a = session.openChat("A");
  const b = session.openChat("B");
  session.setServers(a, ["stage", "prod"]);
  session.setServers(b, ["stage"]);
  const twoRequests = Promise.withResolvers<void>();
  const originalRequest = session.requestContainer.bind(session);
  let requests = 0;
  vi.spyOn(session, "requestContainer").mockImplementation((...args) => {
    const decision = originalRequest(...args);
    if (++requests === 2) twoRequests.resolve();
    return decision;
  });
  const prompts: string[] = [];
  const seen = new Set<string>();
  let prompt = Promise.withResolvers<string>();
  session.onChange(() => {
    for (const chat of session.snapshot().chats) {
      for (const request of chat.containerRequests) {
        if (seen.has(request.requestId)) continue;
        seen.add(request.requestId);
        prompts.push(`${chat.title}/${request.serverId}/${request.containerId[0]}`);
        prompt.resolve(request.requestId);
      }
    }
  });
  async function decide(allow: boolean) {
    const requestId = await prompt.promise;
    prompt = Promise.withResolvers<string>();
    session.decideContainer(requestId, allow);
  }

  expect(engine.commands).toEqual([]);
  const first = containers.resolveContainer(session.scope(a), "stage", "nginx");
  const concurrent = containers.resolveContainer(session.scope(a), "stage", "nginx");
  await twoRequests.promise;
  expect(session.snapshot().chats[0]?.containerRequests).toEqual([
    {
      requestId: await prompt.promise,
      serverId: "stage",
      containerId: nginx.id,
      containerName: "nginx",
      reason: "Диагностировать выбранный экземпляр контейнера",
    },
  ]);
  await decide(true);
  const ref = await first;
  expect(await concurrent).toEqual(ref);
  const refused = containers.resolveContainer(session.scope(b), "stage", "nginx");
  const denied = expect(refused).rejects.toThrow();
  await decide(false);
  await denied;
  await expect(containers.resolveContainer(session.scope(b), "stage", "nginx")).rejects.toThrow();
  expect(await containers.resolveContainer(session.scope(a), "stage", "nginx")).toEqual(ref);

  const other = containers.resolveContainer(session.scope(a), "prod", "nginx");
  await decide(true);
  expect((await other).serverId).toBe("prod");

  engine.put("stage", { ...nginx, id: "2".repeat(64) });
  const replaced = containers.resolveContainer(session.scope(a), "stage", "nginx");
  const cancelled = expect(replaced).rejects.toThrow();
  const removed = await prompt.promise;
  session.setServers(a, ["prod"]);
  await cancelled;
  expect(() => session.decideContainer(removed, true)).toThrow();

  const stale = session.scope(a);
  await session.closeChat(a);
  await expect(containers.resolveContainer(stale, "prod", "nginx")).rejects.toThrow();
  expect(prompts).toEqual(["A/stage/1", "B/stage/1", "A/prod/1", "A/stage/2"]);
  expect(engine.commands.every(({ text }) => text.includes(" inspect "))).toBe(true);
});

test("changing the route while consent is pending requires a fresh decision for that server", async () => {
  const targets = ["stage", "prod"].map((id) => ({ id, alias: id }));
  const session = createSession(targets);
  const fixture = createContainerEngine();
  const containers = createContainers({ session, engine: fixture.engine, targets });
  const chat = session.openChat("A");
  session.setServers(chat, ["stage", "prod"]);
  const scope = session.scope(chat);
  let shown = Promise.withResolvers<string>();
  session.onChange(() => {
    const request = session.snapshot().chats[0]?.containerRequests[0];
    if (request) shown.resolve(request.requestId);
  });

  const prod = containers.resolveContainer(scope, "prod", "nginx");
  session.decideContainer(await shown.promise, true);
  await prod;

  shown = Promise.withResolvers<string>();
  const stage = containers.resolveContainer(scope, "stage", "nginx");
  const stale = expect(stage).rejects.toThrow("Container changed");
  const oldId = await shown.promise;
  fixture.fingerprints.set("stage", "updated-stage");
  session.decideContainer(oldId, true);
  await stale;

  shown = Promise.withResolvers<string>();
  const fresh = containers.resolveContainer(scope, "stage", "nginx");
  const newId = await shown.promise;
  expect(newId).not.toBe(oldId);
  session.decideContainer(newId, false);
  await expect(fresh).rejects.toThrow();
  await expect(containers.resolveContainer(scope, "stage", "nginx")).rejects.toThrow();
  await expect(containers.resolveContainer(scope, "prod", "nginx")).resolves.toMatchObject({
    id: nginx.id,
    serverId: "prod",
  });
});

test("closing a chat waits for initial metadata I/O and release", async () => {
  const targets = [{ id: "stage", alias: "stage" }];
  const session = createSession(targets);
  const id = session.openChat("A");
  session.setServers(id, ["stage"]);
  const scope = session.scope(id);
  const started = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<typeof nginx>();
  const releasing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const { resolveContainer } = createContainers({
    session,
    targets,
    engine: () =>
      Promise.resolve({
        fingerprint: "stage",
        inspect() {
          started.resolve();
          return complete.promise;
        },
        prepare() {
          throw new Error("Unexpected effect");
        },
        release() {
          releasing.resolve();
          return released.promise;
        },
      }),
  });
  const inspecting = expect(resolveContainer(scope, "stage", "nginx")).rejects.toThrow();
  await started.promise;
  const ended = vi.fn();
  const closed = session.closeChat(id).then(ended);
  complete.resolve(nginx);
  await releasing.promise;
  expect(ended).not.toHaveBeenCalled();
  released.resolve();
  await Promise.all([closed, inspecting]);
  expect(ended).toHaveBeenCalledOnce();
});
