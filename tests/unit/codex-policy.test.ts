import { describe, expect, it, vi } from "vitest";
import { createAgentSessions } from "../../src/application/agent/session";
import { createSession } from "../../src/application/session";
import { openAgent, verifyDiagnostic } from "../../src/host/codex/isolation.js";
import { createCodexHost, trackCodexPorts } from "../../src/host/codex/runtime.js";
import { settleIO } from "../fixtures/codex/peer";

import {
  cwd,
  effective,
  policyPeer as fixture,
  sandbox,
  signedIn,
  turn,
} from "../fixtures/codex/policy-peer";

it("projects scoped wire notifications and interrupts the original active turn", async () => {
  const desktop = createSession(
    {
      status: "ready",
      revision: 1,
      targets: [
        { id: "stage", alias: "Stage" },
        { id: "other", alias: "Other" },
      ],
    },
    "fixture",
  );
  const chat = desktop.openChat("A");
  const other = desktop.openChat("B");
  desktop.setServers(chat, ["stage"], desktop.snapshot().revision);
  desktop.setServers(other, ["other"], desktop.snapshot().revision);
  const replies = { "turn/interrupt": {}, "turn/start": { turn } };
  const peer = fixture(replies);
  const sessions = createAgentSessions(desktop, async (scope) =>
    verifyDiagnostic(
      await openAgent(peer.context, {
        profileId: "fixture",
        scope,
        tools: {
          actionScope: (context) => desktop.actionScope(context),
          selectedAliases: desktop.selectedAliases,
          search: () => [],
          describe: () => undefined,
          invokeTool: () => Promise.resolve({ status: "ok" }),
        },
      }),
    ),
  );
  const id = await sessions.sendMessage(chat, "fixture");
  expect(id).toBe(turn.id);
  expect(peer.requests.find(({ method }) => method === "thread/start")).toMatchObject({
    params: {
      baseInstructions:
        "Use only the diagnostic tools provided by Server Debugger. " +
        "Use cat to read a file. For selected lines, describe pipeline and each stage, " +
        "then use pipeline revision 2 with one target and cat followed by head, grep or tail. " +
        "Use search_tools to find a suitable plugin before falling back to ssh-exec. " +
        "Describe ssh-exec before calling it. Set purpose to the overall effect and details to " +
        "an explanation of each command, its arguments, flags and redirections. " +
        "On EXPLANATION_REQUIRED, use a new call with the exact target and command in revision, " +
        "retain the original stdin if present, and write explanations for the revised request." +
        '\nSelected SSH aliases: ["Stage"].',
    },
  });
  const params = { threadId: "thread", turnId: id, itemId: "item", delta: "text" };
  desktop.setServers(chat, ["stage", "other"], desktop.snapshot().revision);
  peer.emit({ method: "item/agentMessage/delta", params: { ...params, threadId: "foreign" } });
  peer.emit({ method: "item/agentMessage/delta", params: { ...params, turnId: "foreign" } });
  peer.emit({ method: "item/agentMessage/delta", params });
  await sessions.interrupt(chat, id);
  expect(peer.requests.at(-1)).toMatchObject({
    method: "turn/interrupt",
    params: { threadId: "thread", turnId: id },
  });
  expect(sessions.snapshot(chat)?.turns).toMatchObject([
    { status: "inProgress", messages: [{ text: "text" }] },
  ]);
  peer.emit({
    method: "item/completed",
    params: { ...params, item: { type: "agentMessage", id: "item", text: "final" } },
  });
  peer.emit({
    method: "turn/completed",
    params: { threadId: "thread", turn: { ...turn, status: "interrupted" } },
  });
  expect(sessions.snapshot(chat)?.turns).toEqual([
    {
      id,
      status: "interrupted",
      messages: [{ id: "item", role: "assistant", text: "final", complete: true }],
    },
  ]);
  await expect(sessions.interrupt(chat, id)).rejects.toThrow("Turn unavailable");
  replies["turn/start"] = { turn: { ...turn, id: "next" } };
  await expect(sessions.sendMessage(chat, "next message")).resolves.toBe("next");
  expect(peer.requests.at(-1)).toMatchObject({
    method: "turn/start",
    params: {
      threadId: "thread",
      input: [
        expect.anything(),
        {
          text: expect.stringContaining('["Stage","Other"]'),
        },
      ],
    },
  });
  expect(peer.requests.filter(({ method }) => method === "thread/start")).toHaveLength(1);
  await desktop.closeChat(chat);
});

it("refuses a saved thread in the production host before reserving a process", async () => {
  const desktop = createSession([], "fixture");
  const scope = desktop.scope(desktop.openChat("A"));
  const reserve = vi.fn(async () => undefined);
  const host = createCodexHost("/fixture", reserve);
  await expect(host.openDiagnosticThread(scope, "saved")).rejects.toMatchObject({ code: "DENIED" });
  expect(reserve).not.toHaveBeenCalled();
  await host.close();
});

describe("diagnostic policy", () => {
  it("forgets ports whose close signal already settled", async () => {
    const closed = Promise.withResolvers<void>();
    let closes = 0;
    const host = trackCodexPorts(() =>
      Promise.resolve({
        closed: closed.promise,
        resume: () => Promise.reject(new Error("DENIED")),
        close: () => {
          closes++;
          return Promise.resolve();
        },
      }),
    );
    await host.openAgent();
    closed.resolve();
    await host.close();
    expect(closes).toBe(0);
  });
  it("fail before starting unsafe chat", async () => {
    const cases = [
      { peer: fixture({}, false), code: "ISOLATION_UNVERIFIED" },
      { peer: fixture({ "config/read": new Error("fixture") }), code: "POLICY_UNVERIFIED" },
      {
        peer: fixture({
          "config/read": { ...effective, config: { ...effective.config, unrecognized: true } },
        }),
        code: "POLICY_UNVERIFIED",
      },
      {
        peer: fixture({
          "configRequirements/read": {
            supportsIndependentSpeedModes: true,
            requirements: { mcpServers: { foreign: { enabled: true } } },
          },
        }),
        code: "POLICY_UNVERIFIED",
      },
      {
        peer: fixture({ "config/read": { ...effective, cwd: "/foreign" } }),
        code: "POLICY_UNVERIFIED",
      },
      { peer: fixture({ "account/read": { ...signedIn, account: null } }), code: "AUTH_REQUIRED" },
      { peer: fixture({ "account/read": new Error("fixture") }), code: "AUTH_UNVERIFIED" },
    ];
    for (const { peer, code } of cases) {
      await expect(openAgent(peer.context).then(verifyDiagnostic)).rejects.toMatchObject({ code });
      expect(peer.calls.filter((call) => /^(thread|turn)\//.test(call))).toEqual([]);
      expect(peer.spawns).toBe(code === "ISOLATION_UNVERIFIED" ? 0 : 1);
      expect(peer.closed).toBe(peer.spawns);
    }
  });

  it("binds input to the verified thread and rejects resume and raw RPC", async () => {
    const peer = fixture();
    const port = await openAgent(peer.context);
    await expect(port.resume("old")).rejects.toMatchObject({ code: "DENIED" });
    expect(port).not.toHaveProperty("request");
    const session = await verifyDiagnostic(port);
    expect(peer.calls.filter((call) => call === "turn/start")).toEqual([]);
    await session.startTurn("synthetic input");
    expect(peer.calls.at(-1)).toBe("turn/start");
    expect(peer.calls.filter((call) => call === "config/read")).toHaveLength(2);
    await port.close();
  });

  it("does not reopen an interrupted turn when turn/start replies inProgress", async () => {
    const peer = fixture();
    peer.beforeTurnReply(() =>
      peer.emit({
        method: "turn/completed",
        params: { threadId: "thread", turn: { ...turn, status: "interrupted" } },
      }),
    );
    const desktop = createSession([], "fixture");
    const scope = desktop.scope(desktop.openChat("A"));
    const invokeTool = vi.fn(() => Promise.resolve({ status: "ok" } as const));
    const port = await openAgent(peer.context, {
      profileId: "fixture",
      scope,
      tools: {
        search: () => [],
        describe: () => ({
          id: "sample",
          name: "sample",
          description: "Sample",
          revision: "v1",
          input: {},
        }),
        invokeTool,
      },
    });
    try {
      const session = await verifyDiagnostic(port);
      await session.startTurn("interrupted");
      const arguments_ = { toolId: "sample", revision: "v1", args: {} };
      const params = { threadId: "thread", turnId: turn.id };
      peer.emit({
        method: "item/started",
        params: {
          ...params,
          item: {
            type: "dynamicToolCall",
            id: "call",
            status: "inProgress",
            tool: "execute_tool",
            namespace: null,
            arguments: arguments_,
          },
        },
      });
      peer.emit({
        id: 42,
        method: "item/tool/call",
        params: {
          ...params,
          callId: "call",
          tool: "execute_tool",
          namespace: null,
          arguments: arguments_,
        },
      });
      await settleIO();
      expect(invokeTool).not.toHaveBeenCalled();
      expect(peer.replies).toEqual([
        { id: 42, result: expect.objectContaining({ success: false }) },
      ]);
      await session.startTurn("next");
      expect(peer.calls.filter((method) => method === "turn/start")).toHaveLength(2);
    } finally {
      await port.close();
    }
  });

  it("denies disallowed input without sending any RPC", async () => {
    const peer = fixture();
    const port = await openAgent(peer.context);
    const session = await verifyDiagnostic(port);
    const sent = peer.calls.length;
    await expect(
      session.startTurn({ rpc: "thread/shellCommand" } as unknown as string),
    ).rejects.toMatchObject({ code: "DENIED" });
    await expect(port.resume("foreign")).rejects.toMatchObject({ code: "DENIED" });
    expect(peer.calls).toHaveLength(sent);
    await port.close();
  });

  it.each([
    { cwd: "/outside" },
    { isolatedDynamicTools: false },
    { isolatedDynamicTools: undefined },
    { instructionSources: ["/foreign/AGENTS.md"] },
    { runtimeWorkspaceRoots: ["/foreign"] },
  ])("closes a divergent thread before sending input (%j)", async (override) => {
    const peer = fixture({
      "thread/start": {
        cwd,
        thread: { cwd, id: "thread", ephemeral: true },
        sandbox,
        approvalPolicy: "never",
        approvalsReviewer: "user",
        isolatedDynamicTools: true,
        instructionSources: [],
        runtimeWorkspaceRoots: [],
        ...override,
      },
    });
    const port = await openAgent(peer.context);
    await expect(verifyDiagnostic(port)).rejects.toMatchObject({ code: "POLICY_UNVERIFIED" });
    expect(peer.calls).not.toContain("turn/start");
    expect(peer.closed).toBe(1);
  });

  it.each(["mcp_servers", "plugins"])(
    "rejects missing %s before creating a thread",
    async (key) => {
      const config: Record<string, unknown> = { ...effective.config };
      delete config[key];
      const peer = fixture({ "config/read": { ...effective, config } });
      await expect(openAgent(peer.context).then(verifyDiagnostic)).rejects.toMatchObject({
        code: "POLICY_UNVERIFIED",
      });
      expect(peer.calls).not.toContain("thread/start");
    },
  );

  it("preserves AUTH_REQUIRED when cleanup fails and never retries the lease", async () => {
    const peer = fixture({ "account/read": { ...signedIn, account: null } }, true, true);
    const port = await openAgent(peer.context);
    await expect(verifyDiagnostic(port)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    await expect(port.close()).rejects.toMatchObject({ code: "ISOLATION_UNVERIFIED" });
    await expect(port.closed).rejects.toMatchObject({ code: "ISOLATION_UNVERIFIED" });
    expect(peer.closed).toBe(1);
  });

  it("remembers a failed cleanup after the transport dies without retrying it", async () => {
    const peer = fixture({}, true, true);
    const host = trackCodexPorts(() => openAgent(peer.context));
    const port = await host.openAgent();
    const session = await verifyDiagnostic(port);
    const sent = peer.calls.length;
    peer.disconnect();
    await expect(port.closed).rejects.toMatchObject({
      code: "ISOLATION_UNVERIFIED",
      message: "Codex operating system isolation could not be confirmed",
    });
    await expect(session.startTurn("after exit")).rejects.toMatchObject({ code: "DENIED" });
    expect(peer.calls).toHaveLength(sent);
    const shutdown = host.close();
    await expect(shutdown).rejects.toMatchObject({ code: "ISOLATION_UNVERIFIED" });
    expect(host.close()).toBe(shutdown);
    expect(peer.closed).toBe(1);
  });

  it("rechecks effective settings after thread creation and revokes input on a change", async () => {
    const overrides: Record<string, unknown> = {};
    const peer = fixture(overrides);
    const session = await verifyDiagnostic(await openAgent(peer.context));
    overrides["config/read"] = {
      ...effective,
      config: { ...effective.config, mcp_servers: { foreign: { enabled: true } } },
    };
    await expect(session.startTurn("fixture")).rejects.toMatchObject({ code: "POLICY_UNVERIFIED" });
    await expect(session.startTurn("fixture")).rejects.toMatchObject({ code: "DENIED" });
    expect(peer.calls).not.toContain("turn/start");
    expect(peer.closed).toBe(1);
  });
});
