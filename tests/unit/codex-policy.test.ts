import { describe, expect, it, vi } from "vitest";
import { createAgentSessions } from "../../src/application/agent/session";
import { createSession } from "../../src/application/session";
import { openAgent, verifyDiagnostic } from "../../src/host/codex/isolation.js";
import type { AgentContext } from "../../src/host/codex/isolation.js";
import { diagnosticSettings } from "../../src/host/codex/process.js";
import type { ClientRequest, IncomingFrame, RpcReply } from "../../src/host/codex/protocol.js";
import { createCodexHost, trackCodexPorts } from "../../src/host/codex/runtime.js";
import { settleIO } from "../fixtures/codex/peer";

const cwd = "/fixture/work";
const signedIn = {
  account: { type: "chatgpt", email: "user@example.test", planType: "plus", workspaceName: null },
  userId: null,
  requiresOpenaiAuth: true,
  workspaceRouting: null,
};
const sandbox = { type: "readOnly", networkAccess: false };
const userLayer = {
  name: { type: "user", file: "/fixture/profile/config.toml", profile: null },
  version: "fixture",
  config: diagnosticSettings,
};
const { config: _config, ...origin } = userLayer;
const effective = {
  config: { ...diagnosticSettings, mcp_servers: {}, plugins: {} },
  origins: Object.fromEntries(
    [
      "approval_policy",
      "sandbox_mode",
      "web_search",
      "allow_login_shell",
      "features.shell_tool",
      "features.unified_exec",
      "features.codex_hooks",
      "features.remote_plugin",
      "features.apps",
    ].map((key) => [key, origin]),
  ),
  layers: [
    userLayer,
    {
      name: { type: "system", file: "/etc/codex/config.toml" },
      version: "empty",
      config: {},
    },
  ],
};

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

function fixture(overrides: Record<string, unknown> = {}, attested = true, cleanupFails = false) {
  const calls: string[] = [];
  const requests: ClientRequest[] = [];
  const transportClosed = Promise.withResolvers<void>();
  const listeners = new Set<(epoch: string, frame: IncomingFrame) => void>();
  const replies: RpcReply[] = [];
  const waiting = new AbortController();
  let beforeTurnReply: (() => void) | undefined;
  const emit = (frame: IncomingFrame) => {
    for (const listener of listeners) listener("fixture", frame);
  };
  let spawns = 0;
  let closed = 0;
  const defaults: Record<string, unknown> = {
    initialize: {
      userAgent: "server_debugger/0.179.0 fixture",
      codexHome: "/fixture/profile",
      platformFamily: "unix",
      platformOs: "linux",
    },
    "account/read": signedIn,
    "config/read": effective,
    "configRequirements/read": { requirements: null, supportsIndependentSpeedModes: true },
    "thread/start": {
      cwd,
      thread: { cwd, id: "thread", ephemeral: true },
      sandbox,
      approvalPolicy: "never",
      approvalsReviewer: "user",
      isolatedDynamicTools: true,
      instructionSources: [],
      runtimeWorkspaceRoots: [],
    },
    "turn/start": { turn },
  };
  const context: AgentContext = {
    async prepare() {
      if (!attested) return undefined;
      return {
        cwd,
        codexHome: "/fixture/profile",
        start() {
          spawns++;
          return {
            transport: {
              closed: transportClosed.promise,
              request(frame: ClientRequest) {
                calls.push(frame.method);
                requests.push(frame);
                if (frame.method === "turn/start") beforeTurnReply?.();
                const result = Object.hasOwn(overrides, frame.method)
                  ? overrides[frame.method]
                  : defaults[frame.method];
                if (result instanceof Error) return Promise.reject(result);
                return Promise.resolve({ id: frame.id, result });
              },
              respond(_id, reply) {
                replies.push(reply);
              },
              requestSignal() {
                return waiting.signal;
              },
              close() {},
              onFrame(listener) {
                listeners.add(listener);
                return () => {
                  listeners.delete(listener);
                };
              },
            },
            close() {
              closed++;
              if (cleanupFails) return Promise.reject(new Error("/sensitive/cleanup"));
              return Promise.resolve();
            },
          };
        },
        close() {
          return Promise.resolve();
        },
      };
    },
  };
  return {
    context,
    calls,
    requests,
    replies,
    emit,
    beforeTurnReply(callback: () => void) {
      beforeTurnReply = callback;
    },
    disconnect: transportClosed.resolve,
    get spawns() {
      return spawns;
    },
    get closed() {
      return closed;
    },
  };
}

it("projects scoped wire notifications and interrupts the original active turn", async () => {
  const desktop = createSession([], "fixture");
  const chat = desktop.openChat("A");
  const peer = fixture({ "turn/interrupt": {} });
  const sessions = createAgentSessions(desktop, async (scope) =>
    verifyDiagnostic(
      await openAgent("diagnostic", peer.context, {
        profileId: "fixture",
        scope,
        tools: {
          search: () => [],
          describe: () => undefined,
          invokeTool: () => Promise.resolve({ status: "ok" }),
        },
      }),
    ),
  );
  const id = await sessions.sendMessage(chat, "fixture");
  expect(id).toBe(turn.id);
  const params = { threadId: "thread", turnId: id, itemId: "item", delta: "text" };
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
    await host.openAgent("diagnostic");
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
      await expect(
        openAgent("diagnostic", peer.context).then(verifyDiagnostic),
      ).rejects.toMatchObject({ code });
      expect(peer.calls.filter((call) => /^(thread|turn)\//.test(call))).toEqual([]);
      expect(peer.spawns).toBe(code === "ISOLATION_UNVERIFIED" ? 0 : 1);
      expect(peer.closed).toBe(peer.spawns);
    }
  });

  it("binds input to the verified thread and rejects resume and raw RPC", async () => {
    const peer = fixture();
    const port = await openAgent("diagnostic", peer.context);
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
    const port = await openAgent("diagnostic", peer.context, {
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
    const port = await openAgent("diagnostic", peer.context);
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
    const port = await openAgent("diagnostic", peer.context);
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
      await expect(
        openAgent("diagnostic", peer.context).then(verifyDiagnostic),
      ).rejects.toMatchObject({ code: "POLICY_UNVERIFIED" });
      expect(peer.calls).not.toContain("thread/start");
    },
  );

  it("preserves AUTH_REQUIRED when cleanup fails and never retries the lease", async () => {
    const peer = fixture({ "account/read": { ...signedIn, account: null } }, true, true);
    const port = await openAgent("diagnostic", peer.context);
    await expect(verifyDiagnostic(port)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    await expect(port.close()).rejects.toMatchObject({ code: "ISOLATION_UNVERIFIED" });
    await expect(port.closed).rejects.toMatchObject({ code: "ISOLATION_UNVERIFIED" });
    expect(peer.closed).toBe(1);
  });

  it("remembers a failed cleanup after the transport dies without retrying it", async () => {
    const peer = fixture({}, true, true);
    const host = trackCodexPorts((mode) => openAgent(mode, peer.context));
    const port = await host.openAgent("diagnostic");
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
    const session = await verifyDiagnostic(await openAgent("diagnostic", peer.context));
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
