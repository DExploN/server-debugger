import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, test as base, vi } from "vitest";
import catManifest from "../../src/main/stock-plugins/cat/plugin.json";
import dfManifest from "../../src/main/stock-plugins/df/plugin.json";
import dockerExecManifest from "../../src/main/stock-plugins/docker-exec/plugin.json";
import dockerInspectManifest from "../../src/main/stock-plugins/docker-inspect/plugin.json";
import dockerLogsManifest from "../../src/main/stock-plugins/docker-logs/plugin.json";
import dockerPsManifest from "../../src/main/stock-plugins/docker-ps/plugin.json";
import grepManifest from "../../src/main/stock-plugins/grep/plugin.json";
import hostnameManifest from "../../src/main/stock-plugins/hostname/plugin.json";
import headManifest from "../../src/main/stock-plugins/head/plugin.json";
import listManifest from "../../src/main/stock-plugins/ls/plugin.json";
import printenvManifest from "../../src/main/stock-plugins/printenv/plugin.json";
import psManifest from "../../src/main/stock-plugins/ps/plugin.json";
import { createDiagnosticCatalog } from "../../src/application/agent/diagnostic-catalog";
import { handleToolCall } from "../../src/application/agent/tools";
import { createApproval } from "../../src/application/approval";
import { createExecution } from "../../src/application/execute";
import type { Outcome } from "../../src/application/audit-types";
import type { PreparedCommand } from "../../src/application/ports";
import { planReadCommand } from "../../src/application/pipeline";
import { createCatalog } from "../../src/application/plugins/catalog";
import { createToolInvoker, createToolPreparation } from "../../src/application/plugins/invoke";
import { createSession, type Scope } from "../../src/application/session";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import { parseManifest } from "../../src/contracts/plugin";
import { commandMatches } from "../../src/domain/command-filter";
import { evaluate, type Facts } from "../../src/domain/policy";
import { readCommandRevision } from "../../src/domain/read-command";
import { attachDynamicTools, diagnosticTools } from "../../src/host/codex/dynamic";
import { systemPrompt } from "../../src/host/codex/system-prompt";
import { openAudit } from "../../src/host/audit/jsonl";
import { readPluginManifest } from "../../src/host/plugins/read";
import { checkedCommand } from "../../src/host/ssh/checked-command";
import { startReadCommand } from "../../src/host/ssh/command";
import { controlledExecutor } from "../fixtures/executor";
import { threadId, toolPeer, turnId } from "../fixtures/codex/tool-call";
import { settleIO } from "../fixtures/codex/peer";
import { prod, stage, targets } from "../fixtures/session";

const test = base.extend<{ profile: string }>({
  profile: async ({ task: _task }, run) => {
    const profile = await mkdtemp(join(tmpdir(), "server-debugger-catalog-"));
    try {
      await run(profile);
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  },
});

async function openCatalogFixture(
  profile: string,
  startChecked?: (
    command: PreparedCommand,
    session: ReturnType<typeof createSession>,
  ) => Promise<Outcome>,
) {
  const sessionId = "catalog";
  const session = createSession(targets, sessionId);
  const chatA = session.openChat("A");
  const chatB = session.openChat("B");
  session.setServers(chatA, [prod.id]);
  session.setServers(chatB, [stage.id]);
  const a = session.scope(chatA);
  const b = session.scope(chatB);
  const executor = controlledExecutor();
  executor.complete();
  const audit = await openAudit(profile, {
    sessionId,
    now: Date.now,
    maxValueBytes: 1024,
    maxJournalBytes: 100_000,
    describe: () => ({ chat: "A", target: prod.alias }),
  });
  const publish = vi.fn<(prompt: ApprovalPrompt) => void>();
  function facts(scope: Scope): Facts {
    const chat = session.snapshot().chats.find(({ id }) => id === scope.chatId);
    return {
      targetIds: new Set(targets.map(({ id }) => id)),
      grants: { serverIds: new Set(chat?.serverIds), containerDecisions: new Map() },
      resourceAccess: () => "deny",
      isTemplateAllowed: () => false,
    };
  }
  const approval = createApproval({
    current: (scope) => session.current(scope),
    binding: (plan) => ({
      documentId: plan.scope.chatId === chatA ? 1 : 2,
      routeRevision: plan.scope.generation,
    }),
    evaluate: (plan) => evaluate(plan, facts(plan.scope)),
    revise: () => undefined,
    publish,
    maxPending: 8,
    timeoutMs: 2000,
  });
  const catalog = createCatalog(parseManifest);
  const prepare = createToolPreparation(catalog, {
    resolveTarget: (alias: string) => targets.find((target) => target.alias === alias),
    facts,
  });
  const execute = vi.fn(
    createExecution({
      session,
      audit,
      executor,
      approval,
      maxPending: 8,
      authorizeReplay: (scope: Scope, key: { sessionId: string; chatId: string }) =>
        key.sessionId === scope.sessionId && key.chatId === scope.chatId,
      async prepareAction(scope, request, final) {
        const prepared = await prepare(scope, request, final);
        const command = request.preparedCommand;
        return prepared && !("status" in prepared) && final && startChecked && command
          ? {
              ...prepared,
              local: {
                start: () => startChecked(command, session),
                release: () => Promise.resolve(),
              },
            }
          : prepared;
      },
    }),
  );
  const invokeTool = createToolInvoker(catalog, execute, { session });
  return { a, b, session, executor, audit, approval, catalog, execute, invokeTool, publish };
}

function call(scope: Scope, toolId: string, revision: string, callId: string, args: unknown) {
  return {
    key: {
      profileId: "fixture-profile",
      sessionId: scope.sessionId,
      chatId: scope.chatId,
      dialogId: "diagnostics",
      turnId: "turn-1",
      callId,
    },
    toolId,
    revision,
    args,
  };
}

async function pluginManifest(id: string): Promise<unknown> {
  return JSON.parse(
    await readFile(
      new URL(`../../src/main/stock-plugins/${id}/plugin.json`, import.meta.url),
      "utf8",
    ),
  ) as unknown;
}

test("printenv reads one value without confirmation or archiving it", async ({ profile }) => {
  const { a, b, audit, catalog, execute, executor, publish, session } =
    await openCatalogFixture(profile);
  const tool = catalog.registerStock(printenvManifest, "fixture");
  const invoke = createToolInvoker(catalog, execute, { session });
  const args = { target: prod.alias, args: ["APP_MODE"] };
  executor.complete({ status: "ok", stdout: { value: "fixture-value\n", sources: ["private"] } });
  expect(
    await invoke(a, call(a, tool.id, tool.revision, "read-env", args), { diagnostic: true }),
  ).toMatchObject({ status: "ok", output: { stdout: { value: "fixture-value\n" } } });
  const entries = await audit.entries({});
  expect(entries).toHaveLength(1);
  expect(JSON.stringify(entries)).not.toContain("fixture-value");
  expect(
    await invoke(b, call(b, tool.id, tool.revision, "read-unselected-env", args), {
      diagnostic: true,
    }),
  ).toMatchObject({ status: "denied" });
  expect(executor.starts).toHaveLength(1);
  expect(publish).not.toHaveBeenCalled();
});

test("plugin reader is confined to regular manifests within plugins", async ({ profile }) => {
  const plugins = join(profile, "plugins");
  const outside = join(profile, "plugins-other", "fixture");
  const bundle = join(plugins, "fixture");
  const raw = { id: "fixture", description: "Fixture manifest" };
  await mkdir(bundle, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(bundle, "plugin.json"), JSON.stringify(raw));
  const outsideManifest = join(outside, "plugin.json");
  await writeFile(outsideManifest, JSON.stringify(raw));

  await expect(readPluginManifest(profile, "fixture")).resolves.toEqual(raw);
  await expect(readPluginManifest(profile, "../plugins-other/fixture")).rejects.toThrow(
    "Invalid plugin bundle name",
  );
  await expect(readPluginManifest(profile, outside)).rejects.toThrow("Invalid plugin bundle name");

  await symlink(outside, join(plugins, "linked-bundle"), "dir");
  const linkedFile = join(plugins, "linked-file");
  await mkdir(linkedFile);
  await symlink(outsideManifest, join(linkedFile, "plugin.json"));
  const hardLinkedFile = join(plugins, "hard-linked-file");
  await mkdir(hardLinkedFile);
  await link(outsideManifest, join(hardLinkedFile, "plugin.json"));

  const linkedRoot = join(profile, "linked-root");
  await mkdir(linkedRoot);
  await symlink(join(profile, "plugins-other"), join(linkedRoot, "plugins"), "dir");
  await expect(readPluginManifest(linkedRoot, "fixture")).rejects.toThrow();
  await expect(readPluginManifest(profile, "linked-bundle")).rejects.toThrow();
  await expect(readPluginManifest(profile, "linked-file")).rejects.toThrow();
  await expect(readPluginManifest(profile, "hard-linked-file")).rejects.toThrow(
    "Invalid plugin manifest file",
  );
});

test("catalog is not authority", async ({ profile }) => {
  const { a, b, session, executor, audit, approval, catalog, execute, invokeTool, publish } =
    await openCatalogFixture(profile);
  const raw = hostnameManifest;
  const { allowedArgs: _allowedArgs, ...manifest } = parseManifest(raw);
  const validArgs = { target: prod.alias, args: [] };
  try {
    expect(catalog.register(raw)).toMatchObject({ code: "OK" });
    const tool = catalog.describe(a, "hostname");
    expect(tool).toBeDefined();
    if (!tool) throw new Error("Hostname was not published");
    expect(catalog.search(a, "hostname")).toEqual([
      expect.objectContaining({ id: "hostname", revision: tool.revision }),
    ]);
    expect(catalog.register(raw)).toMatchObject({ code: "CONFLICT" });
    expect(
      catalog.register({ ...manifest, id: "hostname.incompatible", sdkVersion: "999.0.0" }),
    ).toMatchObject({ code: "UNSUPPORTED" });
    expect(catalog.register({ ...manifest, id: "hostname.invalid", input: null })).toMatchObject({
      code: "INVALID",
    });
    const executableBundle = join(profile, "plugins", "hostname.ts");
    await mkdir(executableBundle, { recursive: true });
    await writeFile(
      join(executableBundle, "plugin.json"),
      JSON.stringify({ ...manifest, id: "hostname.ts", entry: "entry.ts" }),
    );
    await writeFile(join(executableBundle, "entry.ts"), "export {};\n");
    expect(catalog.register(await readPluginManifest(profile, "hostname.ts"))).toMatchObject({
      code: "UNSUPPORTED",
      message: "TypeScript plugins are unavailable",
    });
    expect(catalog.search(a, "hostname")).toEqual([
      expect.objectContaining({ id: "hostname", revision: tool.revision }),
    ]);
    expect(
      await invokeTool(a, call(a, "hostname.invalid", tool.revision, "bad-schema", validArgs)),
    ).toMatchObject({ code: "UNAVAILABLE" });
    expect(
      await invokeTool(a, call(a, "hostname.ts", tool.revision, "typescript", validArgs)),
    ).toMatchObject({ code: "UNAVAILABLE" });
    expect(
      await invokeTool(a, call(a, tool.id, tool.revision, "extra", { ...validArgs, extra: true })),
    ).toMatchObject({ code: "INVALID" });
    expect(
      await invokeTool(a, call(a, tool.id, tool.revision, "wrong-type", { target: 7 })),
    ).toMatchObject({ code: "INVALID" });
    expect(
      await invokeTool(a, call(a, tool.id, "stale-revision", "stale", validArgs)),
    ).toMatchObject({ code: "STALE" });
    expect(
      await invokeTool(
        a,
        call(a, tool.id, tool.revision, "outside-target", { target: stage.alias }),
      ),
    ).toMatchObject({ status: "denied" });
    expect(
      await invokeTool(b, call(b, tool.id, tool.revision, "outside-chat", validArgs)),
    ).toMatchObject({ status: "denied" });
    expect(publish).not.toHaveBeenCalled();
    expect(executor.starts).toHaveLength(0);
    expect(await audit.entries({})).toEqual([]);

    const approvedCall = call(a, tool.id, tool.revision, "allowed", validArgs);
    expect(await invokeTool(a, approvedCall)).toMatchObject({ status: "ok" });
    expect(publish).not.toHaveBeenCalled();
    expect(executor.starts.map(({ action }) => action)).toEqual([
      expect.objectContaining({
        kind: "ssh",
        targetIds: [prod.id],
        command: {
          kind: "checked",
          toolId: "hostname",
          identity: JSON.stringify([
            { kind: "utility", toolId: "hostname", revision: tool.revision, args: [] },
            [JSON.stringify([readCommandRevision, "hostname", "hostname", ["-I", "-f", "-s"]])],
            "[]",
          ]),
        },
      }),
    ]);
    expect(await audit.entries({})).toHaveLength(1);

    catalog.register({ ...manifest, id: "hostname.new" });
    const replacement = catalog.describe(a, "hostname.new");
    if (!replacement) throw new Error("New hostname template was not published");
    publish.mockImplementation(({ id }) => approval.decide(id, { kind: "allow" }));
    const repeated = await invokeTool(a, {
      ...approvedCall,
      toolId: replacement.id,
      revision: replacement.revision,
      args: { target: prod.alias },
    });
    expect({ reply: repeated, starts: executor.starts.length }).toMatchObject({
      reply: { status: "denied", code: "ID_REUSED" },
      starts: 1,
    });
    expect(publish).not.toHaveBeenCalled();
    const forwarded = execute.mock.calls
      .map(([, request]) => request)
      .filter(({ key }) => key.callId === approvedCall.key.callId);
    const [first, second] = forwarded;
    expect(forwarded).toHaveLength(2);
    if (!first || !second) throw new Error("Expected both calls to reach execution");
    expect(first.key).toEqual(second.key);
    expect(first.input).toMatchObject({
      command: { toolId: tool.id, revision: tool.revision, args: [] },
      targetId: prod.id,
      target: prod.alias,
    });
    expect(second.input).toMatchObject({
      toolId: replacement.id,
      revision: replacement.revision,
      args: { target: prod.alias },
    });
    expect(
      await execute(a, {
        key: { ...first.key, callId: "mismatched-tool-revision" },
        utilityVersion: first.utilityVersion,
        input: { toolId: replacement.id, revision: tool.revision, args: validArgs },
      }),
    ).toMatchObject({ status: "denied", code: "PREPARE_FAILED" });
    expect(executor.starts).toHaveLength(1);

    const nextConsent = Promise.withResolvers<ApprovalPrompt>();
    publish.mockImplementation(nextConsent.resolve);
    const revoked = invokeTool(
      a,
      call(a, replacement.id, replacement.revision, "revoked", { target: prod.alias }),
    );
    const nextShown = await Promise.race([nextConsent.promise, revoked.then(() => undefined)]);
    if (!nextShown) throw new Error("The new template completed without asking for consent");
    expect(nextShown.action).toMatchObject({
      command: { kind: "template", template: { utilityId: replacement.id } },
    });
    expect(executor.starts).toHaveLength(1);
    approval.decide(nextShown.id, { kind: "allow" });
    session.setServers(a.chatId, [stage.id]);
    expect(await revoked).toMatchObject({ status: "denied" });
    expect(executor.starts).toHaveLength(1);
    expect(await audit.entries({})).toHaveLength(1);
  } finally {
    await session.close();
  }
});

test("SSH matches literal substrings across the final command in list order", () => {
  expect(commandMatches("exec cat -- '/var/www/dev/app.log' 2>/dev/null")).toEqual([]);
  const text = "printf '%s' \"$(printf '.PeM')\"\n  printf '.SSH' > 'demo.pem'";
  expect(commandMatches(text)).toEqual([".ssh", ".pem"]);
});

test("ssh-exec validates input and warns before running approved text", async ({ profile }) => {
  const { a, session, executor, audit, approval, catalog, invokeTool, publish } =
    await openCatalogFixture(profile);
  try {
    const raw = await pluginManifest("ssh-exec");
    expect(catalog.register(raw)).toMatchObject({ code: "OK" });
    expect(catalog.register({ ...hostnameManifest, id: "ssh-command" })).toMatchObject({
      code: "INVALID",
    });
    const diagnostic = createDiagnosticCatalog({ session, catalog, invokeTool });
    expect(diagnostic.search(a, "ssh-exec")).toEqual([expect.objectContaining({ id: "ssh-exec" })]);
    expect(diagnostic.describe(a, "ssh-command")).toBeUndefined();
    const tool = catalog.describe(a, "ssh-exec");
    if (!tool) throw new Error("SSH Exec was not published");
    expect(tool).toMatchObject({
      capabilities: ["ssh"],
      templates: [],
      streams: ["stdout", "stderr"],
      result: { type: "text", maxBytes: 131072 },
    });
    expect(tool.input).toEqual({
      target: { type: "string", required: true, minLength: 1, maxLength: 128 },
      command: { type: "string", required: true, minLength: 1, maxLength: 65536 },
      purpose: { type: "string", required: true, minLength: 1, maxLength: 2048 },
      details: { type: "string", required: true, minLength: 1, maxLength: 8192 },
      stdin: { type: "string", required: false, minLength: 0, maxLength: 65536 },
    });

    const args = {
      target: prod.alias,
      command: "  /usr/bin/hostname; /usr/bin/printf '%s\\n' fixture  ",
      purpose: "Print the hostname and a test marker",
      details: "hostname prints the server name. printf writes the marker with a trailing newline.",
      stdin: "approved input\n",
    };
    for (const [name, invalid] of Object.entries({
      "target-id": { targetId: prod.id, command: args.command },
      text: { target: prod.alias, text: args.command },
      "command-type": { ...args, command: [args.command] },
      "command-encoding": { ...args, command: "\uD800" },
      "missing-purpose": { target: args.target, command: args.command, details: args.details },
      "missing-details": { target: args.target, command: args.command, purpose: args.purpose },
      "blank-details": { ...args, details: " \n " },
      effect: { ...args, effect: "read" },
      delivery: { ...args, delivery: "private" },
      "stdin-type": { ...args, stdin: 7 },
      "stdin-nul": { ...args, stdin: "\0" },
      "stdin-encoding": { ...args, stdin: "\uD800" },
      "stdin-byte-limit": { ...args, stdin: "😀".repeat(16_385) },
    })) {
      expect(await invokeTool(a, call(a, tool.id, tool.revision, name, invalid))).toEqual({
        status: "denied",
        code: "INVALID",
      });
    }
    expect(publish).not.toHaveBeenCalled();
    expect(executor.starts).toHaveLength(0);
    expect(await audit.entries({})).toEqual([]);

    const consent = Promise.withResolvers<ApprovalPrompt>();
    publish.mockImplementationOnce(consent.resolve);
    const result = invokeTool(a, call(a, tool.id, tool.revision, "approved-text", args));
    const prompt = await Promise.race([consent.promise, result.then(() => undefined)]);
    if (!prompt) throw new Error("SSH Exec completed without asking for consent");
    const action = {
      kind: "ssh",
      targetIds: [prod.id],
      resources: [],
      command: {
        kind: "text",
        text: args.command,
        stdin: args.stdin,
        proposal: { target: args.target, purpose: args.purpose, details: args.details },
      },
    };
    expect(prompt).toMatchObject({
      action,
      text: args.command,
      effect: "unknown",
      delivery: "private",
      warning: expect.stringMatching(/\S/),
    });
    expect(executor.starts).toHaveLength(0);
    approval.decide(prompt.id, { kind: "allow" });
    expect(await result).toMatchObject({ status: "ok" });
    expect(executor.starts).toEqual([
      expect.objectContaining({
        action,
        effect: "unknown",
        delivery: "private",
      }),
    ]);
    expect(await invokeTool(a, call(a, tool.id, tool.revision, "approved-text", args))).toEqual({
      status: "ok",
    });
    expect(executor.starts).toHaveLength(1);
    expect(publish).toHaveBeenCalledTimes(1);
  } finally {
    await session.close();
  }
});

for (const { streams, output } of [
  { streams: ["stdout"], output: { stdout: { value: "é", sources: ["public"] }, truncated: true } },
  { streams: ["stderr"], output: { stderr: { value: "é界", sources: ["public"] } } },
  {
    streams: ["stdout", "stderr"],
    output: {
      stdout: { value: "é", sources: ["public"] },
      stderr: { value: "é", sources: ["public"] },
      truncated: true,
    },
  },
] as const) {
  test(`hostname enforces the UTF-8 output budget for ${streams.join(" and ")}`, async ({
    profile,
  }) => {
    const { a, session, executor, approval, catalog, invokeTool, publish } =
      await openCatalogFixture(profile);
    try {
      const manifest = parseManifest(hostnameManifest);
      expect(
        catalog.register({ ...manifest, result: { ...manifest.result, maxBytes: 5 }, streams }),
      ).toMatchObject({ code: "OK" });
      const tool = catalog.describe(a, manifest.id);
      if (!tool) throw new Error("Hostname was not published");
      executor.complete({
        status: "ok",
        stdout: { value: "é😀Z", sources: ["public"] },
        stderr: { value: "é界", sources: ["public"] },
      });
      publish.mockImplementationOnce(({ id }) => approval.decide(id, { kind: "allow" }));
      expect(
        await invokeTool(
          a,
          call(a, tool.id, tool.revision, "output", { target: prod.alias, args: [] }),
        ),
      ).toEqual({ status: "ok", output: { status: "ok", ...output } });
      expect(executor.starts).toHaveLength(1);
    } finally {
      await session.close();
    }
  });
}

test("legacy SQL manifests and agent calls cannot enter the execution catalog", async () => {
  const catalog = createCatalog(parseManifest);
  const legacySql = {
    ...hostnameManifest,
    id: "sql-exec",
    capabilities: ["sql"],
    templates: [],
  };
  const legacyLocks = {
    ...legacySql,
    id: "postgres-locks",
    proposalSql: "SELECT 42",
  };
  for (const manifest of [
    legacySql,
    legacyLocks,
    { ...hostnameManifest, id: legacySql.id },
    { ...hostnameManifest, id: legacyLocks.id },
    { ...hostnameManifest, capabilities: ["sql"], entry: "index.ts", files: {} },
  ]) {
    expect(catalog.register(manifest)).toMatchObject({ code: "INVALID" });
  }
  const session = createSession(targets);
  const scope = session.scope(session.openChat("Legacy operation"));
  const invokeTool = vi.fn();
  const binding = { profileId: "fixture", scope, threadId: "thread", turnId: "turn" };
  for (const toolId of [legacySql.id, legacyLocks.id]) {
    expect(catalog.search(scope, toolId)).toEqual([]);
    const reply = await handleToolCall(
      { ...catalog, invokeTool },
      binding,
      toolId,
      {
        tool: "execute_tool",
        toolId,
        revision: "1",
        args: { connectionId: "db:1", sql: "SELECT 42" },
      },
      { current: () => true, subscribe: () => () => {} },
    );
    expect(reply).toMatchObject({
      success: false,
      contentItems: [{ text: JSON.stringify({ code: "UNAVAILABLE" }) }],
    });
  }
  expect(invokeTool).not.toHaveBeenCalled();
});

test("cat maps model input to a pinned SSH read", async ({ profile }) => {
  await checkFilePlan(profile, catManifest);
});

test("ls maps model input to a pinned SSH read", async ({ profile }) => {
  await checkFilePlan(profile, listManifest);
});

async function checkFilePlan(profile: string, manifest: typeof catManifest | typeof listManifest) {
  const { a, session, catalog } = await openCatalogFixture(profile);
  try {
    expect(catalog.register(manifest)).toMatchObject({ code: "OK" });
    const tool = catalog.describe(a, manifest.id);
    if (!tool) throw new Error("Missing file tool");
    const prepare = createToolPreparation(catalog, {
      resolveTarget: (alias) => (alias === prod.alias ? prod : undefined),
      facts: () => ({
        targetIds: new Set([prod.id]),
        grants: { serverIds: new Set([prod.id]), containerDecisions: new Map() },
        resourceAccess: () => "allow",
        isTemplateAllowed: () => true,
      }),
    });
    const execute = createToolInvoker(
      catalog,
      async (scope, request) => {
        const action = await prepare(scope, request, false);
        expect(action?.plan.action).toMatchObject({
          kind: "ssh",
          targetIds: [prod.id],
          resources: [],
          command: {
            kind: "checked",
            toolId: manifest.id,
            identity: JSON.stringify([
              { kind: "utility", toolId: manifest.id, revision: tool.revision, args: [path] },
              [
                JSON.stringify([
                  readCommandRevision,
                  manifest.id,
                  manifest.id,
                  manifest.allowedArgs.toSorted(),
                ]),
              ],
              JSON.stringify([["system", false, false, 0]]),
            ]),
          },
        });
        return { status: "ok" };
      },
      { session },
    );
    const path = "/var/log/nginx/log 'test'.txt";
    expect(
      await execute(
        a,
        call(a, manifest.id, tool.revision, "read", { target: prod.alias, args: [path] }),
      ),
    ).toEqual({ status: "ok" });
  } finally {
    await session.close();
  }
}

test("internal command preparation binds target, revisions and the host repeat key", async ({
  onTestFinished,
}) => {
  const session = createSession(targets, "command-fixture");
  onTestFinished(() => session.close());
  const chatId = session.openChat("Commands");
  session.setServers(chatId, [prod.id]);
  const scope = session.contextScope(chatId);
  const catalog = createCatalog(parseManifest);
  catalog.register(listManifest);
  catalog.register(headManifest);
  const invokeTool = vi.fn();
  const diagnostic = createDiagnosticCatalog({ session, catalog, invokeTool });
  const prepare = diagnostic.prepareCommandTurn({
    profileId: "profile",
    scope,
    threadId: "thread",
    turnId: "turn",
  });
  const guard = { current: () => true, subscribe: () => () => {} };
  const lsRevision = catalog.describe(scope, "ls")!.revision;
  const headRevision = catalog.describe(scope, "head")!.revision;
  const request = {
    toolId: "_pipeline",
    revision: "5",
    args: {
      target: prod.alias,
      args: [
        { toolId: "ls", revision: lsRevision, args: ["-lat", "/var/log"] },
        { toolId: "head", revision: headRevision, args: ["-n", "20"] },
      ],
    },
  };
  const prepared = prepare("call", request, guard);
  expect(prepared).toMatchObject({
    status: "prepared",
    key: {
      profileId: "profile",
      sessionId: "command-fixture",
      chatId,
      dialogId: "thread",
      turnId: "turn",
      callId: "call",
      actionId: "command",
    },
    input: {
      targetId: prod.id,
      target: prod.alias,
      command: { kind: "pipeline", toolId: "_pipeline", revision: "5", args: request.args.args },
    },
  });
  if (prepared.status !== "prepared") throw new Error("Expected prepared command");
  expect(session.authorizedTargets(prepared.scope)).toEqual(new Set([prod.id]));
  expect(prepared.composition.ruleKeys.map((key) => (JSON.parse(key) as string[])[1])).toEqual([
    "ls",
    "head",
  ]);
  expect(prepare("call", structuredClone(request), guard)).toMatchObject({ status: "prepared" });
  expect(prepare("new", { ...request, key: "model-key" }, guard)).toMatchObject({
    status: "denied",
    code: "INVALID",
  });
  expect(
    prepare("new", { ...request, args: { ...request.args, target: stage.alias } }, guard),
  ).toEqual({ status: "denied", code: "DENIED" });
  expect(
    prepare(
      "call",
      { ...request, args: { ...request.args, args: request.args.args.toReversed() } },
      guard,
    ),
  ).toEqual({ status: "denied", code: "ID_REUSED" });
  const replacementTarget = { ...request, args: { ...request.args, target: stage.alias } };
  expect(prepare("call", replacementTarget, guard)).toEqual({
    status: "denied",
    code: "ID_REUSED",
  });
  const changed = vi.fn();
  onTestFinished(prepared.guard.subscribe(changed));
  expect(prepared.guard.current()).toBe(true);
  expect(changed).not.toHaveBeenCalled();
  expect(
    await catalog.refresh(
      "head",
      async () => ({ raw: { ...headManifest, description: "Updated head fixture" } }),
      async () => true,
    ),
  ).toBe("published");
  expect(changed).toHaveBeenCalled();
  expect(prepared.guard.current()).toBe(false);
  expect(prepare("call", request, guard)).toEqual({ status: "denied", code: "STALE" });
  expect(diagnostic.describe(scope, "pipeline")).toBeUndefined();
  expect(diagnostic.describe(scope, "_pipeline")).toMatchObject({
    revision: "5",
    input: { required: ["target", "args"], additionalProperties: false },
  });
  const head = diagnostic.describe(scope, "head")!;
  expect(head.description).not.toContain("Updated head fixture");
  expect(diagnostic.commandInstructions?.(scope)).toContain(head.description);
  expect(invokeTool).not.toHaveBeenCalled();
});

test("Codex checks repeats and preserves an in-flight command across unrelated target changes", async ({
  profile,
  onTestFinished,
}) => {
  const { a, session, executor, catalog, invokeTool } = await openCatalogFixture(profile);
  session.setServers(a.chatId, [prod.id, stage.id]);
  onTestFinished(() => session.close());
  const listing = catalog.register(listManifest);
  const head = catalog.register(headManifest);
  if (listing.code !== "OK" || head.code !== "OK") throw new Error("Missing pipeline tools");
  const context = session.contextScope(a.chatId);
  const tools = createDiagnosticCatalog({ session, catalog, invokeTool });
  const peer = await toolPeer();
  const router = attachDynamicTools(peer.transport, {
    profileId: "fixture",
    scope: context,
    threadId,
    tools,
  });
  onTestFinished(() => {
    router.close();
    peer.close();
  });
  const command = {
    toolId: "_pipeline",
    revision: "5",
    args: {
      target: prod.alias,
      args: [
        { toolId: "ls", revision: listing.tool.revision, args: ["/var/log"] },
        { toolId: "head", revision: head.tool.revision, args: ["-n", "10"] },
      ],
    },
  };
  const changed = {
    ...command,
    args: {
      target: prod.alias,
      args: [command.args.args[0], { ...command.args.args[1], args: ["-n", "20"] }],
    },
  };
  const confirmed = Promise.withResolvers<boolean>();
  router.start(turnId, confirmed.promise);
  peer.item("execute_tool", command);
  peer.call(1, "execute_tool", command);
  await settleIO();
  session.setServers(a.chatId, [prod.id]);
  peer.call(2, "execute_tool", changed);
  await vi.waitFor(() => expect(peer.replies()).toHaveLength(1));
  expect(peer.replies()[0]).toMatchObject({
    id: 2,
    result: { success: false, contentItems: [{ text: expect.stringContaining("ID_REUSED") }] },
  });
  confirmed.resolve(true);
  await vi.waitFor(() => expect(peer.replies()).toHaveLength(2));
  expect(peer.replies()[1]).toMatchObject({ id: 1, result: { success: true } });
  expect(executor.starts).toHaveLength(1);

  const revoked = Promise.withResolvers<boolean>();
  router.start(turnId, revoked.promise);
  peer.item("execute_tool", command);
  peer.call(3, "execute_tool", command);
  await settleIO();
  session.setServers(a.chatId, [stage.id]);
  session.setServers(a.chatId, [prod.id, stage.id]);
  revoked.resolve(true);
  await vi.waitFor(() => expect(peer.replies()).toHaveLength(3));
  expect(peer.replies()[2]).toMatchObject({
    id: 3,
    result: { success: false, contentItems: [{ text: expect.stringContaining("DENIED") }] },
  });
  peer.call(4, "execute_tool", changed);
  await vi.waitFor(() => expect(peer.replies()).toHaveLength(4));
  expect(peer.replies()[3]).toMatchObject({
    id: 4,
    result: { success: false, contentItems: [{ text: expect.stringContaining("DENIED") }] },
  });
  expect(executor.starts).toHaveLength(1);
});

test("checked diagnostic output stays valid JSON at the transport boundary", async ({
  profile,
}) => {
  const { a, b, catalog, executor, session, invokeTool } = await openCatalogFixture(profile);
  try {
    const head = catalog.registerStock(headManifest, "fixture");
    const tools = createDiagnosticCatalog({ session, catalog, invokeTool });
    const binding = { profileId: "fixture", scope: a, threadId: "thread", turnId: "turn" };
    const args = { target: prod.alias, args: ["-c", "65536", "/fixture/log"] };
    const stdout = "\u0001".repeat(8000);
    executor.complete({ status: "ok", stdout: { value: stdout, sources: ["private"] } });
    expect(await invokeTool(a, call(b, head.id, head.revision, "foreign", args))).toEqual({
      status: "denied",
      code: "DENIED",
    });
    expect(executor.starts).toHaveLength(0);
    const result = await handleToolCall(
      tools,
      binding,
      "large",
      { tool: "execute_tool", toolId: head.id, revision: head.revision, args },
      { current: () => true, subscribe: () => () => {} },
    );
    expect("response" in result && JSON.parse(result.response.contentItems[0]!.text)).toMatchObject(
      {
        status: "ok",
        output: { stdout: { value: stdout } },
      },
    );
  } finally {
    await session.close();
  }
});

test("Codex describes checked arguments from the same option lists as execution", async ({
  onTestFinished,
}) => {
  const session = createSession(targets);
  onTestFinished(() => session.close());
  const scope = session.scope(session.openChat("Schemas"));
  const catalog = createCatalog(parseManifest);
  const ids = [
    "cat",
    "df",
    "docker-exec",
    "docker-inspect",
    "docker-logs",
    "docker-ps",
    "du",
    "grep",
    "head",
    "hostname",
    "ls",
    "printenv",
    "ps",
    "sort",
    "tail",
    ...snapshotSamples.map(({ id }) => id),
  ];
  const diagnostic = createDiagnosticCatalog({ session, catalog, invokeTool: vi.fn() });
  for (const id of ids) {
    const manifest = parseManifest(await pluginManifest(id));
    const tool = catalog.registerStock(
      { ...manifest, description: "Untrusted description" },
      "fixture",
    );
    const description = diagnostic.describe(scope, id)!;
    expect(description).toMatchObject({
      revision: tool.revision,
      input: {
        required: ["target", "args"],
        additionalProperties: false,
        properties: { args: { type: "array" } },
      },
    });
    const options = description.description.match(/Options: (.+)\.$/)?.[1]?.split(" ") ?? [];
    expect(options.sort()).toEqual([...(manifest.allowedArgs ?? [])].sort());
    const instructions = systemPrompt(diagnostic.commandInstructions!(scope));
    expect(instructions).toContain(description.description);
    expect(instructions).not.toContain("Untrusted description");
  }
  expect(diagnosticTools().find(({ name }) => name === "execute_tool")?.inputSchema).toMatchObject({
    required: ["toolId", "revision", "args"],
    additionalProperties: false,
  });
  const instructions = systemPrompt(diagnostic.commandInstructions!(scope));
  for (const text of [
    "1024 UTF-8 bytes",
    "-m: 1–1000",
    "-A, -B, -C: 0–100",
    "-d (0–5)",
    "--sort with these fields: pid, ppid",
    "--output columns: source, fstype",
  ])
    expect(instructions).toContain(text);
});

test("the manifest leaves the underscore namespace to the command core", () => {
  const catalog = createCatalog(parseManifest);
  expect(catalog.register({ ...listManifest, id: "_pipeline" })).toMatchObject({ code: "INVALID" });
});

const snapshotSamples = [
  {
    id: "journalctl",
    calls: [
      [["1"], "journalctl --no-pager -n '1'"],
      [
        ["1000", "-u", "worker@main.service"],
        "journalctl --no-pager -n '1000' '-u' 'worker@main.service'",
      ],
    ],
    invalid: [
      [],
      ["0"],
      ["1001"],
      ["1.5"],
      ["1", "-f"],
      ["1", "--vacuum-time=1s"],
      ["1", "-u", "*.service"],
    ],
  },
  {
    id: "dmesg",
    calls: [[[], "dmesg --color=never"]],
    invalid: [["-C"], ["-c"], ["-w"]],
  },
  {
    id: "systemctl-status",
    calls: [[["worker.service"], "systemctl --no-pager status 'worker.service'"]],
    invalid: [
      [],
      ["worker"],
      ["worker.service", "other.service"],
      ["-worker.service"],
      ["/etc/worker.service"],
      ["worker[0].service"],
    ],
  },
  {
    id: "systemctl-show",
    calls: [[["worker@main.service"], "systemctl --no-pager show 'worker@main.service'"]],
    invalid: [[], ["start", "worker.service"], ["worker.socket"], ["worker?.service"]],
  },
  {
    id: "ss",
    calls: [
      [["-lntup"], "ss '-lntup'"],
      [["-antup"], "ss '-antup'"],
    ],
    invalid: [[], ["-K"], ["-lntup", "-K"], ["-lntup", "sport", "80"], ["-lntup", "-a"]],
  },
  {
    id: "lsof",
    calls: [
      [["-p", "123"], "lsof -nP '-p' '123'"],
      [["+L1"], "lsof -nP '+L1'"],
    ],
    invalid: [["-p", "0"], ["-p", "+1"], ["-p", "12,13"], ["-p", "1", "+L1"], ["+r"], ["+D", "/"]],
  },
  {
    id: "lsblk",
    calls: [
      [[], "lsblk"],
      [["-f"], "lsblk '-f'"],
    ],
    invalid: [["-f", "/dev/sda"], ["-O"], ["-ff"]],
  },
  {
    id: "findmnt",
    calls: [[[], "findmnt"]],
    invalid: [["--poll"], ["/"]],
  },
  {
    id: "stat",
    calls: [[["/fixture/it's a link"], "stat -- '/fixture/it'\\''s a link'"]],
    invalid: [["relative"], ["/link/"], ["/a", "/b"], ["-L", "/a"], [{ _raw: "/a" }]],
  },
  {
    id: "getfacl",
    calls: [[["/fixture/a b"], "getfacl -- '/fixture/a b'"]],
    invalid: [
      ["relative"],
      ["/a", "/b"],
      ["-R", "/a"],
      ["--restore=/a"],
      [{ _concat: ["/", "a"] }],
    ],
  },
  {
    id: "docker-stats",
    calls: [
      [[], "docker stats --no-stream"],
      [["worker_1"], "docker stats --no-stream -- 'worker_1'"],
      [["--", "deadbeef"], "docker stats --no-stream -- 'deadbeef'"],
    ],
    invalid: [
      ["--"],
      ["--no-stream=false"],
      ["--no-stream"],
      ["--all"],
      ["--format=json"],
      ["worker_1", "worker_2"],
      ["--", "-worker"],
      [{ _concat: ["work", "er"] }],
    ],
  },
  {
    id: "docker-network-inspect",
    calls: [
      [["project_default"], "docker network inspect -- 'project_default'"],
      [["_backend"], "docker network inspect -- '_backend'"],
      [["--", "cafebabe"], "docker network inspect -- 'cafebabe'"],
    ],
    invalid: [
      [],
      ["--"],
      ["-bridge"],
      ["--", "-bridge"],
      ["a b"],
      ["bridge\n"],
      ["bridge*"],
      ["bridge?"],
      ["bridge[12]"],
      ["group/bridge"],
      ["bridge", "overlay"],
      ["--context=other", "bridge"],
      ["--host=unix:///tmp/other.sock", "bridge"],
      ["--verbose", "bridge"],
      ["ls", "bridge"],
      [{ _raw: "bridge" }],
    ],
  },
] as const;

const readSamples = [
  ...snapshotSamples,
  { id: "cat", calls: [[["/fixture"], "cat -- '/fixture'"]] },
  { id: "head", calls: [[["-n", "20", "/fixture"], "head '-n' '20' -- '/fixture'"]] },
  { id: "tail", calls: [[["-c", "12", "/fixture"], "tail '-c' '12' -- '/fixture'"]] },
  { id: "grep", calls: [[["-F", "a b", "/fixture"], "grep '-F' -- 'a b' '/fixture'"]] },
] as const;

test.each(readSamples)("checks exact $id arguments and authority", async (sample) => {
  const endpoint = { hostname: "fixture.invalid", port: 22, user: "tester" };
  const session = createSession({ status: "ready", revision: 1, targets }, undefined, undefined, {
    grants: [],
    save: () => {},
    resolve: async () => endpoint,
    report: () => {},
  });
  const chatId = session.openChat("Snapshots");
  session.setServers(chatId, [prod.id], session.snapshot().revision);
  const scope = session.contextScope(chatId);
  const catalog = createCatalog(parseManifest);
  const manifest = parseManifest(await pluginManifest(sample.id));
  const tool = catalog.registerStock(manifest, "fixture");
  const head = sample.id === "head" ? tool : catalog.registerStock(headManifest, "fixture");
  const df = catalog.registerStock(dfManifest, "fixture");
  const docker = catalog.registerStock(dockerExecManifest, "fixture");
  const diagnostic = createDiagnosticCatalog({ session, catalog, invokeTool: vi.fn() });
  const prepare = diagnostic.prepareCommandTurn({
    profileId: "profile",
    scope,
    threadId: "thread",
    turnId: "turn",
  });
  const guard = { current: () => true, subscribe: () => () => {} };
  const nested = (tool: Pick<typeof head, "id" | "revision">, args: readonly unknown[]) => ({
    toolId: tool.id,
    revision: tool.revision,
    args,
  });
  const request = (
    callId: string,
    { toolId, revision, args }: ReturnType<typeof nested>,
    elevate = false,
  ) =>
    prepare(
      callId,
      { toolId, revision, args: { target: prod.alias, args, ...(elevate && { sudo: true }) } },
      guard,
    );
  try {
    const dockerSnapshot = sample.id.startsWith("docker-");
    for (const [system, docker] of [
      [false, false],
      [dockerSnapshot, !dockerSnapshot],
      [!dockerSnapshot, dockerSnapshot],
    ] as const) {
      await session.applyServers(
        {
          chatId,
          serverIds: [prod.id],
          revision: session.snapshot().revision,
          importRevision: 1,
          sudo: [{ id: prod.id, system, docker }],
        },
        () => true,
      );
      const elevated = dockerSnapshot ? docker : system;
      for (const [index, [args, command]] of sample.calls.entries()) {
        const id = `${system}-${docker}-${index}`;
        const plain = request(id, nested(tool, args));
        if (plain.status !== "prepared") throw new Error(JSON.stringify(plain));
        expect(checkedCommand(plain)).toBe(`exec ${command}`);
        expect(request(id, nested(tool, args), true)).toMatchObject({ code: "ID_REUSED" });
        const checked = request(id + "-sudo", nested(tool, args), true);
        if (!elevated) {
          expect(checked).toMatchObject({
            code: "DENIED",
            reason: expect.stringContaining("sudo is disabled"),
          });
          continue;
        }
        if (checked.status !== "prepared") throw new Error(JSON.stringify(checked));
        expect(checkedCommand(checked)).toBe(`exec sudo -n -k -- ${command}`);
        expect(checked.composition.limits(checked.input.command)).toEqual({
          maxBytes: ["head", "tail", "grep"].includes(sample.id) ? 65536 : 131072,
          streams: ["stdout", "stderr"],
        });
      }
    }
    if (!("invalid" in sample)) return;
    const [template] = manifest.templates;
    if (!template) throw new Error("Missing fixed template");
    for (const replacement of [
      { ...template, id: "other" },
      { ...template, executable: "other" },
      { ...template, args: [...template.args.slice(1), "--help"] },
      ...(dockerSnapshot
        ? [
            { ...template, args: template.args.slice(0, 1) },
            { ...template, args: [...template.args].reverse() },
          ]
        : []),
    ]) {
      const changed = { ...tool, templates: [replacement] };
      expect(catalog.register({ ...manifest, templates: [replacement] })).toMatchObject({
        code: "UNSUPPORTED",
      });
      expect(
        planReadCommand(
          { describe: () => changed },
          scope,
          { kind: "utility", toolId: tool.id, revision: tool.revision, args: sample.calls[0][0] },
          undefined,
          () => true,
        ),
      ).toMatchObject({ status: "denied", code: "INVALID" });
    }
    for (const [index, args] of sample.invalid.entries()) {
      expect(request(`invalid-${index}`, nested(tool, args))).toMatchObject({
        status: "denied",
        code: "INVALID",
      });
    }

    const snapshot = { ...nested(tool, sample.calls[0][0]), sudo: true };
    const filter = nested(head, ["-n", "1"]);
    const revision = diagnostic.describe(scope, "_pipeline")?.revision;
    if (!revision) throw new Error("Expected a pipeline revision");
    const pipeline = { id: "_pipeline", revision };
    const external = nested(pipeline, [snapshot, filter]);
    const checked = request("source", external);
    if (checked.status !== "prepared") throw new Error(JSON.stringify(checked));
    expect(checkedCommand(checked)).toBe(
      `sudo -n -k -- ${sample.calls[0][1]} 2>/dev/null | head '-n' '1' 2>/dev/null`,
    );
    for (const [index, [blocked, reason]] of (
      [
        [nested(pipeline, [nested(df, []), snapshot]), "incompatible stdin"],
        [
          nested(df, [{ _concat: ["/", { _substitution: snapshot }] }]),
          "first in an outer pipeline",
        ],
        [
          nested(df, [{ _concat: ["/", { _substitution: external }] }]),
          "first in an outer pipeline",
        ],
        [nested(docker, ["worker", snapshot]), undefined],
      ] as const
    ).entries()) {
      expect(request(`position-${index}`, blocked)).toMatchObject({
        status: "denied",
        code: "INVALID",
        ...(reason && { reason: expect.stringContaining(reason) }),
      });
    }
  } finally {
    await session.close();
  }
});

test("Docker network inspection returns configuration and connected containers to the selected chat", async ({
  profile,
  onTestFinished,
}) => {
  const { a, b, catalog, executor, invokeTool, publish, session } =
    await openCatalogFixture(profile);
  onTestFinished(() => session.close());
  const tool = catalog.registerStock(await pluginManifest("docker-network-inspect"), "fixture");
  const stdout = JSON.stringify([
    {
      Name: "project_default",
      Driver: "bridge",
      IPAM: { Config: [{ Subnet: "192.0.2.0/24" }] },
      Containers: { ["a".repeat(64)]: { Name: "worker_1", IPv4Address: "192.0.2.2/24" } },
    },
  ]);
  executor.complete({ status: "ok", stdout: { value: stdout, sources: ["private"] } });
  const args = { target: prod.alias, args: ["project_default"] };
  expect(
    await invokeTool(a, call(a, tool.id, tool.revision, "network", args), { diagnostic: true }),
  ).toMatchObject({ status: "ok", output: { stdout: { value: stdout } } });
  expect(
    await invokeTool(b, call(b, tool.id, tool.revision, "foreign-network", args), {
      diagnostic: true,
    }),
  ).toMatchObject({ status: "denied" });
  expect(executor.starts).toHaveLength(1);
  expect(publish).not.toHaveBeenCalled();
});

test("an inactive service preserves the SSH exit code and both streams for the agent and terminal", async ({
  profile,
}) => {
  const stdout = "Active: inactive (dead)\n";
  const stderr = "Warning: journal output is incomplete\n";
  const sent = vi.fn();
  const { a, catalog, invokeTool, session, publish } = await openCatalogFixture(
    profile,
    (prepared, session) =>
      startReadCommand(
        {
          ...prod,
          hostname: "fixture.invalid",
          user: "tester",
          port: 22,
          hostKeyAlias: prod.alias,
          identityFiles: [],
          knownHostsFile: "/dev/null",
          sshPath: "/no-test-ssh-binary",
          args: ["-T"],
          env: {},
          fingerprint: "fixture-route",
          release: () => Promise.resolve(),
          terminal: (kind, at) => session.terminal.begin(prepared.scope, prod.id, kind, at),
        },
        prepared,
        {
          spawn(_file, args) {
            sent(args.at(-1));
            const child = Object.assign(new ChildProcess(), {
              pid: 1,
              stdout: new PassThrough(),
              stderr: new PassThrough(),
            });
            queueMicrotask(() => {
              child.stdout.end(stdout);
              child.stderr.end(stderr);
              child.emit("close", 3, null);
            });
            return child;
          },
        },
      ),
  );
  try {
    const tool = catalog.registerStock(await pluginManifest("systemctl-status"), "fixture");
    const reply = await invokeTool(
      a,
      call(a, tool.id, tool.revision, "inactive", { target: prod.alias, args: ["worker.service"] }),
      { diagnostic: true },
    );
    expect(reply).toMatchObject({
      status: "error",
      output: { code: 3, stdout: { value: stdout }, stderr: { value: stderr } },
    });
    const command = "exec systemctl --no-pager status 'worker.service'";
    expect(sent).toHaveBeenCalledExactlyOnceWith(command);
    expect(publish).not.toHaveBeenCalled();
    const page = session.terminal.read({
      sessionId: a.sessionId,
      chatId: a.chatId,
      serverId: prod.id,
      operationId: null,
      after: 0,
    });
    expect(page?.entries.map(({ event }) => event)).toEqual(
      expect.arrayContaining([
        { kind: "sent", dispatch: { kind: "ssh", command } },
        { kind: "output", stream: "stdout", text: stdout },
        { kind: "output", stream: "stderr", text: stderr },
        expect.objectContaining({
          kind: "finish",
          outcome: expect.objectContaining({ exitCode: 3, status: "error" }),
        }),
      ]),
    );
  } finally {
    await session.close();
  }
});

test("Docker read tools use the SSH account context and preserve argument and chat boundaries", async ({
  onTestFinished,
}) => {
  const session = createSession(targets);
  onTestFinished(() => session.close());
  const chatId = session.openChat("Docker");
  session.setServers(chatId, [prod.id]);
  const scope = session.contextScope(chatId);
  const catalog = createCatalog(parseManifest);
  const diagnostic = createDiagnosticCatalog({ session, catalog, invokeTool: vi.fn() });
  const prepare = diagnostic.prepareCommandTurn({
    profileId: "profile",
    scope,
    threadId: "thread",
    turnId: "turn",
  });
  const guard = { current: () => true, subscribe: () => () => {} };
  const ps = catalog.registerStock(dockerPsManifest, "fixture");
  const inspect = catalog.registerStock(dockerInspectManifest, "fixture");
  const localLogs = catalog.register(dockerLogsManifest);
  if (localLogs.code !== "OK") throw new Error("Expected Docker logs fixture");
  const logs = localLogs.tool;
  const exec = catalog.registerStock(dockerExecManifest, "fixture");
  const localCat = catalog.register(catManifest);
  if (localCat.code !== "OK") throw new Error("Expected cat fixture");
  const cat = localCat.tool;
  const grep = catalog.registerStock(grepManifest, "fixture");
  const head = catalog.registerStock(headManifest, "fixture");
  const request = (
    id: string,
    tool: Pick<typeof logs, "id" | "revision">,
    args: readonly unknown[],
    target = prod.alias,
  ) => prepare(id, { toolId: tool.id, revision: tool.revision, args: { target, args } }, guard);

  const docker = "exec docker";
  const containerId = "a".repeat(64);
  const read = {
    toolId: cat.id,
    revision: cat.revision,
    args: [{ _concat: ["/var/log/.SsH/it's a directory/", { _raw: "access.PEM" }] }],
  };
  const dockerRead = { toolId: exec.id, revision: exec.revision, args: ["nginx", read] };
  const dockerReadWords = "exec -- 'nginx' cat -- '/var/log/.SsH/it'\\''s a directory/access.PEM'";
  for (const [id, tool, args, command] of [
    ["running", ps, [], "ps"],
    ["all", ps, ["-a"], "ps '-a'"],
    ["inspect", inspect, ["--", "worker_1"], "container inspect -- 'worker_1'"],
    ["exec", exec, dockerRead.args, dockerReadWords],
    [
      "logs",
      logs,
      ["--since=24h", "--tail=500", containerId],
      `logs '--since=24h' '--tail=500' -- '${containerId}'`,
    ],
  ] as const) {
    const prepared = request(id, tool, args);
    expect(prepared.status).toBe("prepared");
    if (prepared.status !== "prepared") throw new Error("Expected prepared Docker command");
    expect(checkedCommand(prepared)).toBe(`${docker} ${command}`);
  }
  const pipelineRevision = diagnostic.describe(scope, "_pipeline")?.revision;
  if (!pipelineRevision) throw new Error("Expected pipeline revision");
  const external = request("external", { id: "_pipeline", revision: pipelineRevision }, [
    dockerRead,
    { toolId: grep.id, revision: grep.revision, args: ["500"] },
    { toolId: head.id, revision: head.revision, args: ["-n", "20"] },
  ]);
  if (external.status !== "prepared") throw new Error("Expected prepared Docker pipeline");
  expect(checkedCommand(external)).toBe(
    `docker ${dockerReadWords} 2>/dev/null | grep -- '500' 2>/dev/null | head '-n' '20' 2>/dev/null`,
  );
  expect(commandMatches(checkedCommand(external))).toEqual([".ssh", ".pem"]);
  expect(external.composition.limits(external.input.command).maxBytes).toBe(4096);

  expect(request("missing-file", exec, ["worker", { ...read, args: [] }])).toMatchObject({
    status: "denied",
    code: "INVALID",
    reason: expect.stringContaining("absolute path"),
  });
  expect(
    request("stdin-required", exec, [
      "worker",
      { toolId: grep.id, revision: grep.revision, args: ["500"] },
    ]),
  ).toMatchObject({ status: "denied", code: "INVALID" });
  expect(request("nested-stale", exec, ["worker", { ...read, revision: "old" }])).toEqual({
    status: "denied",
    code: "STALE",
  });
  const nestedRevoked = vi.fn();
  onTestFinished(external.guard.subscribe(nestedRevoked));
  expect(external.guard.current()).toBe(true);
  catalog.remove(cat.id);
  expect(nestedRevoked).toHaveBeenCalled();
  expect(external.claim()).toBe(false);
  expect(catalog.register(catManifest).code).toBe("OK");
  expect(external.claim()).toBe(false);
  expect(request("after-nested-republish", exec, dockerRead.args)).toEqual({
    status: "denied",
    code: "STALE",
  });

  const [template] = dockerLogsManifest.templates;
  for (const change of [
    { templates: [{ ...template, executable: "podman" }] },
    { templates: [{ ...template, args: ["ps"] }] },
    { templates: [{ ...template, args: ["--host=unix:///tmp/docker.sock", "logs"] }] },
    { allowedArgs: [...dockerLogsManifest.allowedArgs, "--follow"] },
  ]) {
    expect(catalog.register({ ...dockerLogsManifest, ...change })).toMatchObject({
      code: "UNSUPPORTED",
    });
  }
  const invalidCalls = [
    [ps, ["worker"]],
    [inspect, []],
    [inspect, ["worker", "web"]],
    [inspect, ["--", "-worker"]],
    [inspect, [{ _concat: ["work", "er"] }]],
    [logs, ["--follow", "worker"]],
    [logs, ["--host=unix:///tmp/docker.sock", "worker"]],
    [logs, ["--context=alternate", "worker"]],
    [exec, ["--context=alternate", read]],
    [logs, ["worker", "--tail=1"]],
    [logs, ["--tail=-1", "worker"]],
    [logs, ["--since=now", "worker"]],
  ] as const;
  for (const [index, [tool, args]] of invalidCalls.entries()) {
    expect(request(`invalid-${index}`, tool, args)).toMatchObject({
      status: "denied",
      code: "INVALID",
    });
  }
  expect(request("foreign", logs, ["worker"], stage.alias)).toEqual({
    status: "denied",
    code: "DENIED",
  });
  const pending = request("pending", logs, ["worker"]);
  if (pending.status !== "prepared") throw new Error("Expected prepared Docker command");
  expect(pending.guard.current()).toBe(true);
  catalog.remove(logs.id);
  expect(pending.guard.current()).toBe(false);
  expect(pending.claim()).toBe(false);
  expect(catalog.register(dockerLogsManifest).code).toBe("OK");
  expect(pending.guard.current()).toBe(false);
  expect(request("old-publication", logs, [containerId])).toEqual({
    status: "denied",
    code: "STALE",
  });
  const restored = catalog.describe(scope, logs.id)!;
  const beforeSwitch = request("before-switch", restored, [containerId]);
  if (beforeSwitch.status !== "prepared") throw new Error("Expected prepared Docker command");
  session.setServers(chatId, [stage.id]);
  expect(beforeSwitch.guard.current()).toBe(false);
  expect(beforeSwitch.claim()).toBe(false);
});

test("checked command catalog rejects widened declarations and validates every command position", async ({
  onTestFinished,
}) => {
  const session = createSession(targets, "command-rules-fixture");
  onTestFinished(() => session.close());
  const chatId = session.openChat("Commands");
  session.setServers(chatId, [prod.id]);
  const scope = session.contextScope(chatId);
  const catalog = createCatalog(parseManifest);
  for (const manifest of [listManifest, grepManifest, psManifest, hostnameManifest]) {
    expect(catalog.register(manifest)).toMatchObject({ code: "OK" });
  }
  expect(
    catalog.register({
      ...listManifest,
      allowedArgs: [...listManifest.allowedArgs, "-R"],
    }),
  ).toMatchObject({ code: "UNSUPPORTED" });
  expect(catalog.register({ ...grepManifest, allowedArgs: ["-F", "-F"] })).toMatchObject({
    code: "INVALID",
  });
  expect(
    catalog.register({
      ...hostnameManifest,
      templates: [{ ...hostnameManifest.templates[0], executable: "whoami" }],
    }),
  ).toMatchObject({ code: "UNSUPPORTED" });
  const lsRevision = catalog.describe(scope, "ls")!.revision;
  await expect(
    catalog.refresh(
      "ls",
      async () => ({
        raw: { ...listManifest, allowedArgs: [...listManifest.allowedArgs, "-R"] },
      }),
      async () => true,
    ),
  ).rejects.toThrow("UNSUPPORTED");
  expect(catalog.describe(scope, "ls")?.revision).toBe(lsRevision);
  const invokeTool = vi.fn();
  const diagnostic = createDiagnosticCatalog({ session, catalog, invokeTool });
  const prepare = diagnostic.prepareCommandTurn({
    profileId: "profile",
    scope,
    threadId: "thread",
    turnId: "turn",
  });
  const guard = { current: () => true, subscribe: () => () => {} };
  const command = (toolId: string, args: readonly unknown[]) => ({
    toolId,
    revision: toolId === "_pipeline" ? "5" : catalog.describe(scope, toolId)!.revision,
    args,
  });
  const request = (id: string, { toolId, revision, args }: ReturnType<typeof command>) =>
    prepare(id, { toolId, revision, args: { target: prod.alias, args } }, guard);

  const grepArgs = ["-F", "--", "-x", "/var/log/app.log"];
  expect(request("grep", command("grep", grepArgs))).toMatchObject({
    status: "prepared",
    input: { command: { args: grepArgs } },
  });
  const pid = {
    _substitution: command("_pipeline", [
      command("ls", ["-l", "/var/log"]),
      command("grep", ["-o", "123"]),
    ]),
  };
  expect(
    request("private-pattern", command("grep", ["-F", pid, "/var/log/app.log"])),
  ).toMatchObject({
    status: "denied",
    code: "INVALID",
    reason: expect.stringContaining("process arguments"),
  });
  const badPath = {
    _concat: [
      "/var/log/",
      { _substitution: command("hostname", ["unwanted-operand"]) },
      { _raw: "/app.log" },
    ],
  };
  expect(request("bad-child", command("ls", [badPath]))).toMatchObject({
    status: "denied",
    code: "INVALID",
    reason: expect.stringContaining("hostname"),
  });
  expect(request("bad-ls", command("ls", ["-laR", "/var/log"]))).toMatchObject({
    status: "denied",
    code: "INVALID",
    reason: expect.stringContaining("option"),
  });
  expect(
    request(
      "bad-stdin",
      command("_pipeline", [
        command("ls", ["/var/log"]),
        command("grep", ["pattern", "/var/log/app.log"]),
      ]),
    ),
  ).toMatchObject({ status: "denied", code: "INVALID", reason: expect.stringContaining("stdin") });
  expect(invokeTool).not.toHaveBeenCalled();
});

test("retired nginx IDs reject old calls and revoke an approval consumer", async ({
  profile,
  onTestFinished,
}) => {
  const { a, session, catalog, invokeTool, executor, publish } = await openCatalogFixture(profile);
  onTestFinished(() => session.close());
  const prepare = createToolPreparation(catalog, {
    resolveTarget: () => {
      throw new Error("A retired tool must not select a target");
    },
    facts: () => {
      throw new Error("A retired tool must not prepare facts");
    },
  });
  for (const [toolId, args] of [
    ["nginx-logs", { target: prod.alias, container: "web" }],
    [
      "nginx-compare",
      {
        from_server_id: prod.alias,
        from_path: "/fixture/a",
        to_server_id: stage.alias,
        to_path: "/fixture/b",
      },
    ],
  ] as const) {
    expect(catalog.register({ ...hostnameManifest, id: toolId })).toMatchObject({
      code: "INVALID",
    });
    expect(catalog.search(a, toolId)).toEqual([]);
    expect(catalog.describeProgram(a, toolId)).toBeUndefined();
    const request = call(a, toolId, "1", toolId, args);
    expect(await invokeTool(a, request)).toEqual({ status: "denied", code: "UNAVAILABLE" });
    await expect(
      prepare(
        a,
        {
          key: { ...request.key, actionId: "tool" },
          utilityVersion: "1.0.0",
          input: { toolId, revision: request.revision, args },
        },
        true,
      ),
    ).rejects.toThrow("Unavailable tool action");

    const cancelled = vi.fn();
    const guard = catalog.actionGuard(toolId, request.revision);
    const unsubscribe = guard.subscribe(cancelled);
    expect(guard.current()).toBe(false);
    expect(cancelled).toHaveBeenCalledOnce();
    unsubscribe();
  }
  expect(publish).not.toHaveBeenCalled();
  expect(executor.starts).toHaveLength(0);
});
