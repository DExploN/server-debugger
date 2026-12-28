import { expect, test } from "vitest";
import { createContainers } from "../../src/application/containers";
import { createSession } from "../../src/application/session";
import {
  containerCommand,
  createContainerEngine as createRemoteEngine,
} from "../../src/host/ssh/container-command";
import { createContainerEngine, nginx } from "../fixtures/container-engine";

const restart = { kind: "restart" } as const;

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
    { kind: "logs" },
    { kind: "compose-logs", project: "shop", service: "nginx" },
    { kind: "logs", path: "/var/log/nginx/access.log" },
    { kind: "exec" },
    { kind: "socket" },
    { kind: "restart", service: "nginx" },
  ]) {
    expect(() => containerCommand(ref, operation as typeof restart)).toThrow();
  }
  expect(() => containerCommand({ ...ref, id: "nginx" }, restart)).toThrow();
  expect(containerCommand({ ...ref, project: "other" }, restart)).toBe(
    `/usr/bin/docker --host=unix:///var/run/docker.sock container restart -- ${ref.id}`,
  );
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
