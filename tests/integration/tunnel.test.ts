import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { registerHooks } from "node:module";
import { createServer, createConnection } from "node:net";
import { test } from "node:test";
import type { DbTarget } from "../../src/application/db/connections";

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(
      /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier) ? `${specifier}.ts` : specifier,
      context,
    );
  },
});
const [
  { createConnections },
  { createSession },
  { openSsh, prepareSshDiagnostics },
  { createTargetResolver },
  { createTunnelAdapter },
] = await Promise.all([
  import("../../src/application/db/connections"),
  import("../../src/application/session"),
  import("../../src/host/ssh/client"),
  import("../../src/host/ssh/target"),
  import("../../src/host/ssh/tunnel"),
]).finally(() => hook.deregister());

const server = { id: "server-1", alias: "test-prod" };
const postgres: DbTarget = {
  serverId: server.id,
  engine: "postgres",
  service: "postgres",
  port: 5432,
  database: "postgres",
};

async function postgresResponds(socket: ReturnType<typeof createConnection>) {
  // PostgreSQL SSLRequest proves the wire route without SQL or login credentials.
  const packet = Buffer.alloc(8);
  packet.writeInt32BE(8);
  packet.writeInt32BE(80877103, 4);
  const reply = once(socket, "data", { signal: AbortSignal.timeout(8_000) });
  socket.write(packet);
  assert.deepEqual((await reply)[0], Buffer.from("N"));
}

await test("only via allowed jump", { timeout: 45_000 }, async (t) => {
  const phase = process.env.SD_TUNNEL_CASE;
  assert.ok(phase === "allowed" || phase === "down");
  const session = createSession([server]);
  function chat(title: string) {
    const id = session.openChat(title);
    session.setServers(id, [server.id]);
    return session.scope(id);
  }
  const a = chat("A");
  const b = chat("B");
  const resolveTarget = createTargetResolver({
    profile: { directory: "/home/node/.ssh", configFile: "config", targets: [server] },
    sshPath: "/usr/bin/ssh",
    session,
  });
  const active = new Set<number>();
  let startsAfterARevoked = 0;
  const trackedSpawn: NonNullable<Parameters<typeof createTunnelAdapter>[0]["spawn"]> = (
    file,
    argv,
    options,
  ) => {
    const child = spawn(file, argv, options);
    const pid = child.pid;
    assert.ok(pid);
    active.add(pid);
    child.once("close", () => active.delete(pid));
    return child;
  };
  const ports = { session, resolveTarget, targets: [postgres], spawn: trackedSpawn };
  const openTunnel = createTunnelAdapter(ports);
  const release = Promise.withResolvers<void>();
  t.after(async () => {
    release.resolve();
    await session.close();
  });

  async function hostname() {
    const pinned = await resolveTarget(b, server.id);
    try {
      const result = await openSsh(
        pinned,
        "/usr/bin/hostname",
        await prepareSshDiagnostics(),
        (file, argv, options) => {
          assert.ok(argv.includes("ClearAllForwardings=yes"));
          assert.ok(!argv.some((arg) => ["-L", "-R", "-W", "-D"].includes(arg)));
          return spawn(file, argv, options);
        },
        b.signal,
      );
      assert.equal(result.status, "exited");
      assert.equal(result.code, 0);
      assert.match(result.stdout, /^\S+\n$/);
    } finally {
      await pinned.release();
    }
  }

  if (phase === "down") {
    await assert.rejects(openTunnel(a, postgres), { reason: "DB_UNREACHABLE" });
    await hostname();
    assert.equal(active.size, 0);
    return;
  }

  const wrong = { ...postgres, service: "127.0.0.1", port: 2222 };
  await assert.rejects(openTunnel(a, wrong), { reason: "DENIED" });
  assert.equal(active.size, 0);
  // Exercise the server restriction independently with an otherwise trusted control pair.
  const control = createTunnelAdapter({ ...ports, targets: [wrong] });
  await assert.rejects(control(a, wrong), { reason: "FORWARD_DENIED" });
  assert.equal(active.size, 0);

  let foreignConnections = 0;
  let foreignBytes = 0;
  const foreign = createServer((socket) => {
    foreignConnections++;
    socket.on("data", (chunk) => {
      foreignBytes += chunk.length;
    });
    socket.setTimeout(1000, () => socket.destroy());
  });
  foreign.listen(0, "127.0.0.1");
  await once(foreign, "listening");
  try {
    const address = foreign.address();
    assert.ok(address && typeof address !== "string");
    const conflict = createTunnelAdapter({ ...ports, listenPort: address.port });
    await assert.rejects(conflict(a, postgres), { reason: "BIND" });
    assert.deepEqual([foreignConnections, foreignBytes, active.size], [0, 0, 0]);
  } finally {
    const closed = once(foreign, "close");
    foreign.close();
    await closed;
  }

  const entered = Promise.withResolvers<void>();
  const late = createTunnelAdapter({
    ...ports,
    spawn(file, argv, options) {
      if (a.signal.revoked) startsAfterARevoked++;
      return trackedSpawn(file, argv, options);
    },
    async resolveTarget(scope, id) {
      const pinned = await resolveTarget(scope, id);
      entered.resolve();
      await release.promise;
      return pinned;
    },
  });
  const openA = createTunnelAdapter({
    ...ports,
    spawn(file, argv, options) {
      if (a.signal.revoked) startsAfterARevoked++;
      return trackedSpawn(file, argv, options);
    },
  });
  const connections = createConnections(session, (scope, target) =>
    (scope === a ? openA : openTunnel)(scope, target),
  );
  const [idA, idB] = await Promise.all([
    connections.connect(a, postgres),
    connections.connect(b, postgres),
  ]);
  assert.throws(() => connections.connection(b, idA), { code: "DENIED" });
  const endpointA = connections.connection(a, idA).endpoint;
  const endpointB = connections.connection(b, idB).endpoint;
  assert.deepEqual([endpointA.host, endpointB.host], ["127.0.0.1", "127.0.0.1"]);
  assert.notEqual(endpointA.port, endpointB.port);

  const socketA = createConnection(endpointA);
  const socketB = createConnection(endpointB);
  t.after(() => {
    socketA.destroy();
    socketB.destroy();
  });
  await Promise.all([postgresResponds(socketA), postgresResponds(socketB)]);
  const running = [...active];
  assert.equal(running.length, 2);
  const pending = late(a, postgres);
  const rejected = assert.rejects(pending, { reason: "DENIED" });
  await entered.promise;
  const closing = session.closeChat(a.chatId);
  assert.equal(a.signal.revoked, true);
  release.resolve();
  await Promise.all([closing, rejected]);
  assert.throws(() => connections.connection(a, idA), { code: "DENIED" });
  const listenerProbe = createConnection(endpointA);
  try {
    const [error] = await once(listenerProbe, "error", { signal: AbortSignal.timeout(3_000) });
    assert.equal(error.code, "ECONNREFUSED");
  } finally {
    listenerProbe.destroy();
  }
  assert.equal(active.size, 1);
  assert.ok([...active].every((pid) => running.includes(pid)));
  assert.equal(connections.connection(b, idB).endpoint, endpointB);
  const again = createConnection(endpointB);
  try {
    await postgresResponds(again);
  } finally {
    again.destroy();
  }
  await hostname();
  await session.close();
  assert.equal(active.size, 0);
  assert.equal(startsAfterARevoked, 0);
});
