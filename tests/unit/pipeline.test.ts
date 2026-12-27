import { expect, test, vi } from "vitest";
import { commandCalls, parseCommandInput } from "../../src/application/command-input";
import { createToolInvoker } from "../../src/application/plugins/invoke";
import { parseManifest } from "../../src/contracts/plugin";
import { createCatalog } from "../../src/application/plugins/catalog";
import { createResults } from "../../src/application/results";
import { createSession } from "../../src/application/session";
import { parsePipeline } from "../../src/domain/pipeline";
import headManifest from "../../plugins/head/plugin.json";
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

test("a program cannot claim the head filter ID", () => {
  const { allowedArgs: _allowedArgs, ...manifest } = headManifest;
  const program = {
    ...manifest,
    templates: [],
    streams: [],
    entry: "entry.ts",
    files: { "entry.ts": "0".repeat(64), "tests/contract.json": "1".repeat(64) },
  };
  expect(parseManifest({ ...program, id: "example-head" }).program).toBeDefined();
  expect(() => parseManifest(program)).toThrow("id");
});

test("the entire pipeline must have compatible known stages", () => {
  const cat = {
    toolId: "cat",
    revision: "cat-1",
    path: "/var/log/nginx/access.log",
  };
  const grep = { toolId: "grep", revision: "grep-1", pattern: " 502 " };
  const tail = { toolId: "tail", revision: "tail-1", lines: 1 };
  const target = "test-prod";
  expect(parsePipeline({ target, stages: [cat, grep, tail] })).toEqual({
    target,
    stages: [cat, grep, tail],
  });
  for (const stages of [
    [grep],
    [cat, cat],
    [cat, { ...grep, target: "closed" }],
    [cat, { ...grep, toolId: "psql" }],
    [cat, { ...grep, operator: "&&" }],
    [cat, { toolId: "sort", revision: "sort-1", reverse: "-r", unique: true }],
  ]) {
    expect(parsePipeline({ target, stages })).toBeUndefined();
  }
});

test("pipeline rejects writes before execution", async ({ onTestFinished }) => {
  const session = createSession([]);
  onTestFinished(() => session.close());
  const scope = session.scope(session.openChat("Pipeline"));
  const execute = vi.fn<Parameters<typeof createToolInvoker>[1]>();
  const invoke = createToolInvoker(createCatalog(parseManifest), execute);
  const target = "test-prod";
  const stages = [
    { toolId: "cat", revision: "cat-1", path: "/fixture/file" },
    { toolId: "head", revision: "head-1", lines: 1 },
  ];
  const sink = { mode: "replace", target, path: "/fixture/destination" };
  const key = {
    profileId: "fixture",
    sessionId: scope.sessionId,
    chatId: scope.chatId,
    dialogId: "dialog",
    turnId: "turn",
    callId: "write",
  };
  expect(
    await invoke(scope, {
      key,
      toolId: "pipeline",
      revision: "1",
      args: {
        stages: stages.map((stage) => ({ ...stage, target })),
        sink,
      },
    }),
  ).toEqual({ status: "denied", code: "STALE" });
  expect(
    await invoke(scope, {
      key,
      toolId: "pipeline",
      revision: "2",
      args: {
        target,
        stages,
        sink,
      },
    }),
  ).toEqual({ status: "denied", code: "INVALID" });
  expect(execute).not.toHaveBeenCalled();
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

test("command input parses the same utility inside substitutions and pipelines", () => {
  const ls = { toolId: "ls", revision: "7", args: ["-lat", "/var/log"] };
  const hostname = { toolId: "hostname", revision: "8", args: [] };
  const cat = { toolId: "cat", revision: "9", args: ["/var/run/app.pid"] };
  const head = { toolId: "head", revision: "4", args: ["-n", "1"] };
  const pipeline = { toolId: "_pipeline", revision: "1", args: [cat, head] };
  const grep = {
    toolId: "grep",
    revision: "3",
    args: [
      "-o",
      "user_id=[0-9]\\+",
      { _concat: ["/var/log/", { _substitution: hostname }, { _raw: "/*.log" }] },
    ],
  };
  const ps = { toolId: "ps", revision: "2", args: ["-p", { _substitution: pipeline }] };
  for (const [root, expected] of [
    [ls, ["ls"]],
    [grep, ["grep", "hostname"]],
    [ps, ["ps", "_pipeline", "cat", "head"]],
  ] as const) {
    const parsed = parseCommandInput({ ...root, args: { target: "production", args: root.args } });
    if (!parsed) throw new Error("Expected valid command input");
    expect([...commandCalls(parsed.command)].map(({ call }) => call.toolId)).toEqual(expected);
  }
  expect(
    parseCommandInput({ ...grep, args: { target: "production", args: grep.args } })?.command,
  ).toEqual({
    ...grep,
    kind: "utility",
    args: [
      "-o",
      "user_id=[0-9]\\+",
      {
        _concat: [
          "/var/log/",
          { _substitution: { ...hostname, kind: "utility" } },
          { _raw: "/*.log" },
        ],
      },
    ],
  });
});

test("command input rejects invalid nesting and bounded input before catalog lookup", () => {
  const leaf = { toolId: "cat", revision: "1", args: ["/fixture"] };
  const nested = (args: readonly unknown[] = []) => ({ _substitution: { ...leaf, args } });
  let deep = nested();
  for (let i = 1; i < 8; i++) deep = nested([deep]);

  for (const args of [
    [{ _substitution: { ...leaf, target: "different" } }],
    [{ _substitution: { toolId: "cat", args: [] } }],
    [{ _raw: nested() }],
    [{ _concat: [{ _concat: ["a"] }] }],
    [{ _raw: "*", _substitution: leaf }],
    [["a"]],
    [deep],
    Array.from({ length: 32 }, () => nested()),
    Array.from({ length: 65 }, () => "a"),
    Array.from({ length: 5 }, () => ({ _concat: Array.from({ length: 64 }, () => "a") })),
    ["я".repeat(2049)],
    Array.from({ length: 9 }, () => "x".repeat(4096)),
    Array.from({ length: 5 }, () => '"'.repeat(4096)),
  ]) {
    expect(parseCommandInput({ ...leaf, args: { target: "production", args } })).toBeUndefined();
  }
  const pipeline = { toolId: "_pipeline", revision: "1", args: [leaf, leaf] };
  expect(
    parseCommandInput({ ...pipeline, args: { target: "production", args: [pipeline, leaf] } }),
  ).toBeUndefined();
});
