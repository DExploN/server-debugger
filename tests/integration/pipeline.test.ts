import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { test } from "node:test";
import type { ActionReply } from "../../src/application/ports";
import type { Scope, Session } from "../../src/application/session";
import type { TerminalPage, TerminalStream } from "../../src/contracts/terminal";
import type { Facts } from "../../src/domain/policy";
import { registerSourceImports } from "./source-imports.ts";

const target = { id: "test-prod", alias: "test-prod" };
const log = "/var/log/nginx/access.log";
const fixtures = "/home/tester/fixtures";

await test("pipeline v2 streams one read-only SSH call", { timeout: 30_000 }, async (t) => {
  assert.equal(process.env.SD_SSH_READY, "pipeline");
  const testCase = process.env.SD_PIPELINE_CASE;
  assert.ok(testCase);
  const hook = registerSourceImports();
  const [
    { createSession },
    { createResults },
    { createCatalog },
    { parseManifest },
    { createExecution },
    { createToolInvoker },
    { createDiagnosticCatalog },
    { createApproval },
    { evaluate },
    { openAudit },
    { createSshCommands },
    { observeSshAliases },
    { handleToolCall },
    { createSdk },
  ] = await Promise.all([
    import("../../src/application/session"),
    import("../../src/application/results"),
    import("../../src/application/plugins/catalog"),
    import("../../src/contracts/plugin"),
    import("../../src/application/execute"),
    import("../../src/application/plugins/invoke"),
    import("../../src/application/agent/diagnostic-catalog"),
    import("../../src/application/approval"),
    import("../../src/domain/policy"),
    import("../../src/host/audit/jsonl"),
    import("../../src/host/ssh/hostname"),
    import("../../src/host/ssh/import"),
    import("../../src/application/agent/tools"),
    import("../../src/application/plugins/sdk"),
  ]).finally(() => hook.deregister());
  const directory = await mkdtemp("/tmp/pipeline-test-");
  const aliases = observeSshAliases("/home/node", (snapshot) => session.updateTargets(snapshot));
  const session: Session = createSession(aliases.snapshot(), "pipeline");
  await aliases.refresh();
  t.after(async () => {
    aliases.close();
    await session.close();
    await rm(directory, { recursive: true, force: true });
  });
  const chat = session.openChat("Pipeline");
  session.setServers(chat, [target.id], session.snapshot().revision);
  const scope = session.actionScope(session.contextScope(chat), [target.alias]);
  assert.ok(scope);
  const catalog = createCatalog(parseManifest);
  const revisions = new Map<string, string>();
  const tools = ["cat", "head", "grep", "sort", "tail"];
  if (testCase === "checked") tools.push("hostname", "ps", "printenv", "ssh-exec");
  for (const id of tools) {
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
    resourceAccess: () => "deny",
    isTemplateAllowed: () => false,
  });
  const dispatched: string[] = [];
  const approval = createApproval({
    current: (caller) => session.current(caller),
    binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
    evaluate: (plan) => evaluate(plan, facts()),
    revise: () => undefined,
    publish: () => assert.fail("Trusted reading must not ask for permission"),
    maxPending: 1,
    timeoutMs: 5000,
  });
  const privateRead = testCase === "private-match";
  const privateHead = testCase === "private-head";
  const privateGrepTail = testCase === "private-grep-tail";
  const grepFile = testCase === "grep-file";
  assert.ok(
    testCase === "checked" ||
      privateRead ||
      privateHead ||
      privateGrepTail ||
      grepFile ||
      testCase === "read" ||
      testCase === "limited",
  );
  const results = createResults(session);
  const operatorIds: string[] = [];
  const ssh = createSshCommands({
    system: { aliases },
    sshPath: "/usr/bin/ssh",
    session,
    catalog,
    facts,
    ...(privateRead && {
      classifyOutput: (_plan, stream) => [stream === "stdout" ? "public" : "private"],
    }),
    ...(testCase !== "checked" &&
      !privateRead &&
      !privateHead &&
      !grepFile &&
      !privateGrepTail && {
        classifyOutput: (plan) => (plan.effect === "read" ? ["public"] : ["private"]),
      }),
    spawn(file, args, options) {
      assert.equal(options.shell, false);
      dispatched.push(args.at(-1)!);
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
    {
      session,
      argumentPolicy: {
        classify: (_scope, source) => {
          if (source.toolId === "hostname") return "public";
          const first = source.kind === "pipeline" ? source.args[0] : source;
          if (first?.toolId !== "cat" || first.args.length !== 1) return "private";
          return ["literal-directory", "absent-input"].some(
            (name) => first.args[0] === `${fixtures}/${name}`,
          )
            ? "public"
            : "private";
        },
        subscribe: () => () => {},
      },
    },
  );
  const diagnostic = createDiagnosticCatalog({ session, catalog, invokeTool: invoke });
  const pipelineRevision = diagnostic.describe(scope, "_pipeline")?.revision;
  assert.ok(pipelineRevision);
  const binding = { profileId: "pipeline", scope, threadId: "dialog", turnId: "turn" };
  const guard = { current: () => true, subscribe: () => () => {} };
  async function executePublic(
    callId: string,
    input: {
      toolId: string;
      revision: string;
      args: Record<string, unknown>;
    },
  ) {
    const result = await handleToolCall(
      diagnostic,
      binding,
      callId,
      { tool: "execute_tool", ...input },
      guard,
    );
    return JSON.parse(
      ("response" in result ? result.response : result).contentItems[0]!.text,
    ) as ActionReply;
  }
  if (testCase === "checked") {
    const other = session.openChat("Other chat");
    session.setServers(other, [target.id], session.snapshot().revision);
    const call = (toolId: string, args: readonly unknown[]) => ({
      toolId,
      revision: toolId === "_pipeline" ? pipelineRevision : revisions.get(toolId)!,
      args,
    });
    const input = ({ toolId, revision, args }: ReturnType<typeof call>) => ({
      toolId,
      revision,
      args: { target: target.alias, args },
    });
    const read = (name: string) => call("cat", [`${fixtures}/${name}`]);
    const head = (count: string) => call("head", ["-n", count]);
    const source = (name: string) => ({ _substitution: read(name) });
    const host = { _substitution: call("hostname", []) };
    const commands = [
      {
        name: "large",
        request: call("_pipeline", [call("cat", [`${fixtures}/input ' ;.env`]), head("10")]),
        command: `cat -- '${fixtures}/input '\\'' ;.env' 2>/dev/null | head '-n' '10' 2>/dev/null`,
        stdout: "match | > first\nmiss\nmatch | > third\n" + "match | > outside\n".repeat(7),
        code: 0,
      },
      {
        name: "missing-stage",
        request: call("_pipeline", [read("absent-input"), head("1")]),
        command: `cat -- '${fixtures}/absent-input' 2>/dev/null | head '-n' '1' 2>/dev/null`,
        stdout: "",
        code: 0,
      },
      {
        name: "literal-substitution",
        request: call("cat", [
          {
            _concat: [
              `${fixtures}/prefix-`,
              { _substitution: call("_pipeline", [read("literal-directory"), head("1")]) },
              { _raw: "-suffix" },
            ],
          },
        ]),
        command: `cat -- '${fixtures}/prefix-'"$(cat -- '${fixtures}/literal-directory' 2>/dev/null | head '-n' '1' 2>/dev/null)"'-suffix' 2>/dev/null`,
        stdout: "literal path matched\n",
        code: 0,
      },
      {
        name: "missing-source",
        request: call("grep", ["-F", source("absent-input"), `${fixtures}/literal-directory`]),
        command: `grep '-F' -- "$(cat -- '${fixtures}/absent-input' 2>/dev/null)" '${fixtures}/literal-directory' 2>/dev/null`,
        stdout: "a b* ' ;\n",
        code: 0,
      },
      {
        name: "no-match",
        request: call("grep", ["-F", "missing marker", `${fixtures}/literal-directory`]),
        command: `exec grep '-F' -- 'missing marker' '${fixtures}/literal-directory'`,
        stdout: "",
        code: 1,
      },
    ];
    for (const { name, request, command, stdout, code } of commands) {
      const before = dispatched.length;
      const result = await executePublic(name, input(request));
      assert.equal(dispatched.length, before + 1);
      assert.equal(result.status, "ok", JSON.stringify(result));
      assert.equal(result.output?.code, code);
      assert.equal(result.output?.stdout?.value ?? "", stdout);
      assert.equal(dispatched.at(-1), command);
      const journal = (chatId: string): TerminalPage | undefined =>
        session.terminal.read({
          sessionId: scope.sessionId,
          chatId,
          serverId: target.id,
          operationId: null,
          after: 0,
        });
      const entries = journal(chat)?.entries ?? [];
      const sent = entries.findLast(({ event }) => event.kind === "sent");
      assert.ok(sent?.event.kind === "sent" && sent.event.dispatch.kind === "ssh");
      assert.equal(sent.event.dispatch.command, dispatched.at(-1));
      assert.equal(journal(other)?.entries.length ?? 0, 0);
      const stream = (name: TerminalStream): string =>
        entries
          .filter(({ operation }) => operation.id === sent.operation.id)
          .map(({ event }) => (event.kind === "output" && event.stream === name ? event.text : ""))
          .join("");
      assert.equal(stream("stdout"), stdout);
      assert.equal(stream("stderr"), "");
    }
    for (const [name, request, code, reason] of [
      [
        "private",
        call("grep", ["-F", source("secret-input"), log]),
        "INVALID",
        /process arguments/,
      ],
      [
        "environment",
        call("grep", ["-F", { _substitution: call("printenv", ["SECRET"]) }, log]),
        "INVALID",
        /Environment values are forbidden/,
      ],
      ["raw-mask", call("cat", [{ _raw: `${fixtures}/*.log` }]), "INVALID", /no shell masks/],
      [
        "sort",
        call("_pipeline", [read("literal-directory"), call("sort", ["-u"])]),
        "INVALID",
        /temporary files/,
      ],
      ["pid", call("ps", ["-p", host]), "INVALID", /invalid value for -p/],
      ["raw-source", call("grep", ["-F", { _substitution: "hostname" }, log]), "INVALID"],
      [
        "free-command-source",
        call("grep", ["-F", { _substitution: call("ssh-exec", []) }, log]),
        "UNAVAILABLE",
      ],
      [
        "stale-pipeline",
        { ...call("_pipeline", [read("literal-directory"), head("1")]), revision: "1" },
        "STALE",
      ],
      [
        "stale-source",
        call("grep", [
          "-F",
          { _substitution: { ...read("literal-directory"), revision: "1" } },
          log,
        ]),
        "STALE",
      ],
    ] as const) {
      const denied = await executePublic(name, input(request));
      if (name !== "stale-pipeline") assert.equal(denied.status, "denied", name);
      assert.equal(denied.code, code, name);
      if (reason) assert.match(JSON.stringify(denied), reason);
    }
    assert.equal(dispatched.length, commands.length);
    assert.equal((await audit.entries({})).length, commands.length);
    return;
  }
  const stage = (toolId: string) => ({ toolId, revision: revisions.get(toolId)! });
  const path = privateRead || privateGrepTail ? `${fixtures}/pipeline-one` : log;
  const stages = privateHead
    ? [
        { ...stage("cat"), args: [`${fixtures}/input ' ;.env`] },
        { ...stage("head"), args: ["-n", "10"] },
      ]
    : testCase === "read"
      ? [
          { ...stage("cat"), args: [`${fixtures}/input ' ;.env`] },
          { ...stage("head"), args: ["-n", "3"] },
          { ...stage("grep"), args: ["-F", "match | >"] },
        ]
      : [
          { ...stage("cat"), args: [path] },
          { ...stage("grep"), args: ["-F", privateRead || privateGrepTail ? "one" : " 502 "] },
          { ...stage("tail"), args: ["-n", "1"] },
        ];
  const key = {
    profileId: "pipeline",
    sessionId: scope.sessionId,
    chatId: chat,
    dialogId: "dialog",
    turnId: "turn",
    callId: testCase,
  };
  const call = grepFile
    ? {
        key,
        ...stage("grep"),
        args: { target: target.alias, args: ["-F", "one", `${fixtures}/pipeline-one`] },
      }
    : {
        key,
        toolId: "_pipeline",
        revision: pipelineRevision,
        args: {
          target: target.alias,
          args: stages,
        },
      };
  async function executeSdk(owner: Scope) {
    const capabilities = ["pipeline", "files"] as const;
    const tool = { id: "fixture", revision: "1", input: {}, capabilities };
    const access = { revision: {}, capabilities };
    const sdk = createSdk({
      session,
      catalog,
      results,
      invokeTool: invoke,
      forms: {
        binding: () => undefined,
        publish: () => assert.fail("Unexpected form"),
        dismiss: () => {},
        maxPending: 1,
        timeoutMs: 100,
        now: Date.now,
      },
      maxCalls: stages.length + 2,
      maxDepth: 1,
      access: () => access,
      authorize: (candidate) => candidate === owner,
      describe: (_owner, id) => (id === tool.id ? tool : undefined),
      onChange: (_owner, notify) => session.onChange(notify),
      run: () => assert.fail("Unexpected program"),
      showTable: () => assert.fail("Unexpected table"),
    });
    const ctx = sdk.begin(owner, key, tool.id, tool.revision);
    assert.ok(ctx);
    try {
      const revision = await sdk.handleSdk(ctx, { op: "commandRevision", toolId: "_pipeline" });
      assert.ok(revision.ok && revision.revision);
      const args = [];
      for (const stage of stages) {
        const snapshot = await sdk.handleSdk(ctx, { op: "commandRevision", toolId: stage.toolId });
        assert.ok(snapshot.ok && snapshot.revision);
        args.push({ toolId: stage.toolId, args: stage.args, revision: snapshot.revision });
      }
      const [first] = args;
      assert.ok(first);
      assert.deepEqual(
        await sdk.handleSdk(ctx, {
          op: "ssh",
          toolId: first.toolId,
          revision: first.revision,
          args: { target: target.alias, args: first.args },
        }),
        { ok: false, code: "DENIED" },
      );
      return await sdk.handleSdk(ctx, {
        op: "runPipeline",
        revision: revision.revision,
        args: { target: target.alias, args },
      });
    } finally {
      sdk.end(ctx);
    }
  }
  const reply = privateRead ? await executeSdk(scope) : await executePublic(testCase, call);
  assert.ok("status" in reply);
  assert.equal(reply.status, privateRead ? "withheld" : "ok");
  assert.equal(dispatched.length, 1);
  const entries = await audit.entries({});
  assert.equal(entries.length, dispatched.length);
  assert.equal(JSON.stringify([reply, entries]).includes("PRIVATE_INTERMEDIATE"), false);
  assert.notEqual(reply.status, "denied");
  if (reply.status === "withheld") {
    assert.deepEqual(reply, { ok: true, status: "withheld" });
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
    assert.equal(values.stderr, "");
    assert.equal(values.stdout, "one\n");
    return;
  }
  const output = "output" in reply ? reply.output : undefined;
  if (grepFile) {
    assert.equal(output?.stdout?.value, "one earlier\none\n");
    assert.equal(output?.code, 0);
    assert.equal(entries[0]?.stdout, undefined);
  } else if (privateHead || privateGrepTail) {
    assert.equal(
      output?.stdout?.value,
      privateHead
        ? "match | > first\nmiss\nmatch | > third\n" + "match | > outside\n".repeat(7)
        : "one\n",
    );
    assert.equal(output?.stderr, undefined);
    assert.equal(output?.truncated, undefined);
    assert.equal(entries[0]?.stdout, undefined);
    assert.equal(entries[0]?.stderr, undefined);
    assert.equal(operatorIds.length, 0);
  } else if (testCase === "read") {
    assert.equal(output?.stdout?.value, "match | > first\nmatch | > third\n");
    assert.equal(output?.stderr, undefined);
    assert.equal(output?.code, 0);
    const entry = entries[0];
    assert.ok(entry?.type === "SSH");
    assert.equal(entry.stdout, undefined);
    assert.equal(entry.stderr, undefined);
    assert.equal(entry.code, 0);
    assert.equal(entry.truncated, false);
    assert.deepEqual(
      await invoke(scope, {
        key,
        ...stage("cat"),
        revision: revisions.get("cat")!,
        args: { target: target.alias, args: [log] },
      }),
      { status: "denied", code: "ID_REUSED" },
    );
    assert.equal(dispatched.length, 1);
    assert.equal((await audit.entries({})).length, 1);
  } else if (testCase === "limited") {
    assert.equal(output?.stdout?.value, "G");
    assert.equal(output?.stderr, undefined);
    assert.equal(output?.truncated, true);
    assert.equal(entries[0]?.stdout, undefined);
    assert.equal(entries[0]?.stderr, undefined);
    assert.equal(entries[0]?.truncated, true);
  }
});
