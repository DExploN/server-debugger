import { spawn } from "node:child_process";
import { once } from "node:events";
import { createConnection } from "node:net";
import { expect, test, vi } from "vitest";
import {
  createConnections,
  type DbTarget,
  type Tunnel,
} from "../../src/application/db/connections";
import { createTunnelAdapter } from "../../src/host/ssh/tunnel";
import { createSession } from "../../src/application/session";

const target: DbTarget = {
  serverId: "prod",
  engine: "postgres",
  service: "postgres",
  port: 5432,
  database: "shop",
};

test("late opening belongs to the revoked scope until it is cleaned up", async () => {
  const session = createSession([{ id: "prod", alias: "test-prod" }]);
  const chat = session.openChat("A");
  const other = session.openChat("B");
  const scope = session.scope(chat);
  const opened = Promise.withResolvers<Tunnel>();
  const entered = Promise.withResolvers<void>();
  const close = vi.fn(async () => {});
  const connections = createConnections(session, () => {
    entered.resolve();
    return opened.promise;
  });
  const pending = connections.connect(scope, target);
  const denied = expect(pending).rejects.toMatchObject({ code: "DENIED" });
  await entered.promise;
  const closed = session.closeChat(chat);
  const cleaned = vi.fn();
  const finished = closed.then(cleaned);
  await Promise.resolve();
  expect(cleaned).not.toHaveBeenCalled();
  opened.resolve({ endpoint: { host: "127.0.0.1", port: 12345 }, closed: false, close });
  await denied;
  await finished;
  expect(close).toHaveBeenCalledTimes(1);
  expect(() => connections.connection(session.scope(other), "missing")).toThrow("DENIED");
  await session.close();
});

test("connection IDs bind to an exact generation and live tunnel", async () => {
  const session = createSession([{ id: "prod", alias: "test-prod" }]);
  const a = session.openChat("A");
  const b = session.openChat("B");
  session.setServers(a, ["prod"]);
  session.setServers(b, ["prod"]);
  const scope = session.scope(a);
  const close = vi.fn(async () => {});
  const tunnel = { endpoint: { host: "127.0.0.1", port: 13456 }, closed: false, close } as const;
  const open = vi.fn(async () => tunnel);
  const connections = createConnections(session, open);
  const id = await connections.connect(scope, target);
  expect(connections.connection(scope, id)).toEqual({ id, target, endpoint: tunnel.endpoint });
  expect(() => connections.connection(session.scope(b), id)).toThrow("DENIED");
  expect(() => connections.connection({ ...scope }, id)).toThrow("DENIED");

  session.setServers(a, []);
  expect(() => connections.connection(scope, id)).toThrow("DENIED");
  await expect(connections.connect(scope, target)).rejects.toMatchObject({ code: "DENIED" });
  expect(open).toHaveBeenCalledTimes(1);
  await session.close();
  expect(close).toHaveBeenCalledTimes(1);
});

test("failed launch and unconfirmed channels release their pinned route", async () => {
  const session = createSession([{ id: "prod", alias: "test-prod" }]);
  const chat = session.openChat("A");
  const scope = session.scope(chat);
  const release = vi.fn(async () => {});
  const entered =
    Promise.withResolvers<
      ReturnType<NonNullable<Parameters<typeof createTunnelAdapter>[0]["spawn"]>>
    >();
  const options: Parameters<typeof createTunnelAdapter>[0] = {
    targets: [target],
    session,
    async resolveTarget() {
      return {
        id: "prod",
        alias: "test-prod",
        sshPath: "/usr/bin/ssh",
        hostname: "server",
        port: 22,
        user: "tester",
        hostKeyAlias: "server",
        identityFiles: [],
        knownHostsFile: "",
        args: [],
        env: {},
        fingerprint: "",
        release,
      };
    },
  };
  const missing = createTunnelAdapter({
    ...options,
    spawn: (_file, _args, settings) => spawn("/does-not-exist", [], settings),
  });
  await expect(missing(scope, target)).rejects.toMatchObject({ reason: "TUNNEL" });
  expect(release).toHaveBeenCalledTimes(1);

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stalled = createTunnelAdapter({
    ...options,
    spawn: (_file, _args, settings) => {
      const child = spawn("/bin/sleep", ["30"], settings);
      entered.resolve(child);
      return child;
    },
  });
  try {
    const expired = expect(stalled(scope, target)).rejects.toMatchObject({ reason: "TIMEOUT" });
    const child = await entered.promise;
    await vi.advanceTimersByTimeAsync(10_000);
    await expired;
    expect(child.signalCode).toBe("SIGKILL");
    expect(release).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    await session.close();
  }
});

const confirmation = "debug2: channel 0: open confirm rwindow 1 rmax 1\n";
const refusal = "channel 0: open failed: administratively prohibited: open failed\n";

function fixture(release = async () => {}) {
  const session = createSession([{ id: "prod", alias: "test-prod" }]);
  const scope = session.scope(session.openChat("Tunnel"));
  return {
    scope,
    options: {
      targets: [target],
      session,
      async resolveTarget() {
        return {
          id: "prod",
          alias: "test-prod",
          sshPath: "/usr/bin/ssh",
          hostname: "server",
          port: 22,
          user: "tester",
          hostKeyAlias: "server",
          identityFiles: [],
          knownHostsFile: "",
          args: [],
          env: {},
          fingerprint: "",
          release,
        };
      },
    } satisfies Parameters<typeof createTunnelAdapter>[0],
  };
}

type TunnelSpawn = NonNullable<Parameters<typeof createTunnelAdapter>[0]["spawn"]>;

function fakeSsh(script: string, args: readonly string[], options: Parameters<TunnelSpawn>[2]) {
  const path = args[args.indexOf("-E") + 1] ?? "";
  return spawn(process.execPath, ["-e", script, path], options);
}

test.each([
  { trusted: false, exit: 0, reason: "TUNNEL" },
  { trusted: false, exit: 255, reason: "TUNNEL" },
  { trusted: true, exit: 255, reason: "FORWARD_DENIED" },
  { trusted: true, exit: 255, reason: "TUNNEL" },
])(
  "rejects mixed channel diagnostics (private log = $trusted, exit = $exit, reason = $reason)",
  async (mode) => {
    const { scope, options } = fixture();
    const open = createTunnelAdapter({
      ...options,
      spawn: (_file, args, settings) =>
        fakeSsh(
          `const lines = ${JSON.stringify(confirmation + (mode.trusted && mode.reason === "TUNNEL" ? "" : refusal))};
       if (${mode.trusted}) require('node:fs').appendFileSync(process.argv[1], lines);
       else require('node:fs').writeSync(2, lines);
       process.exit(${mode.exit});`,
          args,
          settings,
        ),
    });
    try {
      await expect(open(scope, target)).rejects.toMatchObject({ reason: mode.reason });
    } finally {
      await options.session.close();
    }
  },
);

test.each(["launch failure", "manual close"])(
  "closeChat waits for release after %s",
  async (mode) => {
    const releasing = Promise.withResolvers<void>();
    const finishRelease = Promise.withResolvers<void>();
    const release = vi.fn(() => {
      releasing.resolve();
      return finishRelease.promise;
    });
    const { scope, options } = fixture(release);
    const open = createTunnelAdapter({
      ...options,
      spawn: (_file, args, settings) =>
        mode === "launch failure"
          ? spawn("/does-not-exist", [], settings)
          : fakeSsh(
              `require('node:fs').appendFileSync(process.argv[1], ${JSON.stringify(confirmation)});`,
              args,
              settings,
            ),
    });
    const opening = open(scope, target);
    const work =
      mode === "launch failure"
        ? expect(opening).rejects.toMatchObject({ reason: "TUNNEL" })
        : opening.then((tunnel) => tunnel.close());
    try {
      await releasing.promise;
      const closed = vi.fn();
      const closing = options.session.closeChat(scope.chatId).then(closed);
      await new Promise((resolve) => setImmediate(resolve));
      expect(closed).not.toHaveBeenCalled();
      finishRelease.resolve();
      await Promise.all([work, closing]);
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      finishRelease.resolve();
      await options.session.close();
    }
  },
);

test("all 32 silent forwards after FIN are reaped and a new connection is admitted", async () => {
  const { scope, options } = fixture();
  const sockets = new Set<ReturnType<typeof createConnection>>();
  const children: Array<{ child: ReturnType<TunnelSpawn>; closed: Promise<unknown> }> = [];
  const open = createTunnelAdapter({
    ...options,
    spawn(_file, args, settings) {
      const probe = children.length === 0;
      const child = fakeSsh(
        `require('node:fs').appendFileSync(process.argv[1], ${JSON.stringify(confirmation)});
         if (!${probe}) {
           process.stdin.resume();
           process.stdin.on('end', () => process.stdout.write('EOF'));
           setInterval(() => {}, 5000);
         }`,
        args,
        settings,
      );
      children.push({ child, closed: once(child, "close") });
      return child;
    },
  });
  try {
    const tunnel = await open(scope, target);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    async function finishClientSide() {
      const socket = createConnection({ ...tunnel.endpoint, allowHalfOpen: true });
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      const closed = once(socket, "close");
      const output = once(socket, "data", { signal: AbortSignal.timeout(10_000) });
      socket.end();
      expect(String((await output)[0])).toBe("EOF");
      return { closed };
    }
    const clients = await Promise.all(Array.from({ length: 32 }, finishClientSide));
    expect(children).toHaveLength(33);
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all([...children.slice(1), ...clients].map(({ closed }) => closed));
    expect(children.slice(1).every(({ child }) => child.signalCode === "SIGKILL")).toBe(true);
    await finishClientSide();
    expect(children).toHaveLength(34);
  } finally {
    vi.useRealTimers();
    for (const socket of sockets) socket.destroy();
    await options.session.close();
  }
}, 15_000);

function openWithChild(script: string, release = vi.fn(async () => {})) {
  const { scope, options } = fixture(release);
  const started = Promise.withResolvers<ReturnType<TunnelSpawn>>();
  let probe = true;
  const open = createTunnelAdapter({
    ...options,
    spawn(_file, args, settings) {
      const child = fakeSsh(
        `require('node:fs').appendFileSync(process.argv[1], ${JSON.stringify(confirmation)});
         ${probe ? "" : script}`,
        args,
        settings,
      );
      if (!probe) started.resolve(child);
      probe = false;
      return child;
    },
  });
  return {
    open: () => open(scope, target),
    started: started.promise,
    scope,
    session: options.session,
    release,
  };
}

test.each(["FIN", "exit"])("drains blocked stdout and closes the chat after %s", async (mode) => {
  const script =
    mode === "FIN"
      ? "process.stdin.resume(); process.stdin.once('end', () => process.stdout.write(Buffer.alloc(10 * 1024 * 1024)));"
      : "process.stdout.write(Buffer.alloc(10 * 1024 * 1024), () => process.exit(0));";
  const { open, started, scope, session, release } = openWithChild(script);
  const tunnel = await open();
  const client = createConnection({ ...tunnel.endpoint, allowHalfOpen: true });
  client.pause();
  if (mode === "FIN") client.end();
  const child = await started;
  const kill = vi.spyOn(child, "kill");
  const closed = vi.fn();
  child.once("close", closed);
  try {
    await vi.waitFor(() => {
      expect(child.stdout.isPaused()).toBe(true);
      expect(child.stdout.readableLength).toBeGreaterThan(0);
    });
    if (mode === "exit") {
      // Model a child already exited while its last output is still blocked on TCP.
      child.kill("SIGKILL");
      await once(child, "exit");
      kill.mockClear();
    }
    const chatClosed = vi.fn();
    if (mode === "FIN")
      await vi.waitFor(() => expect(kill).toHaveBeenCalledOnce(), { timeout: 3_000 });
    const closing = session.closeChat(scope.chatId).then(chatClosed);
    await vi.waitFor(() => expect(chatClosed).toHaveBeenCalledOnce());
    await closing;
    expect(closed).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledTimes(mode === "FIN" ? 1 : 0);
  } finally {
    client.destroy();
    child.stdout.resume();
    await session.close();
  }
});

test("blocked SSH stdin reaches its deadline even when the socket cannot deliver end", async () => {
  const { open, started, session } = openWithChild(
    "process.stdout.write('ready'); setInterval(() => {}, 1000);",
  );
  const tunnel = await open();
  const client = createConnection(tunnel.endpoint);
  const ready = once(client, "data", { signal: AbortSignal.timeout(2_000) });
  const child = await started;
  const closed = vi.fn();
  child.once("close", closed);
  try {
    expect(String((await ready)[0])).toBe("ready");
    client.end(Buffer.alloc(1024 * 1024));
    await vi.waitFor(() => expect(child.stdin.writableNeedDrain).toBe(true));
    client.destroy();
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce(), { timeout: 3_000 });
    expect(child.signalCode).toBe("SIGKILL");
  } finally {
    client.destroy();
    child.stdout.resume();
    await session.close();
  }
});

test("revocation and transport shutdown signal a live SSH process once", async () => {
  const { open, started, scope, session, release } = openWithChild(
    "process.stdout.write('ready'); setInterval(() => {}, 1000);",
  );
  const tunnel = await open();
  const client = createConnection(tunnel.endpoint);
  const ready = once(client, "data", { signal: AbortSignal.timeout(2_000) });
  const child = await started;
  const kill = vi.spyOn(child, "kill");
  const closed = vi.fn();
  child.once("close", closed);
  try {
    await ready;
    const closing = session.closeChat(scope.chatId);
    await Promise.all([closing, tunnel.close()]);
    expect(kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(closed).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  } finally {
    client.destroy();
    child.stdout.resume();
    await session.close();
  }
});

test("resuming SSH stdin clears the stalled-write deadline", async () => {
  const { open, started, session } = openWithChild(
    `process.on('SIGUSR2', () => {
       let received = 0;
       process.stdin.on('data', chunk => {
         received += chunk.length;
         if (received === 1024 * 1024) process.stdout.write('received');
       });
     });
     process.stdout.write('ready');
     setInterval(() => {}, 1000);`,
  );
  const tunnel = await open();
  const client = createConnection(tunnel.endpoint);
  const ready = once(client, "data", { signal: AbortSignal.timeout(2_000) });
  const child = await started;
  try {
    expect(String((await ready)[0])).toBe("ready");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    client.write(Buffer.alloc(1024 * 1024));
    await vi.waitFor(() => expect(child.stdin.writableNeedDrain).toBe(true));
    const received = once(client, "data", { signal: AbortSignal.timeout(2_000) });
    expect(child.kill("SIGUSR2")).toBe(true);
    expect(String((await received)[0])).toBe("received");
    expect(child.stdin.writableNeedDrain).toBe(false);
    const kill = vi.spyOn(child, "kill");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(kill).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    client.destroy();
    await session.close();
  }
});
