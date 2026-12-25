import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import type { Facts } from "../../src/domain/policy";

const target = { id: "test-prod", alias: "test-prod" };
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
    { observeSshAliases },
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
    import("../../src/host/ssh/import"),
  ]).finally(() => hook.deregister());
  const directory = await mkdtemp("/tmp/pipeline-test-");
  const aliases = observeSshAliases("/home/node", (snapshot) => session.updateTargets(snapshot));
  const session = createSession(aliases.snapshot(), "pipeline");
  await aliases.refresh();
  t.after(async () => {
    aliases.close();
    await session.close();
    await rm(directory, { recursive: true, force: true });
  });
  const chat = session.openChat("Pipeline");
  session.setServers(chat, [target.id], session.snapshot().revision);
  const scope = session.scope(chat);
  const catalog = createCatalog(parseManifest);
  const revisions = new Map<string, string>();
  for (const id of ["cat", "grep", "tail"]) {
    const raw: object = JSON.parse(await readFile(`plugins/${id}/plugin.json`, "utf8"));
    const manifest =
      id === "tail" && testCase === "limited"
        ? {
            ...raw,
            result: { type: "text", maxBytes: 1 },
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
  const privateRead = testCase === "private-match";
  const cancel = testCase === "cancel-replace";
  assert.ok(privateRead || cancel || testCase === "read" || testCase === "limited");
  const results = createResults(session);
  const operatorIds: string[] = [];
  const ssh = createSshCommands({
    system: { aliases },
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
  const stages = [
    { ...stage("cat"), path: privateRead ? `${fixtures}/pipeline-one` : log },
    { ...stage("grep"), pattern: privateRead ? "one" : " 502 " },
    { ...stage("tail"), lines: 1 },
  ];
  const sink = cancel
    ? { target: target.alias, path: `${work}/existing`, mode: "replace" }
    : undefined;
  const expected = cancel ? "denied" : privateRead ? "withheld" : "ok";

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
  if (cancel) {
    const prompt = await Promise.race([
      proposed.promise,
      pending.then((reply) => assert.fail(`Expected a prompt, got ${reply.status}`)),
    ]);
    assert.equal(starts, 0);
    assert.equal(prompt.action.kind, "ssh");
    assert.equal(prompt.effect, "write");
    assert.deepEqual(prompt.action.redirect, {
      mode: ">",
      destination: { kind: "file", targetId: target.id, path: sink?.path, access: "write" },
    });
    approval.decide(prompt.id, { kind: "deny" });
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
    assert.equal(values.stderr, "cat=0 grep=0 tail=0");
    return;
  }
  const output = "output" in reply ? reply.output : undefined;
  if (testCase === "read") {
    assert.equal(output?.stdout?.value, "GET /api/cart 502 refused\n");
    assert.equal(output?.stderr?.value, "cat=0 grep=0 tail=0");
    assert.equal(output?.code, 0);
    const entry = entries[0];
    assert.ok(entry?.type === "SSH");
    assert.equal(entry.stdout, output?.stdout?.value);
    assert.equal(entry.stderr, output?.stderr?.value);
    assert.equal(entry.code, 0);
    assert.equal(entry.truncated, false);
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
    assert.equal(entries[0]?.truncated, true);
  }
});
