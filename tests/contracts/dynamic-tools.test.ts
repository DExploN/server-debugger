import { expect, onTestFinished, test, vi } from "vitest";
import ps from "../../src/main/stock-plugins/ps/plugin.json";
import { createDiagnosticCatalog } from "../../src/application/agent/diagnostic-catalog";
import type { DiagnosticCatalog } from "../../src/application/agent/tools";
import { createCatalog } from "../../src/application/plugins/catalog";
import type { ActionReply } from "../../src/application/ports";
import { createSession } from "../../src/application/session";
import { parseManifest } from "../../src/contracts/plugin";
import { attachDynamicTools, diagnosticTools } from "../../src/host/codex/dynamic";
import { decodeRequest } from "../../src/host/codex/protocol";
import { accountRead, accountResult, settleIO } from "../fixtures/codex/peer";
import { threadId, toolPeer, turnId } from "../fixtures/codex/tool-call";

async function setup(timeout?: number, commandReplay?: DiagnosticCatalog["commandReplay"]) {
  const session = createSession([], "fixture-session");
  const scope = session.scope(session.openChat("Fixture"));
  const peer = await toolPeer(timeout);
  let revision = "v1";
  const summary = () => ({ id: "sample", name: "Sample", description: "Read a fixture", revision });
  const invokeTool = vi.fn<DiagnosticCatalog["invokeTool"]>(() =>
    Promise.resolve({ status: "ok" }),
  );
  const router = attachDynamicTools(peer.transport, {
    profileId: "fixture-profile",
    scope,
    threadId,
    tools: {
      search: (_scope, query) => (query === "sample" ? [summary()] : []),
      describe: (_scope, id) => (id === "sample" ? { ...summary(), input: {} } : undefined),
      invokeTool,
      ...(commandReplay && { commandReplay }),
    },
  });
  onTestFinished(() => {
    router.close();
    peer.close();
  });
  router.start(turnId);
  return {
    peer,
    router,
    invokeTool,
    scope,
    refresh: () => {
      revision = "v2";
    },
  };
}

function response(id: string | number, success: boolean, value: unknown) {
  return {
    id,
    result: { success, contentItems: [{ type: "inputText", text: JSON.stringify(value) }] },
  };
}

test("advertises exactly three flat functions in the pinned thread schema", () => {
  const dynamicTools = diagnosticTools();
  expect(dynamicTools.map(({ name }) => name)).toEqual([
    "search_tools",
    "describe_tool",
    "execute_tool",
  ]);
  expect(
    decodeRequest({
      id: 0,
      method: "thread/start",
      params: { isolatedDynamicTools: true, dynamicTools },
    }),
  ).toMatchObject({ params: { dynamicTools } });
  expect(() =>
    decodeRequest({
      id: 0,
      method: "thread/resume",
      params: { threadId, dynamicTools },
    }),
  ).toThrow();
});

test("an item completed with failure rejects a late request", async () => {
  const { peer, invokeTool } = await setup();
  const args = { toolId: "sample", revision: "v1", args: {} };
  peer.item("execute_tool", args);
  peer.send({
    method: "item/completed",
    params: {
      threadId,
      turnId,
      item: {
        type: "dynamicToolCall",
        id: "call",
        namespace: null,
        tool: "execute_tool",
        arguments: args,
        status: "failed",
      },
    },
  });
  peer.call(1, "execute_tool", args);
  await settleIO();
  expect(invokeTool).not.toHaveBeenCalled();
  expect(peer.replies()).toEqual([response(1, false, { code: "DENIED" })]);
});

test("an old queued result becomes a refusal at stdin drain", async () => {
  const { peer, router, invokeTool } = await setup();
  const args = { toolId: "sample", revision: "v1", args: {} };
  peer.holdWrites();
  const account = peer.transport.request(accountRead);
  peer.item("execute_tool", args);
  peer.call(42, "execute_tool", args);
  await settleIO();
  expect(invokeTool).toHaveBeenCalledTimes(1);
  expect(peer.replies()).toEqual([accountRead]);
  router.end();
  router.start("next");
  peer.send({ id: accountRead.id, result: accountResult });
  await account;
  peer.releaseWrites();
  await settleIO();
  expect(peer.replies()).toEqual([
    accountRead,
    { id: 42, result: { success: false, contentItems: [] } },
  ]);
});

test("a target revoked and re-selected before draining cannot deliver the old output", async () => {
  const session = createSession([
    { id: "a", alias: "A" },
    { id: "b", alias: "B" },
  ]);
  const chat = session.openChat("Fixture");
  session.setServers(chat, ["a"]);
  const peer = await toolPeer();
  const invokeTool = vi.fn<DiagnosticCatalog["invokeTool"]>(() =>
    Promise.resolve({
      status: "ok",
      output: { status: "ok", stdout: { value: "output of A", sources: ["public"] } },
    }),
  );
  const router = attachDynamicTools(peer.transport, {
    profileId: "fixture",
    scope: session.contextScope(chat),
    threadId,
    tools: {
      actionScope: (context, input) =>
        session.actionScope(
          context,
          input.tool === "execute_tool" ? [String(input.args.target)] : undefined,
        ),
      selectedAliases: session.selectedAliases,
      search: () => [],
      describe: () => ({
        id: "sample",
        name: "Sample",
        description: "Read",
        revision: "v1",
        input: {},
      }),
      invokeTool,
    },
  });
  onTestFinished(async () => {
    router.close();
    peer.close();
    await session.close();
  });
  router.start(turnId);
  const args = { toolId: "sample", revision: "v1", args: { target: "A" } };
  peer.holdWrites();
  const account = peer.transport.request(accountRead);
  peer.item("execute_tool", args);
  peer.call(42, "execute_tool", args);
  await settleIO();
  expect(invokeTool).toHaveBeenCalledOnce();
  expect(peer.replies()).toEqual([accountRead]);
  session.setServers(chat, ["b"]);
  session.setServers(chat, ["a", "b"]);
  peer.send({ id: accountRead.id, result: accountResult });
  await account;
  peer.releaseWrites();
  await settleIO();
  expect(peer.replies().at(-1)).toEqual({
    id: 42,
    result: {
      success: false,
      contentItems: [
        { type: "inputText", text: '{"code":"DENIED"}' },
        { type: "inputText", text: '{"selectedAliases":["A","B"]}' },
      ],
    },
  });
  const next = { ...args, args: { target: "B" } };
  peer.item("execute_tool", next, { id: "surviving" });
  peer.call(43, "execute_tool", next, { callId: "surviving" });
  await settleIO();
  expect(invokeTool).toHaveBeenCalledTimes(2);
  expect(peer.replies().at(-1)).toMatchObject({
    id: 43,
    result: {
      success: true,
      contentItems: [
        expect.anything(),
        { type: "inputText", text: '{"selectedAliases":["A","B"]}' },
      ],
    },
  });
});

test.each(["item first", "RPC first", "awaiting confirmation"])(
  "a pending checked command loses its sudo binding (%s)",
  async (order) => {
    const endpoint = { hostname: "a.invalid", port: 22, user: "tester" };
    const session = createSession(
      { status: "ready", revision: 1, targets: [{ id: "a", alias: "A" }] },
      undefined,
      undefined,
      { grants: [], save: () => {}, resolve: async () => endpoint, report: () => {} },
    );
    const chatId = session.openChat("Fixture");
    session.setServers(chatId, ["a"], session.snapshot().revision);
    const catalog = createCatalog(parseManifest);
    const { revision } = catalog.registerStock(ps, "fixture");
    const invokeTool = vi.fn(() => Promise.resolve<ActionReply>({ status: "ok" }));
    const peer = await toolPeer();
    const router = attachDynamicTools(peer.transport, {
      profileId: "fixture",
      scope: session.contextScope(chatId),
      threadId,
      tools: createDiagnosticCatalog({ session, catalog, invokeTool }),
    });
    onTestFinished(async () => {
      router.close();
      peer.close();
      await session.close();
    });
    const confirmed = Promise.withResolvers<boolean>();
    router.start(turnId, confirmed.promise);
    const args = { toolId: "ps", revision, args: { target: "A", args: ["-e"] } };
    if (order !== "RPC first") peer.item("execute_tool", args);
    if (order !== "item first") peer.call(1, "execute_tool", args);
    await settleIO();

    await session.applyServers(
      {
        chatId,
        serverIds: ["a"],
        sudo: [{ id: "a", system: true, docker: false }],
        revision: session.snapshot().revision,
        importRevision: 1,
      },
      () => true,
    );
    if (order === "RPC first") peer.item("execute_tool", args);
    if (order === "item first") peer.call(1, "execute_tool", args);
    confirmed.resolve(true);
    await settleIO();
    expect(invokeTool).not.toHaveBeenCalled();
    const denied = response(1, false, { code: "DENIED" });
    denied.result.contentItems.push({ type: "inputText", text: '{"selectedAliases":["A"]}' });
    expect(peer.replies()).toEqual([denied]);
    peer.item("execute_tool", args, { id: "fresh" });
    peer.call(2, "execute_tool", args, { callId: "fresh" });
    await settleIO();
    expect(invokeTool).toHaveBeenCalledOnce();
  },
);

test("a completed call returns its status to an identical new RPC without replaying output", async () => {
  const { peer, invokeTool } = await setup();
  const args = { toolId: "sample", revision: "v1", args: {} };
  const output = { status: "ok", stdout: { value: "first result", sources: ["public"] } } as const;
  invokeTool.mockResolvedValueOnce({ status: "ok", output });
  peer.item("execute_tool", args);
  peer.call(1, "execute_tool", args);
  await settleIO();
  peer.send({
    method: "item/completed",
    params: {
      threadId,
      turnId,
      item: {
        type: "dynamicToolCall",
        id: "call",
        namespace: null,
        tool: "execute_tool",
        arguments: args,
        status: "completed",
      },
    },
  });
  peer.call(2, "execute_tool", args);
  peer.call(3, "execute_tool", { ...args, args: { other: true } });
  await settleIO();
  expect(invokeTool).toHaveBeenCalledTimes(1);
  expect(peer.replies()).toEqual([
    response(1, true, { status: "ok", output }),
    response(2, true, { status: "ok" }),
    response(3, false, { status: "denied", code: "ID_REUSED" }),
  ]);
});

test("a changed command mode preserves the original result and denies duplicate RPCs", async () => {
  let current = true;
  const { peer, invokeTool } = await setup(undefined, () => () => current);
  const args = { toolId: "sample", revision: "v1", args: {} };
  const output = { status: "ok", stdout: { value: "first result", sources: ["public"] } } as const;
  const result = Promise.withResolvers<ActionReply>();
  invokeTool.mockReturnValueOnce(result.promise);
  peer.item("execute_tool", args);
  peer.call(1, "execute_tool", args);
  peer.call(2, "execute_tool", args);
  await settleIO();
  current = false;
  result.resolve({ status: "ok", output });
  await settleIO();
  peer.call(3, "execute_tool", args);
  await settleIO();
  expect(invokeTool).toHaveBeenCalledTimes(1);
  expect(peer.replies()).toEqual([
    response(1, true, { status: "ok", output }),
    { id: 2, result: { success: false, contentItems: [] } },
    { id: 3, result: { success: false, contentItems: [] } },
  ]);
});

test("an operator reason reaches only the original RPC, including overlapping duplicates", async () => {
  const { peer, invokeTool } = await setup();
  const args = { toolId: "sample", revision: "v1", args: {} };
  const denial = { status: "denied", code: "OPERATOR_DECLINED" } as const;
  const decision = Promise.withResolvers<ActionReply>();
  invokeTool.mockReturnValueOnce(decision.promise);
  peer.item("execute_tool", args);
  peer.call(1, "execute_tool", args);
  peer.call(2, "execute_tool", args);
  await settleIO();
  const reason = "Покажи только запущенные контейнеры";
  decision.resolve({ ...denial, reason });
  await settleIO();
  peer.call(3, "execute_tool", args);
  await settleIO();
  expect(invokeTool).toHaveBeenCalledTimes(1);
  expect(peer.replies()).toEqual([
    response(1, false, { ...denial, reason }),
    response(2, false, denial),
    response(3, false, denial),
  ]);
});

test("search and describe use the live catalog in the same turn", async () => {
  const { peer, invokeTool, refresh, scope } = await setup();
  const describe = { toolId: "sample" };
  peer.item("describe_tool", describe, { id: "before" });
  peer.call(1, "describe_tool", describe, { callId: "before" });
  await settleIO();
  expect(peer.replies()).toEqual([
    response(1, true, {
      id: "sample",
      name: "Sample",
      description: "Read a fixture",
      revision: "v1",
      input: {},
    }),
  ]);

  refresh();
  const search = { query: "sample" };
  const old = { ...describe, revision: "v1", args: {} };
  const current = { ...old, revision: "v2" };
  peer.item("search_tools", search, { id: "live-search" });
  peer.call(2, "search_tools", search, { callId: "live-search" });
  peer.item("execute_tool", old, { id: "old" });
  peer.call(3, "execute_tool", old, { callId: "old" });
  peer.item("execute_tool", current, { id: "new" });
  peer.call(4, "execute_tool", current, { callId: "new" });
  await settleIO();
  expect(peer.replies()).toEqual([
    response(1, true, {
      id: "sample",
      name: "Sample",
      description: "Read a fixture",
      revision: "v1",
      input: {},
    }),
    response(2, true, [
      { id: "sample", name: "Sample", description: "Read a fixture", revision: "v2" },
    ]),
    response(3, false, { code: "STALE", message: "Call describe_tool again" }),
    response(4, true, { status: "ok" }),
  ]);
  expect(invokeTool).toHaveBeenCalledExactlyOnceWith(
    scope,
    {
      key: {
        profileId: "fixture-profile",
        sessionId: scope.sessionId,
        chatId: scope.chatId,
        dialogId: threadId,
        turnId,
        callId: "new",
      },
      ...current,
    },
    expect.objectContaining({ guard: expect.anything() }),
  );
});

test("rejects foreign bindings, mismatched items and malformed arguments", async () => {
  const { peer, invokeTool } = await setup();
  const args = { toolId: "sample", revision: "v1", args: {} };
  peer.item("execute_tool", args);
  peer.send({
    method: "item/tool/call",
    params: {
      threadId,
      turnId,
      callId: "call",
      namespace: null,
      tool: "execute_tool",
      arguments: args,
    },
  });
  await settleIO();
  expect(peer.replies()).toEqual([]);
  peer.call(1, "execute_tool", args, { threadId: "foreign" });
  peer.call(2, "execute_tool", args, { turnId: "foreign" });
  peer.call(3, "execute_tool", args, { namespace: "foreign" });
  peer.call(4, "execute_tool", args, { arguments: { ...args, chatId: "foreign" } });
  peer.call(5, "sample", args);
  peer.call(6, "execute_tool", { ...args, args: { foreign: true } });
  await settleIO();
  expect(invokeTool).not.toHaveBeenCalled();
  expect(peer.replies()).toEqual(
    [1, 2, 3, 4, 5, 6].map((id) => response(id, false, { code: "DENIED" })),
  );
});

test("a missing item times out once and a late item does not revive the call", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { peer, invokeTool } = await setup(100);
  const args = { toolId: "sample", revision: "v1", args: {} };
  peer.call(1, "execute_tool", args);
  await settleIO();
  await vi.advanceTimersByTimeAsync(100);
  peer.item("execute_tool", args);
  await settleIO();
  expect(peer.replies()).toEqual([
    {
      id: 1,
      result: {
        success: false,
        contentItems: [
          {
            type: "inputText",
            text: "Codex server request timed out",
          },
        ],
      },
    },
  ]);
  expect(invokeTool).not.toHaveBeenCalled();
});

test("duplicate requests share the item deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { peer, invokeTool } = await setup();
  const args = { toolId: "sample", revision: "v1", args: {} };
  peer.call(1, "execute_tool", args);
  await settleIO();
  await vi.advanceTimersByTimeAsync(1_500);
  peer.call(2, "execute_tool", args);
  await settleIO();
  await vi.advanceTimersByTimeAsync(500);
  peer.item("execute_tool", args);
  await settleIO();
  expect(peer.replies()).toEqual([1, 2].map((id) => response(id, false, { code: "DENIED" })));
  expect(invokeTool).not.toHaveBeenCalled();
});
