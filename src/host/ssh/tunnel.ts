import {
  spawn as spawnProcess,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithStdioTuple,
} from "node:child_process";
import { readSync } from "node:fs";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { isDbService } from "../../contracts/database";
import type { DbTarget, Tunnel } from "../../application/db/connections";
import type { Scope, Session } from "../../application/session";
import { prepareSshDiagnostics } from "./client";
import type { PinnedTarget } from "./target";

type Reason = "DENIED" | "TUNNEL" | "FORWARD_DENIED" | "DB_UNREACHABLE" | "TIMEOUT" | "BIND";
type Spawn = (
  file: string,
  args: readonly string[],
  options: SpawnOptionsWithStdioTuple<"pipe", "pipe", "pipe">,
) => ChildProcessWithoutNullStreams;
const host = "127.0.0.1";
const maxChannels = 32;
const establishmentMs = 10_000;
const drainMs = 2_000;
const cancelMs = 2_000;
const diagnosticsLimit = 64 * 1024;

interface ChannelObservation {
  reason?: Reason | undefined;
  release(): void;
}

const channelObservers = new WeakMap<Tunnel["endpoint"], (socket: Socket) => ChannelObservation>();

export function observeTunnelChannel(endpoint: Tunnel["endpoint"], socket: Socket) {
  return channelObservers.get(endpoint)?.(socket);
}

interface PostgresChannel extends ChannelObservation {
  arm(pid: number, secret: number): void;
  cancel(): Promise<void>;
}

const postgresChannels = new WeakMap<Tunnel["endpoint"], (socket: Socket) => PostgresChannel>();

export function trackPostgresChannel(endpoint: Tunnel["endpoint"], socket: Socket) {
  return postgresChannels.get(endpoint)?.(socket);
}

export function trackHttpChannel(endpoint: Tunnel["endpoint"], socket: Socket) {
  const observation = observeTunnelChannel(endpoint, socket);
  if (observation) socket.once("close", observation.release);
  return observation;
}

function failure(reason: Reason) {
  return Object.assign(new Error(reason), { code: reason, reason });
}

type ForwardRoute = Pick<PinnedTarget, "sshPath" | "args" | "alias" | "env">;

function forward(
  target: ForwardRoute,
  destination: DbTarget,
  spawn: Spawn,
  current: () => boolean,
  socket?: Socket,
  rejected?: (reason: Reason) => void,
  cancellation?: Buffer,
) {
  let child: ChildProcessWithoutNullStreams | undefined;
  let reason: Reason | undefined;
  let confirmed = false;
  let probeStopped = false;
  let signalRequested = false;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let writeTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => stop("TIMEOUT"), cancellation ? cancelMs : establishmentMs);

  function terminate() {
    if (
      signalRequested ||
      child?.pid === undefined ||
      child.exitCode !== null ||
      child.signalCode !== null
    )
      return false;
    signalRequested = true;
    return child.kill("SIGKILL");
  }

  function stop(cause: Reason = "TUNNEL") {
    if (reason) return;
    reason = cause;
    if (!confirmed) rejected?.(cause);
    clearTimeout(timer);
    clearTimeout(drainTimer);
    clearWriteDeadline();
    if (socket && child) {
      socket.unpipe(child.stdin);
      child.stdout.unpipe(socket);
      child.stdin.destroy();
    }
    // A paused stdout can withhold close even after the child has exited.
    child?.stdout.resume();
    socket?.destroy();
    terminate();
  }

  function beginDrain() {
    if (reason) return;
    drainTimer ??= setTimeout(() => {
      if (socket) stop("TIMEOUT");
      else probeStopped = terminate();
    }, drainMs);
  }

  function checkWriteBackpressure() {
    if (!reason && child?.stdin.writableNeedDrain) {
      writeTimer ??= setTimeout(() => stop("TIMEOUT"), drainMs);
    }
  }

  function clearWriteDeadline() {
    clearTimeout(writeTimer);
    writeTimer = undefined;
  }

  socket?.once("end", beginDrain);
  socket?.once("close", () => stop());

  const done = run().finally(() => {
    clearTimeout(timer);
    clearWriteDeadline();
    socket?.off("end", beginDrain);
    socket?.off("data", checkWriteBackpressure);
    if (!socket) clearTimeout(drainTimer);
    else if (!reason && !socket.destroyed) {
      beginDrain();
      socket.destroySoon();
    }
  });

  async function run(): Promise<Reason | undefined> {
    const diagnostics = await prepareSshDiagnostics();
    try {
      if (reason || !current() || socket?.destroyed) return reason ?? "DENIED";
      // -W opens one direct-tcpip channel. Only the private OpenSSH log establishes readiness.
      const processChild = spawn(
        target.sshPath,
        [
          ...target.args,
          "-o",
          "ClearAllForwardings=yes",
          "-o",
          "LogLevel=DEBUG2",
          "-E",
          `/proc/${process.pid}/fd/${diagnostics.fd}`,
          "-W",
          `${destination.service}:${destination.port}`,
          "--",
          target.alias,
        ],
        { shell: false, env: target.env, stdio: ["pipe", "pipe", "pipe"] },
      );
      child = processChild;
      let bytes = 0;
      let partial = "";
      const chunk = Buffer.alloc(4096);

      function readDiagnostics(final = false) {
        let sawConfirmation = false;
        try {
          for (let scanned = 0; scanned < diagnosticsLimit;) {
            const size = readSync(diagnostics.fd, chunk, 0, chunk.length, null);
            if (!size) break;
            scanned += size;
            if (confirmed && socket) continue;
            bytes += size;
            if (bytes > diagnosticsLimit) {
              stop();
              break;
            }
            const lines = (partial + chunk.toString("utf8", 0, size)).split("\n");
            partial = lines.pop()!;
            for (const line of lines) {
              if (/^debug2: channel 0: open confirm rwindow \d+ rmax \d+\r?$/.test(line)) {
                sawConfirmation = true;
              } else if (/^channel 0: open failed: administratively prohibited: /.test(line)) {
                stop("FORWARD_DENIED");
              } else if (/^channel 0: open failed: connect failed: /.test(line)) {
                stop("DB_UNREACHABLE");
              }
            }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EAGAIN") stop();
        }
        if (!sawConfirmation || confirmed || reason) return;
        confirmed = true;
        if (!cancellation) clearTimeout(timer);
        if (final) return;
        if (socket) {
          if (!current() || socket.destroyed) {
            stop("DENIED");
            return;
          }
          processChild.stdin.on("drain", clearWriteDeadline);
          socket.pipe(processChild.stdin);
          socket.on("data", checkWriteBackpressure);
          processChild.stdout.pipe(socket);
        } else {
          if (!cancellation) beginDrain();
          processChild.stdin.end(cancellation);
        }
      }

      processChild.stderr.resume();
      processChild.on("error", () => stop());
      processChild.stdin.on("error", () => stop());
      processChild.stdout.on("error", () => stop());
      processChild.stderr.on("error", () => stop());
      if (socket) processChild.once("exit", beginDrain);
      else processChild.stdout.resume();
      const poll = setInterval(readDiagnostics, 25);
      try {
        const { code, signal } = await new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>((resolve) => processChild.once("close", (code, signal) => resolve({ code, signal })));
        readDiagnostics(true);
        const probeTerminated = probeStopped && signal === "SIGKILL";
        return reason ?? (confirmed && (code === 0 || probeTerminated) ? undefined : "TUNNEL");
      } finally {
        clearInterval(poll);
      }
    } finally {
      await diagnostics.close();
    }
  }

  return { done, stop };
}

export function createTunnelAdapter({
  session,
  targets,
  resolveTarget,
  spawn = spawnProcess,
  listenPort = 0,
}: {
  session: Pick<Session, "current" | "own">;
  targets: readonly DbTarget[];
  resolveTarget: (scope: Scope, id: string) => Promise<PinnedTarget>;
  spawn?: Spawn;
  listenPort?: number;
}) {
  const allowed = targets.map((target) => Object.freeze({ ...target }));
  return async function openTunnel(scope: Scope, target: DbTarget): Promise<Tunnel> {
    const enrolled = allowed.find(
      (item) =>
        item.serverId === target.serverId &&
        item.engine === target.engine &&
        item.service === target.service &&
        item.port === target.port &&
        item.database === target.database,
    );
    if (!session.current(scope) || !enrolled) throw failure("DENIED");
    const destination = enrolled;
    if (
      !isDbService(destination.service) ||
      !Number.isInteger(destination.port) ||
      destination.port < 1 ||
      destination.port > 65535
    ) {
      throw failure("DENIED");
    }

    const sockets = new Set<Socket>();
    const channels = new Set<ReturnType<typeof forward>>();
    const observed = new Map<Socket, ChannelObservation>();
    const postgres = new Map<Socket, PostgresChannel>();
    let pinned: PinnedTarget | undefined;
    let ready = false;
    let closed = false;
    let cleanup: Promise<void> | undefined;
    const server = createServer({ pauseOnConnect: true, allowHalfOpen: true }, accept);
    const opening = Promise.resolve().then(open);
    const disown = session.own(scope, async () => {
      await opening.catch(() => {});
      await close();
    });
    const unsubscribe = scope.signal.subscribe(() => {
      if (ready) void close().catch(() => {});
      else stopTraffic("DENIED");
    });

    function stopTraffic(reason?: Reason) {
      for (const channel of channels) channel.stop(reason);
      for (const socket of sockets) socket.destroy();
    }

    function start(route: PinnedTarget, socket?: Socket, onReject?: (reason: Reason) => void) {
      if (closed || !session.current(scope)) throw failure("DENIED");
      const channel = forward(
        route,
        destination,
        spawn,
        () => !closed && session.current(scope),
        socket,
        onReject,
      );
      channels.add(channel);
      const forget = () => {
        channels.delete(channel);
      };
      void channel.done.then(forget, forget);
      return channel;
    }

    function accept(socket: Socket) {
      socket.on("error", () => socket.destroy());
      if (!ready || closed || !pinned || channels.size >= maxChannels) {
        socket.destroy();
        return;
      }
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      try {
        const tracked = [...observed].find(
          ([client]) => client.localPort === socket.remotePort,
        )?.[1];
        start(pinned, socket, (reason) => {
          if (tracked) tracked.reason = reason;
        });
      } catch {
        socket.destroy();
      }
    }

    async function open() {
      try {
        pinned = await resolveTarget(scope, destination.serverId);
      } catch {
        throw failure(session.current(scope) ? "TUNNEL" : "DENIED");
      }
      if (!session.current(scope)) throw failure("DENIED");
      try {
        const listening = once(server, "listening");
        server.listen({ port: listenPort, host, exclusive: true });
        await listening;
      } catch {
        throw failure("BIND");
      }
      const address = server.address();
      if (!address || typeof address === "string" || address.address !== host)
        throw failure("BIND");
      let reason: Reason | undefined;
      try {
        reason = await start(pinned).done;
      } catch {
        throw failure(session.current(scope) ? "TUNNEL" : "DENIED");
      }
      if (reason) throw failure(reason);
      if (closed || !session.current(scope)) throw failure("DENIED");
      ready = true;
      const endpoint = Object.freeze({ host, port: address.port });
      channelObservers.set(endpoint, observe);
      if (destination.engine === "postgres") postgresChannels.set(endpoint, track);
      return Object.freeze({
        endpoint,
        get closed() {
          return closed;
        },
        close,
      });
    }

    function observe(socket: Socket): ChannelObservation {
      if (closed || !session.current(scope)) throw failure("DENIED");
      const handle: ChannelObservation = {
        release: () => {
          observed.delete(socket);
        },
      };
      observed.set(socket, handle);
      return handle;
    }

    function track(socket: Socket): PostgresChannel {
      const observation = observe(socket);
      let request: { route: ForwardRoute; packet: Buffer } | undefined;
      let cancelling: Promise<void> | undefined;
      const handle: PostgresChannel = {
        get reason() {
          return observation.reason;
        },
        arm(pid, secret) {
          if (closed || !session.current(scope)) throw failure("DENIED");
          if (
            !pinned ||
            request ||
            cancelling ||
            !Number.isInteger(pid) ||
            !Number.isInteger(secret)
          ) {
            throw failure("TUNNEL");
          }
          // Capture the pinned route while authorised. Only this backend's
          // fixed CancelRequest may use it once the scope has been revoked.
          const { sshPath, args, alias, env } = pinned;
          const packet = Buffer.alloc(16);
          packet.writeInt32BE(16, 0);
          packet.writeInt32BE(80877102, 4); // PostgreSQL CancelRequest
          packet.writeInt32BE(pid, 8);
          packet.writeInt32BE(secret, 12);
          request = { route: { sshPath, args, alias, env }, packet };
        },
        cancel() {
          if (!request) return cancelling ?? Promise.resolve();
          const { route, packet } = request;
          request = undefined;
          const channel = forward(
            route,
            destination,
            spawn,
            () => true,
            undefined,
            undefined,
            packet,
          );
          return (cancelling = channel.done.then(
            () => {},
            () => {},
          ));
        },
        release() {
          request = undefined;
          observation.release();
          postgres.delete(socket);
        },
      };
      postgres.set(socket, handle);
      return handle;
    }

    function close() {
      if (cleanup) return cleanup;
      closed = true;
      unsubscribe();
      const cancellations = [...postgres.values()].map((channel) => channel.cancel());
      stopTraffic();
      return (cleanup = Promise.resolve().then(async () => {
        const stopped = server.listening
          ? new Promise<void>((resolve, reject) => {
              server.close((error) => (error ? reject(error) : resolve()));
            })
          : Promise.resolve();
        try {
          const results = await Promise.allSettled([
            stopped,
            ...cancellations,
            ...[...channels].map(({ done }) => done),
          ]);
          const errors = results.flatMap((result) =>
            result.status === "rejected" ? [result.reason as unknown] : [],
          );
          if (errors.length) throw new AggregateError(errors, "Tunnel cleanup failed");
        } finally {
          try {
            await pinned?.release();
          } finally {
            disown();
          }
        }
      }));
    }

    server.on("error", () => {
      if (ready) void close().catch(() => {});
    });
    try {
      return await opening;
    } catch (error) {
      await close();
      throw error;
    }
  };
}
