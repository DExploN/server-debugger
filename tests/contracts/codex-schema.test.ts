import { expect, onTestFinished, test } from "vitest";
import { decodeFrame, decodeRequest, decodeResult } from "../../src/host/codex/protocol";
import { createTransport } from "../../src/host/codex/transport";
import {
  accountResult,
  agentDelta,
  createPeer,
  initialize,
  initializeReply,
  numericCall,
  settleIO,
  stringCall,
} from "../fixtures/codex/peer";

test.each([initializeReply, numericCall, stringCall, agentDelta])(
  "decodes the pinned LF fixture %s",
  (line) => {
    expect(decodeFrame(line.trimEnd())).toEqual(JSON.parse(line));
  },
);

test.each([
  ["JSON scalar", "0"],
  ["JSON array", "[]"],
  ["missing ID on a reply", '{"result":{}}'],
  ["ambiguous reply", '{"id":0,"result":{},"error":{"code":1,"message":"both"}}'],
  ["ambiguous server request", '{"id":0,"method":"item/tool/call","result":{}}'],
  ["invalid error", '{"id":0,"error":{"message":13,"code":"bad"}}'],
  ["invalid method", '{"method":false}'],
  [
    "invalid dynamic tool arguments envelope",
    '{"id":0,"method":"item/tool/call","params":{"threadId":"thread","turnId":"turn","callId":"call","namespace":null,"tool":"describe_tool"}}',
  ],
  ["foreign JSON-RPC envelope", '{"jsonrpc":"2.0","id":0,"result":{}}'],
])("rejects %s", (_name, frame) => {
  expect(() => decodeFrame(frame)).toThrow();
});

test.each([
  '{"id":null,"result":{}}',
  '{"id":1e400,"result":{}}',
  '{"id":-9007199254740993,"result":{}}',
  '{"id":0.00000000000000000000001,"result":{}}',
  '{"id":1.00000000000000001,"result":{}}',
])("rejects an invalid ID at the wire boundary %s", (frame) => {
  expect(() => decodeFrame(frame)).toThrow(expect.objectContaining({ code: "INVALID_ID" }));
});

test.each([
  ['{"id":0,"result":null}', 0],
  ['{"id":"0","result":null}', "0"],
  ['{"id":9007199254740991,"result":null}', Number.MAX_SAFE_INTEGER],
  ['{"id":-9007199254740991,"result":null}', Number.MIN_SAFE_INTEGER],
])("preserves valid ID types and range %s", (frame, id) => {
  expect(decodeFrame(frame)).toEqual({ id, result: null });
});

const turn = {
  id: "turn",
  clientTurnId: null,
  rootTurnId: null,
  items: [],
  itemsView: "full",
  status: "inProgress",
  error: null,
  startedAt: null,
  completedAt: null,
  durationMs: null,
};

test.each([
  [
    "config/read",
    {
      config: { approval_policy: "never", sandbox_mode: "read-only", mcp_servers: {}, plugins: {} },
      origins: {},
      layers: null,
    },
    { config: [], origins: {}, layers: null },
  ],
  ["account/read", accountResult, { ...accountResult, requiresOpenaiAuth: "yes" }],
  ["turn/start", { turn }, { turn: { ...turn, status: "unknown" } }],
  ["turn/steer", { turnId: "turn" }, { turnId: 42 }],
  ["turn/interrupt", {}, []],
] as const)("checks the result schema for %s", (method, valid, malformed) => {
  expect(() => decodeResult(method, valid)).not.toThrow();
  expect(() => decodeResult(method, malformed)).toThrow();
});

test("malformed method result rejects a pending request and cannot initialize the transport", async () => {
  const peer = createPeer();
  onTestFinished(() => {
    peer.dispose();
  });
  const transport = createTransport(peer.io, {
    maxFrameBytes: 1024,
    maxIncomingFrames: 4,
    maxOutgoingFrames: 4,
    requestTimeoutMs: 30_000,
  });
  const pending = transport.request(initialize);
  const failure = expect(pending).rejects.toBeDefined();
  peer.sendFrame({ id: 0, result: { userAgent: "fixture" } });
  await failure;
  await settleIO();
  expect(peer.frames()).toEqual([initialize]);
});

test.each([
  { id: 1, method: "config/read" as const, params: { includeLayers: true, cwd: "/fixture" } },
  { id: 1, method: "thread/resume" as const, params: { threadId: "thread" } },
  {
    id: 1,
    method: "turn/start" as const,
    params: {
      threadId: "thread",
      input: [{ type: "text" as const, text: "fixture", text_elements: [] }],
    },
  },
  { id: 1, method: "turn/interrupt" as const, params: { threadId: "thread", turnId: "turn" } },
])("writes the v0.179.0 request for $method", async (frame) => {
  const peer = createPeer();
  onTestFinished(() => {
    peer.dispose();
  });
  const transport = createTransport(peer.io, {
    maxFrameBytes: 1024,
    maxIncomingFrames: 4,
    maxOutgoingFrames: 4,
    requestTimeoutMs: 30_000,
  });
  peer.replyOnWrite(initializeReply);
  await transport.request(initialize);
  await settleIO();
  const response = { id: frame.id, error: { code: -32603, message: "fixture response" } };
  peer.replyOnWrite(JSON.stringify(response) + "\n");
  await expect(transport.request(frame)).resolves.toEqual(response);
  await settleIO();
  expect(peer.frames()).toEqual([initialize, { method: "initialized" }, frame]);
});

test("v0.179.0 sends dynamic tools at thread/start and rejects them at thread/resume", async () => {
  const peer = createPeer();
  onTestFinished(() => {
    peer.dispose();
  });
  const transport = createTransport(peer.io, {
    maxFrameBytes: 1024,
    maxIncomingFrames: 4,
    maxOutgoingFrames: 4,
    requestTimeoutMs: 30_000,
  });
  const greeting = transport.request(initialize);
  peer.send(initializeReply);
  await greeting;

  const dynamicTools = [
    {
      type: "function" as const,
      name: "describe_tool",
      description: "Describe a fixture tool",
      inputSchema: { type: "object" },
      deferLoading: false,
    },
  ];
  const invalidResume = {
    id: 1,
    method: "thread/resume" as const,
    params: { threadId: "thread", dynamicTools },
  };
  await expect(transport.request(invalidResume)).rejects.toBeDefined();
  await settleIO();
  expect(peer.frames()).toEqual([initialize, { method: "initialized" }]);

  const start = {
    id: 2,
    method: "thread/start" as const,
    params: { dynamicTools, isolatedDynamicTools: true },
  };
  const accepted = transport.request(start);
  const response = {
    id: 2,
    error: { code: -32603, message: "fixture stops after observing the request" },
  };
  peer.sendFrame(response);
  await expect(accepted).resolves.toEqual(response);
  expect(peer.frames()).toEqual([initialize, { method: "initialized" }, start]);
});

test("steer requires a target and only accepts ordered text without model or policy changes", () => {
  const params = {
    threadId: "thread",
    expectedTurnId: "turn",
    clientUserMessageId: "attempt",
    input: ["one", "two"].map((text) => ({ type: "text", text, text_elements: [] })),
  };
  const frame = { id: 1, method: "turn/steer", params };
  expect(decodeRequest(frame)).toEqual(frame);
  for (const change of [
    { expectedTurnId: "" },
    { input: [] },
    { input: [{ type: "image" }] },
    { model: "other" },
    { effort: "high" },
    { approvalPolicy: "never" },
  ]) {
    expect(() => decodeRequest({ ...frame, params: { ...params, ...change } })).toThrow();
  }
});
