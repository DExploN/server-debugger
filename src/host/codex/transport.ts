import { Buffer, constants as bufferConstants } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { isDeepStrictEqual, TextDecoder } from "node:util";
import {
  decodeFrame,
  decodeReply,
  decodeRequest,
  decodeResult,
  decodeToolResult,
  ProtocolError,
} from "./protocol.js";
import type { ClientRequest, IncomingFrame, RpcId, RpcReply } from "./protocol.js";

export type Stdio = { stdin: Writable; stdout: Readable; stderr: Readable };

export const codexFrameBytes = 1024 * 1024;

export type FrameLimits = {
  maxFrameBytes: number;
  maxIncomingFrames: number;
  maxOutgoingFrames: number;
  requestTimeoutMs: number;
  toolTimeoutMs?: number;
};

type FailureCode =
  | "FRAME"
  | "TOO_LARGE"
  | "INVALID_ID"
  | "QUEUE_FULL"
  | "CLOSED"
  | "DENIED"
  | "IO"
  | "TIMEOUT";

function failure(code: FailureCode, message: string) {
  return Object.assign(new Error(message), { code });
}

type FrameHandlers = {
  // A server request holds its slot until the RPC handler releases it.
  onFrame(frame: IncomingFrame, release?: () => void): void;
  onClose(error: ReturnType<typeof failure>): void;
};

type QueuedFrame = {
  line: string;
  prepare?: () => object;
  beforeWrite?: () => boolean | void;
  afterWrite?: () => void;
};

export function createFrameTransport(
  { stdin, stdout, stderr }: Stdio,
  { maxFrameBytes, maxIncomingFrames, maxOutgoingFrames }: FrameLimits,
  handlers: FrameHandlers,
) {
  for (const limit of [maxFrameBytes, maxIncomingFrames, maxOutgoingFrames]) {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new RangeError("Codex transport limits must be positive safe integers");
    }
  }
  if (maxFrameBytes >= bufferConstants.MAX_LENGTH) {
    throw new RangeError("Codex frame limit exceeds the buffer capacity");
  }

  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const outgoing: QueuedFrame[] = [];
  let pendingIncoming = 0;
  let tail: Uint8Array | undefined;
  let tailLength = 0;
  let blocked = false;
  let closed: ReturnType<typeof failure> | undefined;

  function close(error = failure("CLOSED", "Codex transport closed")) {
    if (closed) return;
    closed = error;
    tail = undefined;
    tailLength = 0;
    outgoing.length = 0;
    stdout.off("data", read);
    stdout.off("end", end);
    stdin.off("drain", drain);
    for (const stream of [stdin, stdout, stderr]) stream.destroy();
    handlers.onClose(error);
  }

  function end() {
    close(tailLength ? failure("FRAME", "Incomplete Codex frame at EOF") : undefined);
  }

  function deliver(bytes: Uint8Array) {
    let frame: IncomingFrame;
    try {
      frame = decodeFrame(utf8.decode(bytes));
    } catch (error) {
      close(error instanceof ProtocolError ? error : failure("FRAME", "Invalid UTF-8 frame"));
      return;
    }

    if ("method" in frame && "id" in frame) {
      if (pendingIncoming === maxIncomingFrames) {
        close(failure("QUEUE_FULL", "Too many unanswered Codex requests"));
        return;
      }
      pendingIncoming++;
      let released = false;
      handlers.onFrame(frame, () => {
        if (released) return;
        released = true;
        pendingIncoming--;
      });
    } else {
      handlers.onFrame(frame);
    }
  }

  function read(chunk: Buffer) {
    if (closed) return;
    if (!Buffer.isBuffer(chunk)) {
      close(failure("FRAME", "Codex stdout must supply bytes"));
      return;
    }

    // A handler may write to stdin and synchronously cause more stdout data.
    stdout.pause();
    try {
      for (let start = 0; !closed && start < chunk.length;) {
        const window = chunk.subarray(start, start + maxFrameBytes - tailLength + 1);
        const lf = window.indexOf(0x0a);
        const part = lf === -1 ? window : window.subarray(0, lf);
        if (tailLength + part.length > maxFrameBytes) {
          close(failure("TOO_LARGE", "Codex frame exceeds the byte limit"));
          return;
        }
        if (lf === -1 || tailLength > 0) {
          tail ??= Buffer.allocUnsafe(maxFrameBytes);
          part.copy(tail, tailLength);
          tailLength += part.length;
          if (lf === -1) return;
          const frame = tail.subarray(0, tailLength);
          tailLength = 0;
          deliver(frame);
        } else {
          deliver(part);
        }
        start += lf + 1;
      }
    } catch (error) {
      close(error instanceof ProtocolError ? error : failure("IO", "Codex frame handler failed"));
    } finally {
      if (!closed) stdout.resume();
    }
  }

  function pump() {
    while (!closed && !blocked) {
      const frame = outgoing.shift();
      if (frame === undefined) return;
      // Guard against writes initiated by a synchronous reply.
      blocked = true;
      try {
        const line = frame.prepare ? encodeLine(frame.prepare()) : frame.line;
        if (frame.beforeWrite?.() === false) {
          blocked = false;
          continue;
        }
        blocked = !stdin.write(line);
        if (!closed) frame.afterWrite?.();
      } catch {
        close(failure("IO", "Codex stdin write failed"));
      }
    }
  }

  function drain() {
    blocked = false;
    pump();
  }

  function encodeLine(frame: object): string {
    const line = JSON.stringify(frame);
    if (line === undefined) throw failure("FRAME", "Codex frame is not serializable");
    if (Buffer.byteLength(line) > maxFrameBytes) {
      throw failure("TOO_LARGE", "Codex frame exceeds the byte limit");
    }
    return line + "\n";
  }

  function write(frame: object, callbacks?: WriteCallbacks): () => void {
    if (closed) throw closed;
    if (outgoing.length >= maxOutgoingFrames) {
      throw failure("QUEUE_FULL", "Codex stdin queue is full");
    }
    const queued: QueuedFrame = {
      ...callbacks,
      line: encodeLine(frame),
    };
    outgoing.push(queued);
    pump();
    return () => {
      const index = outgoing.indexOf(queued);
      if (index !== -1) outgoing.splice(index, 1);
    };
  }

  function streamError() {
    close(failure("IO", "Codex stdio failed"));
  }

  for (const stream of [stdin, stdout, stderr]) {
    if (stream.closed) continue;
    stream.on("error", streamError);
    stream.once("close", () => {
      stream.off("error", streamError);
      if (stream !== stderr) end();
    });
  }
  stdout.on("data", read);
  stdout.once("end", end);
  stdin.on("drain", drain);
  stderr.resume();
  if (stdin.destroyed || stdin.writableEnded || stdout.destroyed || stdout.readableEnded) end();

  return { write, close: () => close() };
}

type FrameListener = (epoch: string, frame: IncomingFrame) => void;
type WriteCallbacks = Omit<QueuedFrame, "line">;
type ProjectReply = (allowed: boolean) => RpcReply;

type IncomingCall = {
  threadId: string;
  signal: AbortSignal;
  finish(): void;
  reply(frame: RpcReply, current?: () => boolean, project?: ProjectReply): void;
};

export type Transport = {
  readonly closed: Promise<void>;
  request(frame: ClientRequest, current?: () => boolean): Promise<RpcReply>;
  respond(id: RpcId, reply: RpcReply, current?: () => boolean, project?: ProjectReply): void;
  requestSignal(id: RpcId): AbortSignal | undefined;
  onFrame(listener: FrameListener): () => void;
  close(): void;
};

export function createTransport(
  io: Stdio,
  limits: FrameLimits,
  projectConfig?: Record<string, unknown>,
  node?: string,
): Transport {
  const config = structuredClone(projectConfig);
  const { requestTimeoutMs, toolTimeoutMs = requestTimeoutMs, maxOutgoingFrames } = limits;
  if (
    [requestTimeoutMs, toolTimeoutMs].some(
      (timeout) => !Number.isInteger(timeout) || timeout <= 0 || timeout > 2 ** 31 - 1,
    )
  ) {
    throw new RangeError("Codex request timeout is outside the timer range");
  }

  const epoch = randomUUID();
  const outgoing = new Map<RpcId, { reply(frame: RpcReply): void; fail(error: unknown): void }>();
  const incoming = new Map<RpcId, IncomingCall>();
  const clientIds = new Set<RpcId>();
  const serverIds = new Set<RpcId>();
  let idBytes = 0;
  const listeners = new Set<FrameListener>();
  let handshake: "new" | "initializing" | "ready" = "new";
  let closed: ReturnType<typeof failure> | undefined;
  const completion = Promise.withResolvers<void>();

  const frames = createFrameTransport(io, limits, {
    onFrame: receive,
    onClose(error) {
      closed = error;
      for (const pending of outgoing.values()) pending.fail(error);
      for (const pending of incoming.values()) pending.finish();
      clientIds.clear();
      serverIds.clear();
      listeners.clear();
      completion.resolve();
    },
  });

  function remember(ids: Set<RpcId>, id: RpcId) {
    if (ids.has(id)) throw new ProtocolError("INVALID_ID");
    const bytes = typeof id === "string" ? Buffer.byteLength(id) : 0;
    // Close at the history limit so dropping old IDs cannot alias a late reply.
    if (clientIds.size + serverIds.size >= 65_536 || idBytes + bytes > 1_048_576) {
      frames.close();
      throw failure("QUEUE_FULL", "Codex RPC ID history is full");
    }
    ids.add(id);
    idBytes += bytes;
  }

  function writeRequired(frame: object, callbacks?: WriteCallbacks) {
    try {
      const cancel = frames.write(frame, callbacks);
      if (closed) throw closed;
      return cancel;
    } catch (error) {
      // A mandatory frame that cannot be queued leaves the protocol incomplete.
      frames.close();
      throw error;
    }
  }

  function receive(frame: IncomingFrame, release?: () => void) {
    if (!("method" in frame)) {
      outgoing.get(frame.id)?.reply(frame);
      return;
    }
    if ("id" in frame) {
      if (!release) throw new Error("Missing Codex server request slot");
      const { id } = frame;
      try {
        remember(serverIds, id);
      } catch (error) {
        release();
        throw error;
      }
      if (frame.method !== "item/tool/call") {
        release();
        writeRequired({ id, error: { code: -32601, message: "Method not found" } });
        return;
      }

      const { params } = frame;
      if (
        !params ||
        typeof params !== "object" ||
        !("threadId" in params) ||
        typeof params.threadId !== "string"
      ) {
        release();
        throw new ProtocolError("FRAME");
      }
      let cancelReply: (() => void) | undefined;
      const waiting = new AbortController();
      const finish = () => {
        incoming.delete(id);
        clearTimeout(timer);
        cancelReply?.();
        release();
        waiting.abort();
      };
      const pending: IncomingCall = {
        threadId: params.threadId,
        signal: waiting.signal,
        finish,
        reply(reply, current, project) {
          if (cancelReply) return;
          cancelReply = writeRequired(reply, {
            beforeWrite: finish,
            ...((current || project) && {
              prepare: () => {
                const allowed = current?.() ?? true;
                return (
                  project?.(allowed) ??
                  (allowed ? reply : { id, result: { success: false, contentItems: [] } })
                );
              },
            }),
          });
        },
      };
      const timer = setTimeout(() => {
        if (incoming.get(id) !== pending) return;
        waiting.abort();
        cancelReply?.();
        cancelReply = undefined;
        try {
          const text = "Codex server request timed out";
          pending.reply(
            handshake === "ready"
              ? { id, result: { success: false, contentItems: [{ type: "inputText", text }] } }
              : { id, error: { code: -32000, message: text } },
          );
        } catch {
          // writeRequired already closed the connection.
        }
      }, toolTimeoutMs);
      incoming.set(id, pending);
    } else {
      switch (frame.method) {
        case "serverRequest/resolved": {
          const { params } = frame;
          if (
            params &&
            typeof params === "object" &&
            "requestId" in params &&
            "threadId" in params
          ) {
            const { requestId } = params;
            if (typeof requestId === "number" || typeof requestId === "string") {
              const pending = incoming.get(requestId);
              if (pending && pending.threadId === params.threadId) pending.finish();
            }
          }
          break;
        }
        case "item/agentMessage/delta":
        case "item/started":
        case "item/completed":
        case "turn/started":
        case "turn/completed":
          break;
        default:
          return;
      }
    }

    for (const listener of listeners) listener(epoch, frame);
  }

  return {
    closed: completion.promise,
    async request(input, current) {
      if (closed) throw closed;
      const frame = decodeRequest(input, !!config, node);
      if (
        config &&
        frame.method === "thread/start" &&
        !("config" in frame.params && isDeepStrictEqual(frame.params.config, config))
      )
        throw new ProtocolError("FRAME");
      const { id, method } = frame;
      if (method === "initialize" ? handshake !== "new" : handshake !== "ready") {
        throw new ProtocolError("FRAME");
      }
      // Allow the active write and the bounded queue behind it.
      if (outgoing.size > maxOutgoingFrames) {
        throw failure("QUEUE_FULL", "Too many unanswered Codex client requests");
      }
      remember(clientIds, id);
      if (method === "initialize") handshake = "initializing";

      return new Promise<RpcReply>((resolve, reject) => {
        let sent = false;
        let cancelRequest: (() => void) | undefined;
        let cancelInitialized: (() => void) | undefined;
        const finish = () => {
          if (outgoing.get(id) !== pending) return false;
          outgoing.delete(id);
          clearTimeout(timer);
          cancelRequest?.();
          cancelInitialized?.();
          return true;
        };
        const pending = {
          reply(reply: RpcReply) {
            if (!sent) return;
            sent = false;
            try {
              if ("result" in reply) {
                decodeResult(method, reply.result);
                if (method === "initialize") {
                  cancelInitialized = frames.write(
                    { method: "initialized" },
                    {
                      afterWrite() {
                        if (!finish()) return;
                        handshake = "ready";
                        resolve(reply);
                      },
                    },
                  );
                  return;
                }
              }
              if (finish()) resolve(reply);
            } catch (error) {
              pending.fail(error);
            }
          },
          fail(error: unknown) {
            if (finish()) reject(error);
          },
        };
        const timer = setTimeout(() => {
          if (outgoing.get(id) !== pending) return;
          pending.fail(failure("TIMEOUT", "Codex client request timed out"));
          if (method === "initialize") frames.close();
        }, requestTimeoutMs);
        outgoing.set(id, pending);
        try {
          cancelRequest = frames.write(frame, {
            beforeWrite() {
              if (current && !current()) {
                pending.fail(failure("DENIED", "Codex request was revoked before write"));
                if (method === "initialize") handshake = "new";
                return false;
              }
              sent = true;
            },
          });
        } catch (error) {
          pending.fail(error);
          if (method === "initialize") handshake = "new";
        }
      });
    },
    respond(id, reply, current, project) {
      const pending = incoming.get(id);
      if (!pending || pending.signal.aborted) return;
      const checked = decodeReply(reply);
      if (checked.id !== id) throw new ProtocolError("INVALID_ID");
      if ("result" in checked) {
        if (handshake !== "ready") throw new ProtocolError("FRAME");
        decodeToolResult(checked.result);
      }
      pending.reply(checked, current, project);
    },
    requestSignal: (id) => incoming.get(id)?.signal,
    onFrame(listener) {
      if (!closed) listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: frames.close,
  };
}
