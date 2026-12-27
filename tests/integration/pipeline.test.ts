import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { test } from "node:test";
import type { Session } from "../../src/application/session";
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
    { createCommandTurn },
    { createTargetResolver },
    { startReadCommand },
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
    import("../../src/application/agent/command-turn"),
    import("../../src/host/ssh/target"),
    import("../../src/host/ssh/command"),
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
  if (testCase === "checked") tools.push("ls", "hostname", "ps", "printenv");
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
  if (testCase === "checked") {
    const context = session.contextScope(chat);
    const other = session.openChat("Other chat");
    session.setServers(other, [target.id], session.snapshot().revision);
    const pinned = await createTargetResolver({
      system: { aliases },
      sshPath: "/usr/bin/ssh",
      session,
    })(scope, target.id);
    t.after(() => pinned.release());
    const prepare = createCommandTurn(
      session,
      catalog,
      { profileId: "pipeline", scope: context, threadId: "checked", turnId: "turn" },
      {
        classify: (_scope, source) => {
          if (source.toolId === "hostname") return "public";
          const first = source.kind === "pipeline" ? source.args[0] : source;
          if (first?.toolId !== "cat" || first.args.length !== 1) return "private";
          if (first.args[0] === `${fixtures}/secret-pid`) return "secret";
          return ["literal-directory", "valid-pid", "nul-pid", "oversized-pid", "absent-pid"].some(
            (name) => first.args[0] === `${fixtures}/${name}`,
          )
            ? "public"
            : "private";
        },
        subscribe: () => () => {},
      },
    );
    const guard = { current: () => true, subscribe: () => () => {} };
    const call = (toolId: string, args: readonly unknown[]) => ({
      toolId,
      revision: toolId === "_pipeline" ? "1" : revisions.get(toolId),
      args,
    });
    const input = ({ toolId, revision, args }: ReturnType<typeof call>) => ({
      toolId,
      revision,
      args: { target: target.alias, args },
    });
    const read = (name: string) => call("cat", [`${fixtures}/${name}`]);
    const pid = (name: string, headArgs = ["-n", "1"]) =>
      call("ps", [
        "-p",
        { _substitution: call("_pipeline", [read(name), call("head", headArgs)]) },
        "-o",
        "pid",
        "--no-headers",
      ]);
    const pattern = "user_id=[0-9]\\+";
    const commands = [
      {
        name: "listing",
        request: call("_pipeline", [call("ls", ["-lat", fixtures]), call("head", ["-n", "2"])]),
        stdout: /^total \d+\n[^\n]+\n$/,
        stderr: /pipeline call1 end 0 ls=0 head=0\n/,
      },
      {
        name: "hostname-mask",
        request: call("grep", [
          "-o",
          pattern,
          {
            _concat: [`${fixtures}/`, { _substitution: call("hostname", []) }, { _raw: "/*.log" }],
          },
        ]),
        stdout: /^user_id=123\n$/,
      },
      {
        name: "no-match",
        request: call("grep", [
          "-F",
          { _substitution: call("hostname", []) },
          `${fixtures}/literal-directory`,
        ]),
        stdout: /^$/,
        code: 1,
        stderr: /Starting grep\nchecked exit=1\n/,
      },
      {
        name: "literal-mask",
        request: call("grep", [
          "-o",
          pattern,
          {
            _concat: [
              `${fixtures}/`,
              { _substitution: read("literal-directory") },
              { _raw: "/*.log" },
            ],
          },
        ]),
        stdout: /^user_id=234\n$/,
      },
      {
        name: "pid",
        request: pid("valid-pid"),
        stdout: /^\s*1\n$/,
        stderr: /pipeline call2 end 0 cat=0 head=0\nStarting ps\n/,
      },
      {
        name: "missing",
        request: pid("absent-pid"),
        stderr: /pipeline call2 end 1 cat=1\nSubstitution source failed \(1\); consumer skipped/,
      },
      {
        name: "nul",
        request: pid("nul-pid"),
        stderr: /Substitution source contains an invalid byte; consumer skipped/,
      },
      {
        name: "oversized",
        request: pid("oversized-pid", ["-c", "4097"]),
        stderr: /Substitution source output exceeded its limit; consumer skipped/,
      },
    ];
    for (const { name, request, stdout, stderr, code } of commands) {
      const prepared = prepare(name, input(request), guard);
      assert.equal(prepared.status, "prepared", JSON.stringify(prepared));
      const dispatched: string[] = [];
      const result = await startReadCommand(pinned, prepared, {
        spawn(file, args, options) {
          dispatched.push(args.at(-1)!);
          return spawn(file, [...args], options);
        },
      });
      assert.equal(dispatched.length, 1);
      assert.equal(result.status, stdout ? "ok" : "error", JSON.stringify(result));
      if (code !== undefined) assert.equal(result.code, code);
      if (stdout) {
        assert.match(result.stdout?.value ?? "", stdout);
        assert.deepEqual(result.stdout?.sources, ["private"]);
      } else {
        assert.equal(result.stdout, undefined);
      }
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
      assert.equal(sent.event.dispatch.command, dispatched[0]);
      assert.equal(journal(other)?.entries.length ?? 0, 0);
      const stream = (name: TerminalStream): string =>
        entries
          .filter(({ operation }) => operation.id === sent.operation.id)
          .map(({ event }) => (event.kind === "output" && event.stream === name ? event.text : ""))
          .join("");
      if (stdout) assert.match(stream("stdout"), stdout);
      if (stderr) assert.match(stream("stderr"), stderr);
      if (!stdout) {
        assert.equal(stream("stdout"), "");
        assert.doesNotMatch(stream("stderr"), /Starting ps/);
        if (name === "missing") assert.doesNotMatch(stream("stderr"), /head=/);
      }
    }
    assert.match(
      JSON.stringify(prepare("private", input(pid("secret-pid")), guard)),
      /process arguments/,
    );
    const environment = call("grep", ["-F", { _substitution: call("printenv", ["SECRET"]) }, log]);
    assert.match(
      JSON.stringify(prepare("environment", input(environment), guard)),
      /Environment values are forbidden/,
    );
    return;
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
  let starts = 0;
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
  const sortLines = testCase === "sort-lines";
  assert.ok(
    privateRead ||
      privateHead ||
      privateGrepTail ||
      grepFile ||
      sortLines ||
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
    ...(!privateHead &&
      !grepFile &&
      !sortLines &&
      !privateGrepTail && {
        classifyOutput: (plan) =>
          plan.effect === "read" && !privateRead ? ["public"] : ["private"],
      }),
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
  const stage = (toolId: string) => ({ toolId, revision: revisions.get(toolId)! });
  const path = privateRead || privateGrepTail ? `${fixtures}/pipeline-one` : log;
  const stages = privateHead
    ? [
        { ...stage("cat"), path: `${fixtures}/input ' ;.env` },
        { ...stage("head"), lines: 10 },
      ]
    : testCase === "read"
      ? [
          { ...stage("cat"), path: `${fixtures}/input ' ;.env` },
          { ...stage("head"), lines: 3 },
          { ...stage("grep"), pattern: "match | >" },
        ]
      : [
          { ...stage("cat"), path },
          { ...stage("grep"), pattern: privateRead || privateGrepTail ? "one" : " 502 " },
          { ...stage("tail"), lines: 1 },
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
        args: { target: target.alias, path: `${fixtures}/pipeline-one`, pattern: "one" },
      }
    : {
        key,
        toolId: "pipeline",
        revision: "2",
        args: {
          target: target.alias,
          stages: sortLines
            ? [
                { ...stage("cat"), path: `${fixtures}/pipeline-sort` },
                { ...stage("grep"), pattern: "CRITICAL" },
                { ...stage("sort"), reverse: true, unique: true },
                { ...stage("head"), lines: 2 },
              ]
            : stages,
        },
      };
  const diagnostic = createDiagnosticCatalog({ session, catalog, invokeTool: invoke });
  const input = { tool: "execute_tool" as const, ...call };
  const owner = diagnostic.actionScope?.(session.contextScope(chat), input);
  assert.equal(owner, scope);
  assert.ok(diagnostic.search(scope, "pipeline").some(({ id }) => id === "pipeline"));
  assert.equal(diagnostic.describe(scope, "pipeline")?.revision, "2");
  const reply = privateRead
    ? await invoke(scope, call)
    : await diagnostic.invokeTool(scope, call, {});
  assert.equal(reply.status, privateRead ? "withheld" : "ok");
  assert.equal(starts, 1);
  const entries = await audit.entries({});
  assert.equal(entries.length, starts);
  assert.equal(JSON.stringify([reply, entries]).includes("PRIVATE_INTERMEDIATE"), false);
  assert.notEqual(reply.status, "denied");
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
  if (grepFile) {
    assert.equal(output?.stdout?.value, "one earlier\none\n");
    assert.equal(output?.code, 0);
    assert.equal(entries[0]?.stdout, undefined);
  } else if (sortLines) {
    assert.equal(output?.stdout?.value, "3 CRITICAL third\n2 CRITICAL second\n");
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
    assert.match(output?.stderr?.value ?? "", /^cat=(0|141) head=0 grep=0$/);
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
    assert.equal(entries[0]?.stdout, undefined);
    assert.equal(entries[0]?.stderr, undefined);
    assert.equal(entries[0]?.truncated, true);
  }
});
