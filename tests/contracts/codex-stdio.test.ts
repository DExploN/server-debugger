import { createAgentSessions } from "../../src/application/agent/session";
import { createSession } from "../../src/application/session";
import { createWorkbenchApproval } from "../../src/main/approval";
import { openAgent, verifyDiagnostic } from "../../src/host/codex/isolation";
import { policyPeer, turn } from "../fixtures/codex/policy-peer";
import { expect, onTestFinished, test, vi } from "vitest";
import { createTransport } from "../../src/host/codex/transport";
import {
  accountRead,
  accountResult,
  agentDelta,
  createPeer,
  initialize,
  initializeReply,
  numericCall,
  settleIO,
  stringCall,
} from "../fixtures/codex/peer";

const limits = {
  maxFrameBytes: 1024,
  maxIncomingFrames: 4,
  maxOutgoingFrames: 4,
  requestTimeoutMs: 30_000,
};

function setup(overrides?: Partial<Parameters<typeof createTransport>[1]>) {
  const peer = createPeer();
  const transport = createTransport(peer.io, { ...limits, ...overrides });
  const onFrame = vi.fn<(epoch: string, frame: unknown) => void>();
  const unsubscribe = transport.onFrame(onFrame);
  onTestFinished(() => {
    unsubscribe();
    peer.dispose();
  });
  return { peer, transport, onFrame };
}

async function ready(connection: ReturnType<typeof setup>) {
  const result = connection.transport.request(initialize);
  await settleIO();
  expect(connection.peer.frames()).toEqual([initialize]);
  connection.peer.send(initializeReply);
  await expect(result).resolves.toEqual(JSON.parse(initializeReply));
  await settleIO();
  expect(connection.peer.frames()).toEqual([initialize, { method: "initialized" }]);
}

test("duplex ids and split UTF8", async () => {
  const { peer, transport, onFrame } = setup();
  const completed = vi.fn();
  const pending = transport.request(initialize).then(completed);
  await settleIO();
  expect(peer.frames()).toEqual([initialize]);

  peer.io.stderr.write("fixture diagnostic\n");
  const bytes = Buffer.from(numericCall);
  const cut = bytes.indexOf(Buffer.from("😀")) + 2;
  peer.send(bytes.subarray(0, cut));
  await settleIO();
  expect(onFrame).not.toHaveBeenCalled();
  expect(completed).not.toHaveBeenCalled();

  peer.send(Buffer.concat([bytes.subarray(cut), Buffer.from(stringCall + agentDelta)]));
  await settleIO();
  expect(onFrame.mock.calls.map(([, frame]) => frame)).toEqual([
    JSON.parse(numericCall),
    JSON.parse(stringCall),
    JSON.parse(agentDelta),
  ]);
  expect(new Set(onFrame.mock.calls.map(([epoch]) => epoch)).size).toBe(1);
  expect(completed).not.toHaveBeenCalled();
  expect(peer.frames()).toEqual([initialize]);

  peer.send(initializeReply);
  await pending;
  expect(completed).toHaveBeenCalledExactlyOnceWith(JSON.parse(initializeReply));

  // Leave both host calls pending until the initialize reply has gone through.
  const result = { success: true, contentItems: [{ type: "inputText" as const, text: "😀" }] };
  transport.respond("0", { id: "0", result });
  transport.respond(0, { id: 0, result });
  await settleIO();
  expect(peer.frames()).toEqual([
    initialize,
    { method: "initialized" },
    { id: "0", result },
    { id: 0, result },
  ]);
  expect(peer.io.stderr.readableLength).toBe(0);

  const next = transport.request(accountRead);
  const rejected = expect(next).rejects.toMatchObject({ code: "FRAME" });
  peer.send(JSON.stringify({ id: 1, result: accountResult }));
  peer.eof();
  await rejected;
});

test("an unsuccessful initialize blocks account/read and never sends initialized", async () => {
  const { peer, transport } = setup();
  const response = { id: 0, error: { code: -32603, message: "fixture initialize rejected" } };
  const pending = transport.request(initialize);
  peer.sendFrame(response);
  await expect(pending).resolves.toEqual(response);
  peer.replyOnWrite(JSON.stringify({ id: 1, result: accountResult }) + "\n");
  await expect(transport.request(accountRead)).rejects.toMatchObject({ code: "FRAME" });
  await settleIO();
  expect(peer.frames()).toEqual([initialize]);
});

test("revoking a queued tool response suppresses its write after drain", async () => {
  const connection = setup();
  const { peer, transport, onFrame } = connection;
  await ready(connection);
  const drain = vi.fn();
  peer.io.stdin.once("drain", drain);
  peer.holdWrites();
  const result = { id: 1, result: accountResult };
  const account = transport.request(accountRead);
  peer.send(numericCall);
  await settleIO();
  expect(onFrame).toHaveBeenCalledExactlyOnceWith(expect.any(String), JSON.parse(numericCall));

  transport.respond(0, { id: 0, result: { success: true, contentItems: [] } });
  const revoked = {
    method: "serverRequest/resolved",
    params: { threadId: "thread", requestId: 0 },
  };
  peer.sendFrame(revoked);
  peer.sendFrame(result);
  await expect(account).resolves.toEqual(result);
  expect(onFrame).toHaveBeenLastCalledWith(expect.any(String), revoked);
  expect(peer.frames().slice(2)).toEqual([accountRead]);
  expect(drain).not.toHaveBeenCalled();

  peer.releaseWrites();
  await settleIO();
  expect(drain).toHaveBeenCalledOnce();
  expect(peer.frames().slice(2)).toEqual([accountRead]);
});

test("a resolved notification for another thread preserves the pending tool response", async () => {
  const connection = setup();
  const { peer, transport, onFrame } = connection;
  await ready(connection);
  const foreign = {
    method: "serverRequest/resolved",
    params: { threadId: "other-thread", requestId: 0 },
  };
  peer.send(numericCall + JSON.stringify(foreign) + "\n");
  await settleIO();
  expect(onFrame).toHaveBeenNthCalledWith(1, expect.any(String), JSON.parse(numericCall));
  expect(peer.frames().slice(2)).toEqual([]);
  const response = { id: 0, result: { success: true, contentItems: [] } };
  transport.respond(0, response);
  await settleIO();
  expect(peer.frames().slice(2)).toEqual([response]);
});

test("an open tool call times out with one unsuccessful tool result after ready", async () => {
  const connection = setup();
  const { peer, transport, onFrame } = connection;
  await ready(connection);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  peer.send(numericCall);
  await settleIO();
  expect(onFrame).toHaveBeenCalledExactlyOnceWith(expect.any(String), JSON.parse(numericCall));
  await vi.advanceTimersByTimeAsync(limits.requestTimeoutMs - 1);
  expect(peer.frames().slice(2)).toEqual([]);

  await vi.advanceTimersByTimeAsync(1);
  transport.respond(0, { id: 0, result: { success: true, contentItems: [] } });
  await settleIO();
  expect(peer.frames().slice(2)).toEqual([
    { id: 0, result: { success: false, contentItems: expect.any(Array) } },
  ]);
  expect(vi.getTimerCount()).toBe(0);
});

test("registers the request before the first byte is written", async () => {
  const { peer, transport } = setup();
  peer.replyOnWrite(initializeReply);
  await expect(transport.request(initialize)).resolves.toEqual(JSON.parse(initializeReply));
  await settleIO();
  expect(peer.frames()).toEqual([initialize, { method: "initialized" }]);
});

test("does not send a successful tool response before initialized is written", async () => {
  const { peer, transport, onFrame } = setup();
  peer.holdWrites();
  const pending = transport.request(initialize);
  const response = { id: 0, result: { success: true, contentItems: [] } };
  peer.send(numericCall);
  await settleIO();
  expect(onFrame).toHaveBeenCalledExactlyOnceWith(expect.any(String), JSON.parse(numericCall));
  expect(() => transport.respond(0, response)).toThrow(expect.objectContaining({ code: "FRAME" }));
  expect(peer.frames()).toEqual([initialize]);

  peer.send(initializeReply);
  await settleIO();
  expect(() => transport.respond(0, response)).toThrow(expect.objectContaining({ code: "FRAME" }));
  expect(peer.frames()).toEqual([initialize]);

  peer.releaseWrites();
  await expect(pending).resolves.toEqual(JSON.parse(initializeReply));
  transport.respond(0, response);
  await settleIO();
  expect(peer.frames()).toEqual([initialize, { method: "initialized" }, response]);
});

test("a late tool response cannot satisfy a reused server ID", async () => {
  const old = setup();
  await ready(old);
  old.peer.send(numericCall);
  await settleIO();
  const oldEpoch = old.onFrame.mock.calls[0]?.[0];
  expect(oldEpoch).toEqual(expect.any(String));
  old.peer.sendFrame({
    method: "serverRequest/resolved",
    params: { threadId: "thread", requestId: 0 },
  });
  await settleIO();
  const late = {
    id: 0,
    result: { success: true, contentItems: [{ type: "inputText", text: "old" }] },
  };
  const respondLate = () => old.transport.respond(0, late);
  respondLate();
  await settleIO();
  expect(old.peer.frames().slice(2)).toEqual([]);

  const nextCall = numericCall.replace('"callId":"first"', '"callId":"new"');
  old.peer.send(nextCall);
  await settleIO();
  expect(old.onFrame.mock.calls.map(([, frame]) => frame)).toEqual([
    JSON.parse(numericCall),
    { method: "serverRequest/resolved", params: { threadId: "thread", requestId: 0 } },
  ]);
  expect(old.peer.io.stdin.destroyed).toBe(true);

  const fresh = setup();
  await ready(fresh);
  fresh.peer.send(nextCall);
  await settleIO();
  const freshEpoch = fresh.onFrame.mock.calls[0]?.[0];
  expect(freshEpoch).toEqual(expect.any(String));
  expect(freshEpoch).not.toBe(oldEpoch);

  respondLate();
  await settleIO();
  expect(old.peer.frames().slice(2)).toEqual([]);
  expect(fresh.peer.frames().slice(2)).toEqual([]);
  const current = {
    id: 0,
    result: { success: true, contentItems: [{ type: "inputText", text: "new" }] },
  };
  fresh.transport.respond(0, current);
  await settleIO();
  expect(fresh.peer.frames().slice(2)).toEqual([current]);
});

test("late data and timeout from a closed connection cannot settle a reused ID", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const schedule = vi.spyOn(globalThis, "setTimeout");
  onTestFinished(() => {
    schedule.mockRestore();
    vi.useRealTimers();
  });

  const old = setup();
  await ready(old);
  old.peer.send(agentDelta);
  await settleIO();
  const oldEpoch = old.onFrame.mock.calls[0]?.[0];
  expect(oldEpoch).toEqual(expect.any(String));
  const closed = expect(old.transport.request(accountRead)).rejects.toMatchObject({
    code: "CLOSED",
  });
  await settleIO();
  expect(old.peer.frames().at(-1)).toEqual(accountRead);
  const oldTimeout = schedule.mock.calls.findLast(
    ([, delay]) => delay === limits.requestTimeoutMs,
  )?.[0];
  const oldReaders = old.peer.io.stdout.listeners("data");
  expect(oldTimeout).toBeDefined();
  expect(oldReaders.length).toBeGreaterThan(0);
  old.peer.eof();
  await closed;

  const fresh = setup();
  await ready(fresh);
  fresh.peer.send(agentDelta);
  await settleIO();
  const freshEpoch = fresh.onFrame.mock.calls[0]?.[0];
  expect(freshEpoch).toEqual(expect.any(String));
  expect(freshEpoch).not.toBe(oldEpoch);

  const complete = vi.fn();
  const reject = vi.fn();
  const pending = fresh.transport.request(accountRead).then(complete, reject);
  await settleIO();
  expect(fresh.peer.frames().at(-1)).toEqual(accountRead);

  const lateReply = { id: 1, result: { ...accountResult, requiresOpenaiAuth: false } };
  // Invoke callbacks captured before EOF, as if they were already queued.
  for (const reader of oldReaders) reader(Buffer.from(`${JSON.stringify(lateReply)}\n`));
  await settleIO();
  expect([complete.mock.calls.length, reject.mock.calls.length]).toEqual([0, 0]);

  oldTimeout?.();
  await settleIO();
  expect([complete.mock.calls.length, reject.mock.calls.length]).toEqual([0, 0]);

  const reply = { id: 1, result: accountResult };
  fresh.peer.sendFrame(reply);
  await pending;
  fresh.peer.sendFrame(lateReply);
  await settleIO();
  expect(complete).toHaveBeenCalledExactlyOnceWith(reply);
  expect(reject).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

const invalidUtf8 = Buffer.from(
  JSON.stringify({
    id: 1,
    result: {
      ...accountResult,
      account: { type: "chatgpt", email: "?", planType: "plus", workspaceName: null },
    },
  }) + "\n",
);
invalidUtf8.writeUInt8(0xc3, invalidUtf8.indexOf("?"));

test.each([
  ["invalid UTF-8", invalidUtf8, "FRAME"],
  ["oversize frame", `${" ".repeat(limits.maxFrameBytes + 1)}\n`, "TOO_LARGE"],
  ["oversize tail without EOF", " ".repeat(limits.maxFrameBytes + 1), "TOO_LARGE"],
  ["unsafe integer ID", '{"id":9007199254740993,"result":{}}\n', "INVALID_ID"],
  ["fraction rounded into pending ID", '{"id":1.00000000000000001,"result":{}}\n', "INVALID_ID"],
  ["LSP header", "Content-Length: 2\r\n\r\n{}", "FRAME"],
] as const)("rejects %s", async (_name, data, code) => {
  const connection = setup();
  await ready(connection);
  const failure = expect(connection.transport.request(accountRead)).rejects.toMatchObject({ code });
  connection.peer.send(data);
  await failure;
});

test("unsupported request gets one error and unsupported notification gets no reply", async () => {
  const connection = setup();
  const { peer, onFrame, transport } = connection;
  await ready(connection);
  const pending = transport.request(accountRead);
  const reply = { id: 1, result: accountResult };
  peer.send(
    '{"method":"fixture/unknown"}\n{"id":"unsupported","method":"fixture/unknown"}\n' +
      JSON.stringify(reply) +
      "\n",
  );
  await expect(pending).resolves.toEqual(reply);
  await settleIO();
  expect(peer.frames().slice(3)).toEqual([
    { id: "unsupported", error: { code: -32601, message: expect.any(String) } },
  ]);
  expect(onFrame).not.toHaveBeenCalled();
});

test("honors stdin backpressure while still reading stdout", async () => {
  const connection = setup();
  const { peer, onFrame, transport } = connection;
  await ready(connection);
  peer.holdWrites();
  const first = transport.request(accountRead);
  const secondRequest = { ...accountRead, id: 2 };
  const second = transport.request(secondRequest);
  await settleIO();
  expect(peer.io.stdin.writableLength).toBe(Buffer.byteLength(JSON.stringify(accountRead) + "\n"));
  expect(peer.frames().slice(2)).toEqual([accountRead]);

  peer.send(agentDelta);
  const reply = { id: 1, result: accountResult };
  peer.sendFrame(reply);
  await expect(first).resolves.toEqual(reply);
  expect(onFrame).toHaveBeenCalledExactlyOnceWith(expect.any(String), JSON.parse(agentDelta));

  peer.releaseWrites();
  await settleIO();
  expect(peer.frames().slice(2)).toEqual([accountRead, secondRequest]);
  peer.sendFrame({ id: 2, result: accountResult });
  await expect(second).resolves.toEqual({ id: 2, result: accountResult });
});

test("does not send a request that expired in the stdin queue before drain", async () => {
  const connection = setup();
  const { peer, transport } = connection;
  await ready(connection);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const drain = vi.fn();
  peer.io.stdin.once("drain", drain);
  peer.holdWrites();
  const first = transport.request(accountRead);
  const expired = transport.request({ ...accountRead, id: 2 });
  const timedOut = expect(expired).rejects.toMatchObject({ code: "TIMEOUT" });
  peer.sendFrame({ id: 1, result: accountResult });
  await first;
  expect(peer.frames().slice(2)).toEqual([accountRead]);

  await vi.advanceTimersByTimeAsync(limits.requestTimeoutMs);
  await timedOut;
  expect(drain).not.toHaveBeenCalled();
  const liveRequest = { ...accountRead, id: 3 };
  const live = transport.request(liveRequest);
  peer.releaseWrites();
  await settleIO();
  expect(drain).toHaveBeenCalledOnce();
  peer.sendFrame({ id: 3, result: accountResult });
  await expect(live).resolves.toEqual({ id: 3, result: accountResult });
  expect(peer.frames().slice(2)).toEqual([accountRead, liveRequest]);
});

test("checks turn commands again before a blocked write drains", async () => {
  const connection = setup();
  const { peer, transport } = connection;
  await ready(connection);
  peer.holdWrites();
  const first = transport.request(accountRead);
  let authorized = true;
  const current = () => authorized;
  const send = expect(
    transport.request(
      {
        id: 2,
        method: "turn/start",
        params: {
          threadId: "thread",
          input: [{ type: "text", text: "fixture", text_elements: [] }],
        },
      },
      current,
    ),
  ).rejects.toMatchObject({ code: "DENIED" });
  const stop = expect(
    transport.request(
      {
        id: 3,
        method: "turn/interrupt",
        params: { threadId: "thread", turnId: "turn" },
      },
      current,
    ),
  ).rejects.toMatchObject({ code: "DENIED" });
  peer.sendFrame({ id: 1, result: accountResult });
  await first;
  expect(peer.frames().slice(2)).toEqual([accountRead]);
  authorized = false;
  const liveRequest = { ...accountRead, id: 4 };
  const live = transport.request(liveRequest);
  peer.releaseWrites();
  await Promise.all([send, stop]);
  peer.sendFrame({ id: 4, result: accountResult });
  await expect(live).resolves.toEqual({ id: 4, result: accountResult });
  expect(peer.frames().slice(2)).toEqual([accountRead, liveRequest]);
});

test("bounds the outbound queue when stdin remains blocked", async () => {
  const connection = setup({ maxOutgoingFrames: 1 });
  const { peer, transport } = connection;
  await ready(connection);

  peer.holdWrites();
  const first = transport.request(accountRead);
  const second = transport.request({ ...accountRead, id: 2 });
  const third = transport.request({ ...accountRead, id: 3 });
  const all = Promise.allSettled([first, second, third]);
  await expect(third).rejects.toBeDefined();
  expect(peer.frames().slice(2)).toEqual([accountRead]);

  peer.eof();
  expect((await all).map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"]);
});

test("bounds unanswered server calls", async () => {
  const connection = setup({ maxIncomingFrames: 1 });
  const { peer, transport, onFrame } = connection;
  await ready(connection);
  const pending = transport.request(accountRead);
  const failure = expect(pending).rejects.toBeDefined();
  peer.send(numericCall + stringCall);
  await failure;
  expect(onFrame).toHaveBeenCalledExactlyOnceWith(expect.any(String), JSON.parse(numericCall));
});

test("a request deadline releases its ID without consuming a subsequent reply", async () => {
  const connection = setup({ toolTimeoutMs: 180_000 });
  const { peer, transport } = connection;
  await ready(connection);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const first = transport.request(accountRead);
  const timedOut = expect(first).rejects.toMatchObject({ code: "TIMEOUT" });
  peer.send(stringCall);
  await settleIO();
  const tool = transport.requestSignal("0");
  expect(tool).toBeDefined();
  await vi.advanceTimersByTimeAsync(limits.requestTimeoutMs);
  await timedOut;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(tool?.aborted).toBe(false);
  transport.respond("0", { id: "0", result: { success: false, contentItems: [] } });

  const secondRequest = { ...accountRead, id: 2 };
  const second = transport.request(secondRequest);
  const result = { id: 2, result: accountResult };
  peer.sendFrame({ id: 1, result: accountResult });
  peer.sendFrame(result);
  await expect(second).resolves.toEqual(result);
  expect(vi.getTimerCount()).toBe(0);
});

test("a failed write releases the pending request", async () => {
  const connection = setup();
  const { peer, transport } = connection;
  await ready(connection);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  peer.holdWrites();
  const pending = transport.request(accountRead);
  const failure = expect(pending).rejects.toBeDefined();
  await settleIO();
  expect(peer.frames().at(-1)).toEqual(accountRead);
  peer.io.stdin.destroy(new Error("fixture write failed"));
  await failure;
  expect(vi.getTimerCount()).toBe(0);
});

const clarification = {
  kind: "steer",
  attemptId: "second",
  expectedTurnId: "turn",
  messages: ["one", "two"],
} as const;

async function packetSession() {
  const connection = setup();
  const { transport, peer } = connection;
  await ready(connection);
  const prepared = await policyPeer().context.prepare();
  if (!prepared) throw new Error("missing launch");
  const process = prepared.start();
  const policy = process.transport;
  process.transport = {
    ...transport,
    request: (frame, current) =>
      frame.method.startsWith("turn/")
        ? transport.request(frame, current)
        : policy.request(frame, current),
  };
  const port = await openAgent({
    async prepare() {
      return { ...prepared, start: () => process };
    },
  });
  onTestFinished(() => port.close());
  return { session: await verifyDiagnostic(port), transport, peer };
}

async function activeSession() {
  const { session, transport, peer } = await packetSession();
  const start = session.deliver(
    {
      kind: "start",
      attemptId: "first",
      messages: ["first", "first"],
      selection: { id: "model", effort: "medium" },
    },
    () => true,
  );
  await settleIO();
  const frame = peer.frames().at(-1) as { id: number };
  expect(frame).toMatchObject({
    method: "turn/start",
    params: {
      threadId: "thread",
      model: "model",
      effort: "medium",
      clientUserMessageId: "first",
      input: [{ text: "first" }, { text: "first" }],
    },
  });
  peer.sendFrame({ id: frame.id, result: { turn } });
  await expect(start).resolves.toMatchObject({ status: "accepted", turn: { id: "turn" } });
  const complete = () =>
    peer.sendFrame({
      method: "turn/completed",
      params: { threadId: "thread", turn: { ...turn, status: "completed" } },
    });
  return { session, transport, peer, complete };
}

test("checks steer only at drain and suppresses revoked and stale input", async () => {
  const { session, transport, peer, complete } = await activeSession();
  expect(
    session.fitsInput({ ...clarification, messages: Array(6).fill("\u0001".repeat(32768)) }),
  ).toBe(false);
  const check = vi.fn(() => false);
  await expect(
    session.deliver({ ...clarification, expectedTurnId: "old" }, check),
  ).resolves.toEqual({ status: "unsent", reason: "stale" });
  peer.holdWrites();
  const gate = transport.request(accountRead);
  const pending = session.deliver(clarification, check);
  await settleIO();
  expect(check).not.toHaveBeenCalled();
  peer.sendFrame({ id: 1, result: accountResult });
  await gate;
  peer.releaseWrites();
  await expect(pending).resolves.toEqual({ status: "unsent", reason: "revoked" });
  expect(check).toHaveBeenCalledOnce();
  peer.holdWrites();
  const next = { ...accountRead, id: "gate" };
  const blocking = transport.request(next);
  const stale = session.deliver({ ...clarification, attemptId: "third" }, check);
  await settleIO();
  complete();
  peer.sendFrame({ id: next.id, result: accountResult });
  await blocking;
  peer.releaseWrites();
  await expect(stale).resolves.toEqual({ status: "unsent", reason: "stale" });
  expect(check).toHaveBeenCalledOnce();
  expect(peer.frames().slice(3)).toEqual([accountRead, next]);
});

test.each(["early", "late", "ended", "disconnect", "mismatch", "unrecognized"])(
  "steer delivery with %s reply never starts a replacement",
  async (mode) => {
    const { session, peer, complete } = await activeSession();
    const check = vi.fn(() => true);
    const pending = session.deliver(clarification, check);
    await settleIO();
    expect(check).toHaveBeenCalledOnce();
    const frame = peer.frames().at(-1) as { id: number };
    expect(frame).toEqual({
      id: frame.id,
      method: "turn/steer",
      params: {
        threadId: "thread",
        expectedTurnId: "turn",
        clientUserMessageId: "second",
        input: clarification.messages.map((text) => ({ type: "text", text, text_elements: [] })),
      },
    });
    if (mode !== "early") complete();
    if (mode === "disconnect") peer.eof();
    else if (mode === "ended" || mode === "unrecognized")
      peer.sendFrame({
        id: frame.id,
        error: {
          code: -32600,
          message: mode === "ended" ? "no active turn to steer" : "unexpected",
        },
      });
    else
      peer.sendFrame({ id: frame.id, result: { turnId: mode === "mismatch" ? "other" : "turn" } });
    await expect(pending).resolves.toEqual(
      mode === "ended"
        ? { status: "unsent", reason: "ended" }
        : mode === "early" || mode === "late"
          ? { status: "accepted", turnId: "turn" }
          : { status: "unknown" },
    );
    if (mode === "early") complete();
    await settleIO();
    expect(peer.frames()).toHaveLength(4);
  },
);

test.each([false, true])(
  "revokes only this chat's approvals at steer drain (edit %s)",
  async (edit) => {
    const { session, transport, peer } = await packetSession();
    const desktop = createSession([
      { id: "a", alias: "A" },
      { id: "b", alias: "B" },
    ]);
    onTestFinished(() => desktop.close());
    const a = desktop.openChat("A");
    const b = desktop.openChat("B");
    for (const id of [a, b]) desktop.setServers(id, ["a", "b"]);
    const prompts = createWorkbenchApproval(desktop);
    prompts.bind(true);
    const sessions = createAgentSessions(desktop, async () => session);
    const start = sessions.sendMessage(a, "start");
    await settleIO();
    peer.sendFrame({ id: (peer.frames().at(-1) as { id: number }).id, result: { turn } });
    await start;
    const text = "exec cat -- '/opt/server-debugger-test/protected.env'";
    const sent = vi.fn();
    async function propose(chatId: string, target: string, callId: string) {
      const scope = desktop.actionScope(desktop.contextScope(chatId), [target])!;
      const plan = {
        scope,
        callId,
        utilityVersion: "1",
        delivery: "agent",
        effect: "read",
        sshCommand: { text, matches: [".env"] },
        action: {
          kind: "ssh",
          command: { kind: "checked", toolId: "cat", identity: text },
          resources: [],
          targetIds: [target],
        },
      } as const;
      const decision = await prompts.approval.propose(plan, {
        diagnostic: true,
        evaluate: () => "confirm",
        revise: async () => undefined,
      });
      if (decision.kind === "approved" && prompts.approval.consume(decision.ticket, plan)) {
        sent(chatId, target, text);
        desktop.terminal.begin(scope, target, "ssh")?.sent({ kind: "ssh", command: text });
      }
      return decision;
    }
    const ids = (chatId: string) =>
      prompts
        .snapshot(desktop.snapshot().chats)
        .find((c) => c.id === chatId)
        ?.prompts?.map((p) => {
          expect(p).toMatchObject({ text, reasons: { toolId: "cat", matches: [".env"] } });
          return p.id;
        }) ?? [];
    const journal = (chatId: string) =>
      desktop.terminal.servers(desktop.scope(chatId), 0)?.serverIds;
    const first = propose(a, "a", "first");
    const other = propose(b, "a", "other");
    const neighbor = ids(b);
    expect(neighbor).toHaveLength(1);
    peer.holdWrites();
    const gate = transport.request(accountRead);
    const queue = sessions.queue(a);
    queue.enqueue("clarify");
    await settleIO();
    const second = propose(a, "b", "second");
    const old = ids(a);
    expect(old).toHaveLength(2);
    const token = edit ? queue.beginEdit(queue.enqueue("later").message!.id, {}) : undefined;
    peer.sendFrame({ id: 1, result: accountResult });
    await gate;
    peer.releaseWrites();
    await settleIO();
    if (token) {
      expect(peer.frames().at(-1)).toEqual(accountRead);
      expect(ids(a)).toEqual(old);
      queue.cancel(token);
      await settleIO();
    }
    const frame = peer.frames().at(-1) as { id: number };
    expect(frame).toMatchObject({ method: "turn/steer", params: { expectedTurnId: "turn" } });
    expect(ids(a)).toEqual([]);
    for (const id of old) expect(() => prompts.replyPrompt(id, { kind: "allow" })).toThrow();
    expect(await Promise.all([first, second])).toEqual([{ kind: "deny" }, { kind: "deny" }]);
    expect(ids(b)).toEqual(neighbor);
    expect(sent).not.toHaveBeenCalled();
    expect(journal(a)).toEqual([]);
    peer.sendFrame({ id: frame.id, result: { turnId: "turn" } });
    await settleIO();
    expect(queue.snapshot().entries).toEqual([]);

    const stopped = propose(a, "a", "stop");
    const pending = ids(a);
    expect(pending).toHaveLength(1);
    expect(queue.stop()).toBe(true);
    expect(ids(a)).toEqual([]);
    expect(() => prompts.replyPrompt(pending[0]!, { kind: "allow" })).toThrow();
    expect(await stopped).toEqual({ kind: "deny" });
    expect(ids(b)).toEqual(neighbor);
    expect(sent).not.toHaveBeenCalled();
    expect(journal(a)).toEqual([]);
    prompts.replyPrompt(neighbor[0]!, { kind: "allow" });
    expect((await other).kind).toBe("approved");
    expect(sent.mock.calls).toEqual([[b, "a", text]]);
    expect(journal(b)).toEqual(["a"]);
    expect(journal(a)).toEqual([]);
  },
);
