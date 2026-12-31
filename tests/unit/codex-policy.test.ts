import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createTransport } from "../../src/host/codex/transport.js";

import { projectInstallation } from "../../src/host/codex/process.js";
import { describe, expect, it, vi } from "vitest";
import { createAgentSessions } from "../../src/application/agent/session";
import { createSession } from "../../src/application/session";
import { openAgent, readModelCatalog, verifyDiagnostic } from "../../src/host/codex/isolation.js";
import { diagnosticHost, trackCodexPorts } from "../../src/host/codex/runtime.js";
import { systemPrompt } from "../../src/host/codex/system-prompt.js";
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
      developerInstructions: `${systemPrompt([])}\nSelected SSH aliases: ["Stage"].`,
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
  const host = diagnosticHost({ prepare: reserve });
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
          "config/read": {
            ...effective,
            config: { ...effective.config, sandbox_mode: "workspace-write" },
          },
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
        peer: fixture({ "config/read": { ...effective, layers: [{ name: "foreign" }] } }),
        code: "POLICY_UNVERIFIED",
      },
      ...[
        { ...effective.layers[0], disabledReason: "untrusted" },
        { ...effective.layers[0], config: {} },
        { ...effective.layers[0], name: { type: "project", dotCodexFolder: "/another/.codex" } },
      ].map((layer) => ({
        peer: fixture({ "config/read": { ...effective, layers: [layer] } }),
        code: "POLICY_UNVERIFIED",
      })),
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
    { isolatedDynamicTools: true },
    { activePermissionProfile: null },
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
        modelProvider: "openai",
        activePermissionProfile: { id: "diagnostic", extends: null },
        instructionSources: [],
        runtimeWorkspaceRoots: [cwd],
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

  it.each([
    { mcp_servers: { foreign: { enabled: true } } },
    {
      permissions: {
        diagnostic: { ...effective.config.permissions.diagnostic, network: { enabled: true } },
      },
    },
    { permissions: { diagnostic: { ...effective.config.permissions.diagnostic, filesystem: {} } } },
    { features: { ...effective.config.features, hooks: true } },
    { features: { ...effective.config.features, plugins: true } },
  ])("revokes input on effective policy change %j", async (change) => {
    const overrides: Record<string, unknown> = {};
    const peer = fixture(overrides);
    const session = await verifyDiagnostic(await openAgent(peer.context));
    overrides["config/read"] = {
      ...effective,
      config: { ...effective.config, ...change },
    };
    await expect(session.startTurn("fixture")).rejects.toMatchObject({ code: "POLICY_UNVERIFIED" });
    await expect(session.startTurn("fixture")).rejects.toMatchObject({ code: "DENIED" });
    expect(peer.calls).not.toContain("turn/start");
    expect(peer.closed).toBe(1);
  });
});

it("pins one trusted native installation for project catalog and chat", async ({
  onTestFinished,
}) => {
  const home = await mkdtemp(join(tmpdir(), "codex-install-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  const version = "0.179.0";
  const settings = { cwd: workspace, revision: "fixture" };
  const bin = join(home, ".nvm/versions/node/v24.0.0/bin");
  const root = join(bin, "../lib/node_modules/@openai/codex");
  const wrapper = join(root, "bin/codex.js");
  const binary = join(
    root,
    "node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex",
  );
  await mkdir(bin, { recursive: true });
  await mkdir(dirname(wrapper), { recursive: true });
  await mkdir(dirname(binary), { recursive: true });
  const marker = join(home, "wrapper-ran");
  await writeFile(wrapper, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o700 });
  await chmod(wrapper, 0o775);
  const link = join(bin, "codex");
  await symlink("../lib/node_modules/@openai/codex/bin/codex.js", link);
  function compile(path: string, release: string) {
    execFileSync("gcc", ["-x", "c", "-", "-o", path], {
      input: `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc == 2 && !strcmp(argv[1], "--version")) return puts("codex-cli ${release}") < 0;
  if (argc != 4 || getenv("SECRET")) return 1;
  if (strcmp(getenv("HOME"), "${home}") || strcmp(argv[0], "${binary}") ||
      strcmp(argv[1], "-c") || strcmp(argv[2], "project_root_markers=[]") ||
      strcmp(argv[3], "app-server") || chdir(getenv("CODEX_HOME"))) return 2;
  FILE *responses = fopen("responses", "r");
  if (!responses) return 3;
  char line[65536];
  while (fgets(line, sizeof(line), stdin)) {
    if (strstr(line, "initialized")) continue;
    if (!fgets(line, sizeof(line), responses)) return 4;
    fputs(line, stdout);
    fflush(stdout);
  }
}`,
    });
  }
  compile(binary, version);
  await chmod(dirname(binary), 0o775);
  const env = { HOME: home, PATH: "", SECRET: "fixture", CODEX_VERSION: "auto" };
  const discover = (overrides = {}) => projectInstallation(workspace, { ...env, ...overrides });
  for (const profile of [undefined, join(home, "profile")]) {
    const installation = await discover({ CODEX_HOME: profile });
    expect(installation.binary).toBe(binary);
    const codexHome = profile ?? join(home, ".codex");
    await mkdir(codexHome);
    for (const catalog of [true, false]) {
      const results = [
        {
          userAgent: `server_debugger/${version} fixture`,
          codexHome,
          platformFamily: "unix",
          platformOs: "linux",
        },
        JSON.parse(
          JSON.stringify(effective)
            .replaceAll("/fixture/profile", codexHome)
            .replaceAll("/fixture/work", workspace),
        ),
        { requirements: null, supportsIndependentSpeedModes: true },
        signedIn,
        catalog
          ? { data: [], nextCursor: null }
          : {
              cwd: workspace,
              thread: { cwd: workspace, id: "thread", ephemeral: true },
              sandbox,
              approvalPolicy: "never",
              approvalsReviewer: "user",
              modelProvider: "openai",
              activePermissionProfile: { id: "diagnostic", extends: null },
              instructionSources: [],
              runtimeWorkspaceRoots: [workspace],
            },
      ];
      await writeFile(
        join(codexHome, "responses"),
        results.map((result, id) => JSON.stringify({ id, result })).join("\n") + "\n",
      );
      const port = await openAgent({
        async prepare() {
          const child = await installation.start(settings, () => true);
          const closed = once(child, "close");
          const transport = createTransport(
            child,
            {
              maxFrameBytes: 65536,
              maxIncomingFrames: 8,
              maxOutgoingFrames: 8,
              requestTimeoutMs: 2000,
            },
            {},
          );
          async function close() {
            transport.close();
            expect(await closed).toEqual([0, null]);
          }
          return {
            cwd: workspace,
            codexHome: installation.codexHome,
            version: installation.version,
            policy: (await fixture().context.prepare())!.policy,
            start: () => ({ transport, close }),
            close,
          };
        },
      });
      if (catalog) expect(await readModelCatalog(port)).toEqual([]);
      else await (await verifyDiagnostic(port)).close();
    }
  }
  const explicit = join(home, "codex");
  compile(explicit, "0.180.0");
  expect((await discover({ PATH: home })).binary).toBe(explicit);
  expect((await discover({ PATH: bin + ":" + home })).binary).toBe(binary);
  for (const path of [link, wrapper])
    expect((await discover({ PATH: home, SD_CODEX_LOCAL: path })).binary).toBe(binary);
  await chmod(binary, 0o775);
  await expect(discover({ PATH: home, SD_CODEX_LOCAL: link })).rejects.toThrow("Cannot trust");
  await chmod(binary, 0o755);
  expect(
    (await discover({ PATH: home, SD_CODEX_LOCAL: binary, CODEX_VERSION: version })).binary,
  ).toBe(binary);
  await expect(discover({ SD_CODEX_LOCAL: explicit, CODEX_VERSION: version })).rejects.toThrow(
    "CODEX_VERSION",
  );
  await expect(discover({ SD_CODEX_LOCAL: join(home, "missing") })).rejects.toThrow("No trusted");
  const old = await discover();
  await rename(explicit, binary);
  await expect(old.start(settings, () => true)).rejects.toThrow("Cannot trust");
  await copyFile(binary, join(workspace, "codex"));
  await symlink(join(workspace, "codex"), explicit);
  await expect(discover({ SD_CODEX_LOCAL: explicit })).rejects.toThrow("Cannot trust");
  await chmod(binary, 0o777);
  await expect(discover({ SD_CODEX_LOCAL: binary })).rejects.toThrow("Cannot trust");
  await chmod(binary, 0o755);
  await chmod(dirname(binary), 0o777);
  expect((await discover({ SD_CODEX_LOCAL: binary })).binary).toBe(binary);
  await copyFile(wrapper, join(home, "script"));
  await chmod(join(home, "script"), 0o755);
  await expect(discover({ SD_CODEX_LOCAL: join(home, "script") })).rejects.toThrow("native");
  await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
});

it("checks project account and initialize before catalog or chat and permits retry", async () => {
  for (const catalog of [true, false]) {
    const overrides: Record<string, unknown> = { "model/list": { data: [], nextCursor: null } };
    const peer = fixture(overrides);
    const context = peer.context;
    const run = async () => {
      const port = await openAgent(context);
      if (catalog) await readModelCatalog(port);
      else await (await verifyDiagnostic(port)).close();
    };
    overrides.initialize = {
      userAgent: "server_debugger/0.180.0 fixture",
      codexHome: "/fixture/profile",
      platformFamily: "unix",
      platformOs: "linux",
    };
    await expect(run()).rejects.toMatchObject({ code: "POLICY_UNVERIFIED" });
    expect(peer.calls).toEqual(["initialize"]);
    delete overrides.initialize;
    for (const account of [
      null,
      { type: "apiKey" },
      { ...signedIn.account, planType: "free", email: "secret" },
    ]) {
      overrides["account/read"] = { ...signedIn, account };
      await expect(run()).rejects.toMatchObject({
        code: "AUTH_REQUIRED",
        message: account
          ? "A supported ChatGPT subscription is required."
          : "Sign in to Codex with ChatGPT.",
      });
    }
    expect(peer.calls.filter((method) => /^(thread|turn|model)\//.test(method))).toEqual([]);
    overrides["account/read"] = {
      ...signedIn,
      account: { ...signedIn.account, planType: "prolite" },
    };
    if (catalog) {
      overrides["model/list"] = new Error("secret");
      await expect(run()).rejects.toMatchObject({
        code: "POLICY_UNVERIFIED",
        message: "Codex diagnostic policy could not be verified",
      });
      overrides["model/list"] = { data: [], nextCursor: null };
    }
    await run();
    expect(peer.calls.slice(-2)).toEqual(["account/read", catalog ? "model/list" : "thread/start"]);
    expect(peer.closed).toBe(peer.spawns);
  }
});
