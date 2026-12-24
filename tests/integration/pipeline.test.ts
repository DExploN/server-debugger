import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import type { Decision } from "../../src/contracts/approval";
import type { Facts } from "../../src/domain/policy";

const target = { id: "server-1", alias: "test-prod" };
const log = "/var/log/nginx/access.log";
const work = "/home/tester/work/pipeline";
const fixtures = "/home/tester/fixtures";

await test("pipeline starts only after full approval", { timeout: 30_000 }, async (t) => {
  assert.equal(process.env.SD_SSH_READY, "pipeline");
  const testCase = process.env.SD_PIPELINE_CASE;
  assert.ok(testCase);
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(
        /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier) ? `${specifier}.ts` : specifier,
        context,
      );
    },
  });
  const [
    { createSession },
    { createResults },
    { createCatalog },
    { parseManifest },
    { createExecution },
    { createToolInvoker },
    { createApproval },
    { evaluate },
    { openAudit },
    { createSshCommands },
  ] = await Promise.all([
    import("../../src/application/session"),
    import("../../src/application/results"),
    import("../../src/application/plugins/catalog"),
    import("../../src/contracts/plugin"),
    import("../../src/application/execute"),
    import("../../src/application/plugins/invoke"),
    import("../../src/application/approval"),
    import("../../src/domain/policy"),
    import("../../src/host/audit/jsonl"),
    import("../../src/host/ssh/hostname"),
  ]).finally(() => hook.deregister());
  const directory = await mkdtemp("/tmp/pipeline-test-");
  const session = createSession([target], "pipeline");
  t.after(async () => {
    await session.close();
    await rm(directory, { recursive: true, force: true });
  });
  const chat = session.openChat("Pipeline");
  session.setServers(chat, [target.id]);
  const scope = session.scope(chat);
  const catalog = createCatalog(parseManifest);
  const revisions = new Map<string, string>();
  for (const id of ["cat", "grep", "tail"]) {
    const raw: object = JSON.parse(await readFile(`plugins/${id}/plugin.json`, "utf8"));
    const manifest =
      id === "tail" && (testCase === "limited" || testCase === "no-streams")
        ? {
            ...raw,
            result: { type: "text", maxBytes: 1 },
            streams: testCase === "no-streams" ? [] : ["stdout", "stderr"],
          }
        : raw;
    const registered = catalog.register(manifest);
    assert.equal(registered.code, "OK");
    revisions.set(id, registered.tool.revision);
  }
  const audit = await openAudit(directory, {
    sessionId: scope.sessionId,
    now: Date.now,
    maxValueBytes: 4096,
    describe: () => ({ chat: "Pipeline", target: target.alias }),
  });
  const facts = (): Facts => ({
    targetIds: new Set([target.id]),
    grants: { serverIds: new Set([target.id]), containerDecisions: new Map() },
    resourceAccess(resource) {
      if (resource.kind !== "file") return "deny";
      return (
        resource.access === "read"
          ? resource.path === log || resource.path.startsWith(fixtures + "/")
          : resource.path.startsWith(work + "/")
      )
        ? "allow"
        : "deny";
    },
    isTemplateAllowed: () => true,
  });
  let starts = 0;
  const proposed = Promise.withResolvers<ApprovalPrompt>();
  const approval = createApproval({
    current: (caller) => session.current(caller),
    binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
    evaluate: (plan) => evaluate(plan, facts()),
    revise: () => undefined,
    publish(prompt) {
      assert.equal(starts, 0);
      proposed.resolve(prompt);
    },
    maxPending: 1,
    timeoutMs: 5000,
  });
  const privateRead = testCase.startsWith("private-");
  const skipWrite = /^(read-error|no-match)-(replace|append)-(new|existing)$/.exec(testCase);
  const results = createResults(session);
  const operatorIds: string[] = [];
  const ssh = createSshCommands({
    profile: { directory: "/home/node/.ssh", configFile: "config", targets: [target] },
    sshPath: "/usr/bin/ssh",
    session,
    catalog,
    facts,
    trustedRoot: (id) => (id === target.id ? process.env.SD_PATHS_ROOT : undefined),
    readBoundary: (targetId, path) =>
      path.startsWith(fixtures + "/")
        ? { root: fixtures, targetId, namespace: { kind: "host", id: targetId }, exclusions: [] }
        : undefined,
    pipelineWriteDirectory: () => work,
    classifyOutput: (plan) => (plan.effect === "read" && !privateRead ? ["public"] : ["private"]),
    spawn(file, args, options) {
      assert.equal(options.shell, false);
      starts++;
      return spawn(file, [...args], options);
    },
  });
  const invoke = createToolInvoker(
    catalog,
    createExecution({
      ...ssh,
      session,
      results,
      publishOperatorResult: (owner, id) => {
        assert.equal(owner, scope);
        operatorIds.push(id);
      },
      audit,
      approval,
      maxPending: 1,
      authorizeReplay: (current, key) => current === scope && current.chatId === key.chatId,
    }),
  );
  const stage = (toolId: string) => ({
    toolId,
    revision: revisions.get(toolId),
    target: target.alias,
  });
  const defaultStages = [
    { ...stage("cat"), path: log },
    { ...stage("grep"), pattern: " 502 " },
    { ...stage("tail"), lines: 1 },
  ];
  let stages: unknown[] = defaultStages;
  let sink: { mode: "replace" | "append"; target: string; path: string } | undefined;
  let decision: Decision | undefined;
  let expected: "ok" | "error" | "denied" | "withheld" = "ok";
  const append = testCase.includes("append");
  if (
    testCase.startsWith("cancel-") ||
    ["create", "replace", "append", "blocked-destination", "symlink-destination"].includes(testCase)
  ) {
    const finalLine = append ? "two" : "one";
    stages = [
      { ...stage("cat"), path: `${fixtures}/pipeline-${finalLine}` },
      { ...stage("grep"), pattern: finalLine },
      { ...stage("tail"), lines: 1 },
    ];
    const name = testCase.endsWith("create")
      ? "new"
      : testCase === "symlink-destination"
        ? "blocked"
        : "existing";
    sink = { target: target.alias, path: `${work}/${name}`, mode: append ? "append" : "replace" };
    decision = { kind: testCase.startsWith("cancel-") ? "deny" : "allow" };
    if (decision.kind === "deny") expected = "denied";
  }
  switch (testCase) {
    case "read":
    case "limited":
    case "no-streams":
      break;
    case "private-match":
    case "private-absent":
      stages = [
        { ...stage("cat"), path: fixtures + "/pipeline-one" },
        { ...stage("grep"), pattern: testCase === "private-match" ? "one" : "absent" },
        { ...stage("tail"), lines: 1 },
      ];
      expected = "withheld";
      break;
    case "create":
    case "replace":
    case "append":
      expected = "withheld";
      break;
    case "cancel-create":
    case "cancel-append-create":
    case "cancel-replace":
    case "cancel-append":
      break;
    case "literal-pattern":
      stages = [defaultStages[0], { ...stage("grep"), pattern: " ' | > " }, defaultStages[2]];
      break;
    case "early-error":
      stages = [{ ...stage("cat"), path: fixtures + "/missing" }, ...defaultStages.slice(1)];
      expected = "error";
      break;
    case "blocked-target":
      stages = defaultStages.map((entry) => ({ ...entry, target: "test-stage" }));
      expected = "denied";
      break;
    case "blocked-destination":
      assert.ok(sink);
      sink.path = "/home/tester/root-only";
      expected = "denied";
      decision = undefined;
      break;
    case "symlink-destination":
      expected = "withheld";
      break;
    case "sql":
      stages = [defaultStages[0], { ...stage("grep"), toolId: "psql", pattern: "SELECT 1" }];
      expected = "denied";
      break;
    case "incompatible":
      stages = [defaultStages[0], defaultStages[0]];
      expected = "denied";
      break;
    case "unknown":
      stages = [defaultStages[0], { ...defaultStages[1], operator: "&&" }];
      expected = "denied";
      break;
    default:
      assert.ok(skipWrite, "unknown test case");
      const [, kind, mode, name] = skipWrite;
      assert.ok(mode === "replace" || mode === "append");
      stages = [
        {
          ...stage("cat"),
          path: fixtures + (kind === "read-error" ? "/missing" : "/pipeline-one"),
        },
        { ...stage("grep"), pattern: "absent" },
        { ...stage("tail"), lines: 1 },
      ];
      sink = { target: target.alias, path: `${work}/${name}`, mode };
      expected = "withheld";
      decision = { kind: "allow" };
      break;
  }

  const key = {
    profileId: "pipeline",
    sessionId: scope.sessionId,
    chatId: chat,
    dialogId: "dialog",
    turnId: "turn",
    callId: testCase,
  };
  const pending = invoke(scope, {
    key,
    toolId: "pipeline",
    revision: "1",
    args: { stages, ...(sink && { sink }) },
  });
  if (decision) {
    const prompt = await Promise.race([
      proposed.promise,
      pending.then((reply) => assert.fail(`Expected a prompt, got ${reply.status}`)),
    ]);
    assert.equal(starts, 0);
    assert.equal(prompt.action.kind, "ssh");
    assert.equal(prompt.effect, "write");
    assert.deepEqual(prompt.action.redirect, {
      mode: append ? ">>" : ">",
      destination: { kind: "file", targetId: target.id, path: sink?.path, access: "write" },
    });
    approval.decide(prompt.id, decision);
  }
  const reply = await pending;
  assert.equal(reply.status, expected);
  assert.equal(starts, Number(expected !== "denied"));
  const entries = await audit.entries({});
  assert.equal(entries.length, starts);
  assert.equal(JSON.stringify([reply, entries]).includes("PRIVATE_INTERMEDIATE"), false);
  if (reply.status === "denied") return;
  if (reply.status === "withheld") {
    assert.deepEqual(reply, { status: "withheld" });
    const entry = entries[0];
    assert.ok(entry && entry.type === "SSH");
    assert.equal(entry.status, "withheld");
    assert.equal(entry.code, undefined);
    assert.equal(entry.stdout, undefined);
    assert.equal(entry.stderr, undefined);
    assert.equal(entry.error, undefined);
    assert.equal(entry.truncated, false);
    const reopened = await openAudit(directory, {
      sessionId: scope.sessionId,
      now: Date.now,
      maxValueBytes: 4096,
      describe: () => ({ chat: "Pipeline", target: target.alias }),
    });
    assert.deepEqual(await reopened.entries({}), entries);
    assert.deepEqual(await reopened.unresolved(), []);
    assert.equal(operatorIds.length, 1);
    const id = operatorIds[0]!;
    assert.deepEqual(results.read(scope, id, { kind: "agent" }), {
      kind: "status",
      mode: "private",
    });
    const operator = results.read(scope, id, { kind: "operator" });
    assert.equal(operator.kind, "page");
    const values = Object.fromEntries(
      operator.columns.map(({ heading }, index) => [heading, operator.rows[0]?.cells[index]]),
    );
    if (privateRead) {
      assert.equal(
        values.stderr,
        testCase === "private-match" ? "cat=0 grep=0 tail=0" : "cat=0 grep=1 tail=0",
      );
    }
    if (skipWrite) {
      assert.equal(values.status, skipWrite[1] === "read-error" ? "error" : "ok");
      assert.ok(
        values.write?.includes(
          skipWrite[1] === "read-error"
            ? "Ошибка чтения. Запись не выполнена."
            : "Совпадений нет. Запись не выполнена.",
        ),
      );
    }
    return;
  }
  const output = "output" in reply ? reply.output : undefined;
  if (testCase === "read") {
    assert.equal(output?.stdout?.value, "GET /api/cart 502 refused\n");
    assert.equal(output?.stderr?.value, "cat=0 grep=0 tail=0");
    assert.deepEqual(
      await invoke(scope, {
        key,
        ...stage("cat"),
        revision: revisions.get("cat")!,
        args: { target: target.alias, path: log },
      }),
      { status: "denied", code: "ID_REUSED" },
    );
    assert.equal(starts, 1);
    assert.equal((await audit.entries({})).length, 1);
  } else if (testCase === "limited") {
    assert.equal(output?.stdout?.value, "G");
    assert.equal(output?.stderr?.value, "");
    assert.equal(output?.truncated, true);
    assert.equal(entries[0]?.stdout, "G");
    assert.equal(entries[0]?.stderr, "");
  } else if (testCase === "no-streams") {
    assert.equal(output?.stdout, undefined);
    assert.equal(output?.stderr, undefined);
    assert.equal(output?.truncated, undefined);
    assert.equal(entries[0]?.stdout, undefined);
    assert.equal(entries[0]?.stderr, undefined);
  } else if (testCase === "literal-pattern") {
    assert.equal(output?.stdout?.value, "");
    assert.equal(output?.stderr?.value, "cat=0 grep=1 tail=0");
  } else if (testCase === "early-error") {
    assert.equal(output?.code, 1);
    assert.equal(output?.stderr?.value, "cat=1 grep=1 tail=0");
    assert.equal(entries[0]?.stderr, output?.stderr?.value);
  }
});
