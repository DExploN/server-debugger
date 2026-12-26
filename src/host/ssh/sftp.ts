import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { FileAccess, FileRef, FileTransfer } from "../../application/files";
import type { Outcome } from "../../application/audit-types";
import type { Scope } from "../../application/session";
import { hasSelectedTarget } from "../../application/targets";
import type { TerminalDispatch, TerminalOutcome } from "../../contracts/terminal";
import { permits } from "../../domain/resource";
import { resolveResource, resourceFingerprint } from "./resource";
import { createTargetResolver, type PinnedTarget } from "./target";

export const maxFileBytes = 128 * 1024;
const chunkSize = 32 * 1024;
const renameExtension = "posix-rename@openssh.com";
const statusPacket = 101;
const eof = 1;
const permissionDenied = 3;
const createFlags = 2 | 8 | 32; // WRITE | CREAT | EXCL

const u32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
};

const offset = (value: number) => Buffer.concat([u32(0), u32(value)]);
const field = (value: string | Buffer) => {
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  return Buffer.concat([u32(bytes.length), bytes]);
};

class Rejected extends Error {
  constructor(readonly status: number) {
    super("SFTP request refused");
  }
}

class FileLimit extends Error {}

function stringAt(packet: Buffer, at: number) {
  const start = at + 4;
  const end = start + packet.readUInt32BE(at);
  if (end > packet.length) throw new Error("Invalid SFTP string");
  return packet.subarray(start, end);
}

type SftpDispatch = Extract<TerminalDispatch, { kind: "sftp" }>;
type Progress = (bytes: number, total: number | null) => void;
type SftpClient = Awaited<ReturnType<typeof createSftpProtocol>>;
type RunSftp<T> = (client: SftpClient, progress: Progress, readProgress: Progress) => Promise<T>;

async function withSftp<T>(
  target: PinnedTarget,
  signal: Scope["signal"],
  dispatch: SftpDispatch,
  run: RunSftp<T>,
  outcome: (value: T) => Outcome["status"],
  onStart?: (child: ChildProcess) => void,
): Promise<T> {
  if (signal.revoked) throw new Error("SFTP scope revoked");
  const startedAt = Date.now();
  let began = performance.now();
  const child = spawn(
    target.sshPath,
    ["-s", ...target.args, "-o", "ClearAllForwardings=yes", "--", target.alias, "sftp"],
    { shell: false, env: target.env, stdio: ["pipe", "pipe", "ignore"] },
  );
  const terminal = child.pid === undefined ? undefined : target.terminal;
  let operation = terminal?.("sftp", startedAt);
  let active: SftpDispatch = { ...dispatch, direction: "read" };
  let connected = false;
  let pending = false;
  let sent = false;
  let readComplete = false;
  let status: Outcome["status"] = "error";
  let stopped: "timeout" | "cancelled" | undefined;
  let failureReason: TerminalOutcome["reason"] = null;
  function finish(phase: Outcome["status"], reason: TerminalOutcome["reason"]) {
    const unknown = pending || phase === "unknown" || stopped !== undefined;
    operation?.finish({
      status: unknown ? "unknown" : phase === "ok" ? "ok" : "error",
      delivery: sent ? "sent" : pending ? "unknown" : "not-sent",
      reason: stopped ?? (unknown ? "status-lost" : reason),
      exitCode: null,
      durationMs: Math.floor(performance.now() - began),
    });
  }
  if (onStart) child.once("spawn", () => onStart(child));
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const stop = () => {
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill("SIGKILL");
  };
  child.on("error", stop);
  child.stdin.on("error", stop);
  const timer = setTimeout(() => {
    stopped ??= "timeout";
    stop();
  }, 30_000);
  const unsubscribe = signal.subscribe(() => {
    stopped ??= "cancelled";
    stop();
  });
  try {
    const client = await createSftpProtocol(
      child.stdin,
      child.stdout,
      (requestPending, creates) => {
        if (
          requestPending &&
          creates &&
          active.direction === "read" &&
          dispatch.direction === "write"
        ) {
          finish("ok", null);
          active = dispatch;
          sent = false;
          began = performance.now();
          operation = terminal?.("sftp", Date.now());
        }
        pending = requestPending;
        if (!pending && !sent) {
          sent = true;
          operation?.sent(active);
        }
      },
    );
    connected = true;
    const value = await run(
      client,
      (bytes, total) => operation?.progress(bytes, total),
      (bytes, total) => {
        if (active.direction === "read") {
          readComplete = total !== null;
          operation?.progress(bytes, total);
        }
      },
    );
    status = outcome(value);
    return value;
  } catch (error) {
    failureReason = connected ? "io" : "connection";
    throw error;
  } finally {
    clearTimeout(timer);
    unsubscribe();
    stop();
    await closed;
    finish(
      active.direction === "read" && readComplete && status === "notSent" ? "ok" : status,
      failureReason,
    );
  }
}

export async function createSftpProtocol(
  input: NodeJS.WritableStream,
  output: AsyncIterable<Buffer>,
  onRequest?: (pending: boolean, creates: boolean) => void,
) {
  const stream = output[Symbol.asyncIterator]();
  let tail = Buffer.alloc(0);
  let nextId = 0;

  async function receive(size: number) {
    const bytes = Buffer.alloc(size);
    for (let at = 0; at < size;) {
      if (tail.length === 0) {
        const chunk = await stream.next();
        if (chunk.done) throw new Error("SFTP connection closed");
        tail = Buffer.from(chunk.value);
      }
      const count = tail.copy(bytes, at, 0, size - at);
      tail = tail.subarray(count);
      at += count;
    }
    return bytes;
  }

  async function exchange(type: number, ...parts: Buffer[]) {
    const body = Buffer.concat([Buffer.from([type]), ...parts]);
    await new Promise<void>((resolve, reject) => {
      input.write(Buffer.concat([u32(body.length), body]), (error?: Error | null) =>
        error ? reject(error) : resolve(),
      );
    });
    const length = (await receive(4)).readUInt32BE();
    if (length < 5 || length > chunkSize + 4096) throw new Error("Invalid SFTP packet size");
    return receive(length);
  }

  const version = await exchange(1, u32(3));
  if (version[0] !== 2 || version.readUInt32BE(1) !== 3) throw new Error("SFTP version 3 required");
  let canRename = false;
  for (let at = 5; at < version.length;) {
    const name = stringAt(version, at);
    const value = stringAt(version, at + 4 + name.length);
    at += 8 + name.length + value.length;
    canRename ||= name.toString() === renameExtension && value.toString() === "1";
  }

  async function request(expected: number, type: number, ...parts: Buffer[]) {
    const id = ++nextId;
    const creates = type === 3 && parts[1]?.readUInt32BE() === createFlags;
    onRequest?.(true, creates);
    const reply = await exchange(type, u32(id), ...parts);
    if (reply.readUInt32BE(1) !== id) throw new Error("Invalid SFTP response ID");
    if (reply[0] === statusPacket) {
      const status = reply.readUInt32BE(5);
      onRequest?.(false, creates);
      if (status !== 0) throw new Rejected(status);
    }
    if (reply[0] !== expected) throw new Error("Unexpected SFTP response");
    if (reply[0] !== statusPacket) onRequest?.(false, creates);
    return reply;
  }

  const status = (type: number, ...parts: Buffer[]) => request(statusPacket, type, ...parts);
  const open = async (path: string, flags: number, ...attributes: Buffer[]) =>
    field(stringAt(await request(102, 3, field(path), u32(flags), ...attributes), 5));

  async function read(
    path: string,
    current: () => boolean,
    sent?: () => void,
    progress?: Progress,
  ) {
    if (!current()) return undefined;
    const handle = await open(path, 1, u32(0));
    const chunks: Buffer[] = [];
    let length = 0;
    try {
      for (;;) {
        if (!current()) return undefined;
        const limit = Math.min(chunkSize, maxFileBytes - length + 1);
        try {
          sent?.();
          const bytes = stringAt(await request(103, 5, handle, offset(length), u32(limit)), 5);
          if (!bytes.length || bytes.length > limit) throw new Error("Invalid SFTP data length");
          length += bytes.length;
          progress?.(length, null);
          if (length > maxFileBytes) throw new FileLimit();
          chunks.push(bytes);
        } catch (error) {
          if (error instanceof Rejected && error.status === eof) {
            progress?.(length, length);
            break;
          }
          throw error;
        }
      }
    } finally {
      await status(4, handle);
    }
    return current() ? Buffer.concat(chunks, length) : undefined;
  }

  return {
    read,
    canRename,
    async checkWritable(path: string) {
      const handle = await open(path, 2, u32(0));
      await status(4, handle);
    },
    async create(path: string) {
      return open(path, createFlags, u32(4), u32(0o600));
    },
    close: (handle: Buffer) => status(4, handle),
    async write(handle: Buffer, bytes: Uint8Array, admit: () => boolean, progress?: Progress) {
      try {
        progress?.(0, bytes.length);
        for (let at = 0; at < bytes.length; at += chunkSize) {
          if (!admit()) return false;
          const end = Math.min(at + chunkSize, bytes.length);
          await status(6, handle, offset(at), field(Buffer.from(bytes.subarray(at, end))));
          progress?.(end, bytes.length);
        }
        return true;
      } finally {
        await status(4, handle);
      }
    },
    remove: (path: string) => status(13, field(path)),
    rename: (from: string, to: string) =>
      status(200, field(renameExtension), field(from), field(to)),
  };
}

function failure(error: unknown): Outcome {
  if (error instanceof Rejected && error.status === permissionDenied)
    return { status: "error", reason: "PERMISSION" };
  if (error instanceof FileLimit) return { status: "error", truncated: true };
  return { status: "error" };
}

export async function replaceSftpFile(
  client: Pick<
    Awaited<ReturnType<typeof createSftpProtocol>>,
    "checkWritable" | "create" | "close" | "write" | "read" | "rename" | "remove"
  >,
  temporary: string,
  destination: string,
  operation: { bytes: Uint8Array; current(): boolean },
  recheck: () => Promise<boolean>,
  progress?: Progress,
): Promise<Outcome> {
  let created = false;
  let sentBytes = false;
  let creating = false;
  let renaming = false;
  let result: Outcome;
  try {
    if (!(await recheck()) || !operation.current()) return { status: "notSent" };
    await client.checkWritable(destination);
    if (!operation.current()) return { status: "notSent" };
    creating = true;
    const handle = await client.create(temporary);
    created = true;
    if (!operation.current()) {
      await client.close(handle);
      result = { status: "notSent" };
    } else {
      const complete = await client.write(
        handle,
        operation.bytes,
        () => {
          if (!operation.current()) return false;
          sentBytes = true;
          return true;
        },
        progress,
      );
      if (!complete || !operation.current()) {
        result = sentBytes ? { status: "partial" } : { status: "notSent" };
      } else {
        const staged = await client.read(temporary, () => operation.current());
        if (staged && !staged.equals(operation.bytes))
          throw new Error("SFTP staging verification failed");
        if (!staged || !(await recheck()) || !operation.current()) {
          result = sentBytes ? { status: "partial" } : { status: "notSent" };
        } else {
          renaming = true;
          await client.rename(temporary, destination);
          return { status: "ok" };
        }
      }
    }
  } catch (error) {
    if (renaming && !(error instanceof Rejected)) {
      result = { status: "unknown", reason: "STATUS_LOST" };
    } else if (!renaming && (sentBytes || (creating && !created && !(error instanceof Rejected)))) {
      result = { status: "partial" };
    } else {
      result = failure(error);
    }
  }
  if (created) {
    try {
      await client.remove(temporary);
    } catch {
      if (result.status !== "unknown") result = { status: "partial" };
    }
  }
  return result;
}

export function sftpAdmission(
  roots: readonly (readonly [string, string])[],
  controlledRoot: (serverId: string) => string | undefined,
  current: () => boolean,
): () => boolean {
  return () => current() && roots.every(([id, root]) => controlledRoot(id) === root);
}

export async function transferSftpRead(
  read: (sent: () => void) => Promise<Buffer | undefined>,
  operation: { current(): boolean; receive(bytes: Uint8Array): void },
): Promise<Outcome> {
  let sent = false;
  const bytes = await read(() => {
    sent = true;
  });
  if (!bytes || !operation.current()) return { status: sent ? "partial" : "notSent" };
  operation.receive(bytes);
  return { status: "ok" };
}

/** The trusted host may attest a dedicated directory, its stable ancestry and sole-writer access.
 * Standard desktop composition supplies no such directories.
 */
export function createSftp(
  options: Parameters<typeof createTargetResolver>[0] & {
    controlledRoot(serverId: string): string | undefined;
    readonly onSftpStart?: (child: ChildProcess) => void;
    readonly spawn?: NonNullable<Parameters<typeof resolveResource>[3]>["spawn"];
  },
): FileAccess {
  const resolveTarget = createTargetResolver(options);
  return async (scope, refs, expectedTransport) => {
    const targets = new Map<string, PinnedTarget>();
    const entries = new Map<string, { target: PinnedTarget; root: string }>();
    const release = async () => {
      await Promise.all([...targets.values()].map((target) => target.release()));
    };
    const key = ({ serverId, path }: FileRef) => JSON.stringify([serverId, path]);
    const fingerprints: string[] = [];
    try {
      if (!refs.every(({ serverId }) => hasSelectedTarget(options.session, scope, serverId)))
        throw new Error("SFTP pair is not granted");
      for (const ref of refs) {
        const root = options.controlledRoot(ref.serverId);
        if (
          !root ||
          posix.dirname(ref.path) !== root ||
          posix.basename(ref.path).startsWith(".sd-")
        )
          throw new Error("No controlled SFTP directory");
        let target = targets.get(ref.serverId);
        if (!target) {
          target = await resolveTarget(scope, ref.serverId);
          targets.set(ref.serverId, target);
        }
        entries.set(key(ref), { root, target });
      }
      const transport = JSON.stringify([...targets.values()].map(({ fingerprint }) => fingerprint));
      if (expectedTransport !== undefined && expectedTransport !== transport)
        throw new Error("SFTP route changed");
      const refreshRoutes = async () => {
        await options.system?.aliases.refresh();
      };
      const routesCurrent = () =>
        [...targets.values()].every(
          (target) =>
            hasSelectedTarget(options.session, scope, target.id) && (target.current?.() ?? true),
        );
      for (const ref of refs) {
        if (!routesCurrent()) throw new Error("SFTP route changed");
        const { target, root } = entries.get(key(ref))!;
        const proof = await resolveResource(target, ref.path, "read", {
          signal: scope.signal,
          ...(options.spawn && { spawn: options.spawn }),
          boundary: {
            targetId: target.id,
            namespace: { kind: "host", id: target.id },
            root,
            exclusions: [],
          },
        });
        const identity = resourceFingerprint(proof);
        if (!identity || !permits(proof, "read")) throw new Error("Unproven SFTP file");
        fingerprints.push(JSON.stringify([target.fingerprint, root, identity]));
      }
      await refreshRoutes();
      if (!routesCurrent()) throw new Error("SFTP route changed");
      const roots = [...entries.values()].map(({ target, root }) => [target.id, root] as const);
      const entry = (ref: FileRef) => {
        const prepared = entries.get(key(ref));
        if (!prepared) throw new Error("Unprepared SFTP file");
        return prepared;
      };
      const transfer: FileTransfer = async (plan, operation) => {
        if (plan.scope !== scope || plan.action.kind !== "sftp" || scope.signal.revoked)
          return { status: "notSent" };
        const { source, destination } = plan.action;
        const current = sftpAdmission(
          roots,
          (id) => options.controlledRoot(id),
          () => !scope.signal.revoked && operation.current() && routesCurrent(),
        );
        async function connect<T>(
          target: PinnedTarget,
          dispatch: SftpDispatch,
          run: RunSftp<T>,
          outcome: (value: T) => Outcome["status"],
        ): Promise<T | undefined> {
          await refreshRoutes();
          if (!current()) return undefined;
          return withSftp(target, scope.signal, dispatch, run, outcome, options.onSftpStart);
        }
        try {
          if (!current()) return { status: "notSent" };
          if (operation.kind === "read" && !destination && plan.effect === "read") {
            const { target } = entry({ serverId: source.targetId, path: source.path });
            const peer = refs.find(
              (ref) => ref.serverId !== source.targetId || ref.path !== source.path,
            );
            return await transferSftpRead(
              (sent) =>
                connect(
                  target,
                  {
                    kind: "sftp",
                    direction: "read",
                    path: source.path,
                    peerPath: peer?.path ?? null,
                  },
                  (client, progress) => client.read(source.path, current, sent, progress),
                  (bytes) => (bytes === undefined ? "partial" : "ok"),
                ),
              { current, receive: (bytes) => operation.receive(bytes) },
            );
          }
          if (
            operation.kind !== "replace" ||
            !destination ||
            plan.effect !== "write" ||
            operation.bytes.length > maxFileBytes
          )
            return { status: "notSent" };
          const { target, root } = entry({
            serverId: destination.targetId,
            path: destination.path,
          });
          const { target: origin } = entry({ serverId: source.targetId, path: source.path });
          const readDispatch = {
            kind: "sftp",
            direction: "read",
            path: source.path,
            peerPath: destination.path,
          } as const;
          const writeDispatch = {
            kind: "sftp",
            direction: "write",
            path: destination.path,
            peerPath: source.path,
          } as const;
          const outcome = await connect(
            target,
            writeDispatch,
            async (client, progress, readProgress): Promise<Outcome> => {
              if (!client.canRename || !current()) return { status: "notSent" };
              const temporary = posix.join(root, `.sd-${randomUUID()}`);
              const recheck = async () => {
                const from = await connect(
                  origin,
                  readDispatch,
                  (reader, readProgress) =>
                    reader.read(source.path, current, undefined, readProgress),
                  (bytes) => (bytes === undefined ? "partial" : "ok"),
                );
                if (!from || !current()) return false;
                const to = await client.read(destination.path, current, undefined, readProgress);
                await refreshRoutes();
                return to !== undefined && current() && operation.matches(from, to);
              };
              return replaceSftpFile(
                client,
                temporary,
                destination.path,
                { bytes: operation.bytes, current },
                recheck,
                progress,
              );
            },
            (result) => result.status,
          );
          return outcome ?? { status: "notSent" };
        } catch (error) {
          return failure(error);
        }
      };
      return { fingerprint: JSON.stringify(fingerprints), transport, transfer, release };
    } catch (error) {
      await release();
      throw error;
    }
  };
}
