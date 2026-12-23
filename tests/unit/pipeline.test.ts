import { expect, test, vi } from "vitest";
import { createApproval } from "../../src/application/approval";
import { createAudit } from "../../src/application/audit";
import { createExecution } from "../../src/application/execute";
import { createToolInvoker, createToolPreparation } from "../../src/application/plugins/invoke";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import type { ToolSpec } from "../../src/contracts/plugin";
import { parseManifest } from "../../src/contracts/plugin";
import { createCatalog } from "../../src/application/plugins/catalog";
import { evaluate } from "../../src/domain/policy";
import { createResults } from "../../src/application/results";
import { createSession } from "../../src/application/session";
import { parsePipeline, pipelineTemplate } from "../../src/domain/pipeline";
import type { Stage } from "../../src/domain/pipeline";
import tailManifest from "../../plugins/tail/plugin.json";

test("pipeline tools cannot declare stage arguments the caller cannot supply", () => {
  const catalog = createCatalog(parseManifest);
  const limited = { ...tailManifest, streams: [], result: { type: "text", maxBytes: 1 } };
  expect(
    catalog.register({
      ...limited,
      input: { ...limited.input, extra: { type: "boolean", required: true } },
    }),
  ).toMatchObject({ code: "UNSUPPORTED" });
  expect(catalog.register(limited)).toMatchObject({ code: "OK" });
});

test("the entire pipeline must have compatible known stages", () => {
  const cat = {
    toolId: "cat",
    revision: "cat-1",
    target: "test-prod",
    path: "/var/log/nginx/access.log",
  };
  const grep = { toolId: "grep", revision: "grep-1", target: "test-prod", pattern: " 502 " };
  const tail = { toolId: "tail", revision: "tail-1", target: "test-prod", lines: 1 };
  expect(parsePipeline({ stages: [cat, grep, tail] })).toEqual({ stages: [cat, grep, tail] });
  for (const stages of [
    [grep],
    [cat, cat],
    [cat, { ...grep, target: "closed" }],
    [cat, { ...grep, toolId: "psql" }],
    [cat, { ...grep, operator: "&&" }],
  ]) {
    expect(parsePipeline({ stages })).toBeUndefined();
  }
});

test("no prefix executes before full approval", async ({ onTestFinished }) => {
  const target = { id: "server-1", alias: "test-prod" };
  const session = createSession([target]);
  onTestFinished(() => session.close());
  const chat = session.openChat("Pipeline");
  session.setServers(chat, [target.id]);
  const scope = session.scope(chat);
  const alias = { type: "string", required: true, minLength: 1, maxLength: 128 } as const;
  const tools = new Map<string, ToolSpec & { revision: string }>();
  for (const toolId of ["cat", "grep", "tail"] as const) {
    const input: ToolSpec["input"] =
      toolId === "tail"
        ? { target: alias, lines: { type: "number", required: true, min: 1, max: 1000 } }
        : { target: alias, [toolId === "cat" ? "path" : "pattern"]: { ...alias, maxLength: 1024 } };
    const template = pipelineTemplate(toolId);
    tools.set(toolId, {
      id: toolId,
      name: toolId,
      revision: `${toolId}-1`,
      description: toolId,
      version: "1.0.0",
      sdkVersion: "1.0.0",
      input,
      capabilities: ["ssh"],
      streams: ["stdout"],
      result: { type: "text", maxBytes: 4096 },
      templates: [
        {
          id: toolId,
          target: "target",
          executable: template.executable,
          args:
            toolId === "cat"
              ? ["--", { type: "path", parameter: "path" }]
              : toolId === "grep"
                ? ["-aF", "--"]
                : ["-n"],
        },
      ],
    });
  }
  const stages: Stage[] = [
    { toolId: "cat", target: target.alias, revision: "cat-1", path: "/var/log/nginx/access.log" },
    { toolId: "grep", target: target.alias, revision: "grep-1", pattern: " 502 " },
    { toolId: "tail", target: target.alias, revision: "tail-1", lines: 1 },
  ];
  const isTemplateAllowed = vi.fn((key: string) => !key.startsWith('["tail",'));
  const facts = () => ({
    targetIds: new Set([target.id]),
    grants: { serverIds: new Set([target.id]), containerDecisions: new Map() },
    resourceAccess: () => "allow" as const,
    isTemplateAllowed,
  });
  const prompt = Promise.withResolvers<ApprovalPrompt>();
  const approval = createApproval({
    current: (caller) => session.current(caller),
    binding: () => ({ documentId: 1, routeRevision: scope.generation }),
    evaluate: (plan) => evaluate(plan, facts()),
    revise: () => undefined,
    publish: prompt.resolve,
    maxPending: 1,
    timeoutMs: 1000,
  });
  const append = vi.fn(async () => {});
  const audit = createAudit(
    {
      sessionId: scope.sessionId,
      now: Date.now,
      maxValueBytes: 4000,
      describe: () => ({ chat: "Pipeline", target: target.alias }),
    },
    { records: [], append, fingerprint: (value) => value },
  );
  const start = vi.fn(async () => ({ status: "ok" as const }));
  const catalog = { describe: (_scope: unknown, id: string) => tools.get(id) };
  const invoke = createToolInvoker(
    catalog,
    createExecution({
      session,
      audit,
      executor: { start },
      approval,
      maxPending: 1,
      authorizeReplay: (caller) => caller === scope,
      prepareAction: createToolPreparation(catalog, {
        resolveTarget: () => target,
        facts,
      }),
    }),
  );
  const pending = invoke(scope, {
    key: {
      profileId: "fixture",
      sessionId: scope.sessionId,
      chatId: chat,
      dialogId: "dialog",
      turnId: "turn",
      callId: "read",
    },
    toolId: "pipeline",
    revision: "1",
    args: { stages },
  });
  const shown = await Promise.race([
    prompt.promise,
    pending.then(() => {
      throw new Error("Missing pipeline approval");
    }),
  ]);
  expect(shown.action).toMatchObject({
    command: {
      kind: "pipeline",
      stages: [
        { toolId: "cat", path: "/var/log/nginx/access.log" },
        { toolId: "grep", pattern: " 502 " },
        { toolId: "tail", lines: 1 },
      ],
    },
  });
  expect(new Set(isTemplateAllowed.mock.calls.map(([key]) => JSON.parse(key)[0]))).toEqual(
    new Set(["cat", "grep", "tail"]),
  );
  expect(start).not.toHaveBeenCalled();
  expect(append).not.toHaveBeenCalled();
  approval.decide(shown.id, { kind: "deny" });
  expect(await pending).toEqual({ status: "denied" });
  expect(start).not.toHaveBeenCalled();
});

test("private filtering uses a scoped reference and inherits the source expiry", ({
  onTestFinished,
}) => {
  const session = createSession([]);
  onTestFinished(() => session.close());
  const scope = session.scope(session.openChat("Pipeline"));
  const other = session.scope(session.openChat("Other"));
  let now = 0;
  const results = createResults(session, { now: () => now, ttlMs: 1000 });
  const id = results.save(
    scope,
    {
      columns: [
        { id: 0, heading: "message" },
        { id: 1, heading: "label" },
      ],
      rows: [
        {
          id: 0,
          cells: [
            { value: "PRIVATE_INTERMEDIATE matched", sources: ["private"] },
            { value: "public label", sources: ["public"] },
          ],
        },
        {
          id: 1,
          cells: [
            { value: "other line", sources: ["private"] },
            { value: "another label", sources: ["public"] },
          ],
        },
      ],
    },
    "agent",
  );
  now = 500;
  expect(results.filterRows(other, id, "matched")).toBeUndefined();
  const derived = results.filterRows(scope, id, "matched")!;
  expect(results.read(scope, derived, { kind: "operator" })).toMatchObject({
    rows: [{ id: 0, cells: ["PRIVATE_INTERMEDIATE matched", "public label"] }],
  });
  const modelReply = results.read(scope, derived, { kind: "agent" });
  const pluginReply = results.read(scope, derived, { kind: "plugin" });
  expect([modelReply, pluginReply]).toEqual(Array(2).fill({ kind: "status", mode: "private" }));
  now = 1000;
  expect(results.read(scope, derived, { kind: "operator" })).toEqual({
    kind: "denied",
    code: "DENIED",
  });
});
