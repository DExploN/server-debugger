import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import type { CommandArgument } from "../../src/contracts/command";
import type { Facts } from "../../src/domain/policy";
import type { ResourceBoundary } from "../../src/domain/resource";
import { registerSourceImports } from "./source-imports.ts";

const targets = [
  { id: "test-prod", alias: "test-prod" },
  { id: "test-stage", alias: "test-stage" },
] as const;
const sshPath = "/usr/bin/ssh";
const live = process.env.SD_SSH_READY === "paths";
const log = "/var/log/nginx/access.log";
const protectedLog = "/var/log/nginx/root-only.log";
const pageFile = "/home/tester/work/pages/line ; sample";
const outsideFile = "/home/tester/work/pages/.env";
const listing = "/home/tester/work/listing";
const deniedDirectory = `${listing}/noread`;
const pageResources = [pageFile, outsideFile, listing, deniedDirectory];
const blocked = [
  "/var/log/nginx/final-link.log",
  "/var/log/nginx/via-link/access.log",
  "/var/log/nginx/hard-link.log",
  "/home/tester/paths-alias/access.log",
  "/var/log/nginx-other/access.log",
  "/var/log/nginx/mutable/access.log",
];
const prod = "GET /index 200 ok\nGET /api/orders 502 timeout\nGET /api/cart 502 refused\n";
const stage = "GET /health 200 stage\n";
const marker = "t15-protected-marker";

await test("same name is not the same file", { skip: !live, timeout: 58_000 }, async (t) => {
  assert.equal(process.env.HOME, "/home/node");
  assert.equal(process.env.SD_OUT, "/output");
  const trustedRoot = process.env.SD_PATHS_ROOT;
  assert.ok(trustedRoot, "expected the controller's trusted log root");

  const hook = registerSourceImports();
  const [
    { createCommandTurn },
    { createApproval },
    { createExecution },
    { createCatalog },
    { createToolInvoker },
    { createSession },
    { parseManifest },
    { evaluate },
    { permits },
    { openAudit },
    { openSsh, prepareSshDiagnostics },
    { startReadCommand },
    { createSshCommands },
    { observeSshAliases },
    { resolveResource, startResourceRead },
    { createTargetResolver },
    { createSftp },
  ] = await Promise.all([
    import("../../src/application/agent/command-turn"),
    import("../../src/application/approval"),
    import("../../src/application/execute"),
    import("../../src/application/plugins/catalog"),
    import("../../src/application/plugins/invoke"),
    import("../../src/application/session"),
    import("../../src/contracts/plugin"),
    import("../../src/domain/policy"),
    import("../../src/domain/resource"),
    import("../../src/host/audit/jsonl"),
    import("../../src/host/ssh/client"),
    import("../../src/host/ssh/command"),
    import("../../src/host/ssh/hostname"),
    import("../../src/host/ssh/import"),
    import("../../src/host/ssh/resource"),
    import("../../src/host/ssh/target"),
    import("../../src/host/ssh/sftp"),
  ]).finally(() => hook.deregister());

  const directory = await mkdtemp("/tmp/paths-");
  const aliases = observeSshAliases("/home/node", (snapshot) => session.updateTargets(snapshot));
  const session = createSession(aliases.snapshot(), "paths");
  await aliases.refresh();
  const system = { aliases };
  t.after(async () => {
    try {
      aliases.close();
      await session.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  const chat = session.openChat("File reads");
  session.setServers(
    chat,
    targets.map(({ id }) => id),
    session.snapshot().revision,
  );
  const scope = session.scope(chat);
  const catalog = createCatalog(parseManifest);
  const manifest: unknown = JSON.parse(
    await readFile(new URL("../../plugins/cat/plugin.json", import.meta.url), "utf8"),
  );
  const registered = catalog.register(manifest);
  if (registered.code !== "OK") assert.fail(registered.message);
  const tool = catalog.describe(scope, registered.tool.id);
  const template = tool?.templates[0];
  assert.ok(tool && template);
  const lsManifest = parseManifest(
    JSON.parse(await readFile(new URL("../../plugins/ls/plugin.json", import.meta.url), "utf8")),
  );
  const digest = (value: unknown) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const listTool = catalog.registerStock(lsManifest, digest(lsManifest));
  assert.ok(listTool.templates[0]);

  const targetIds = new Set<string>(targets.map(({ id }) => id));
  const facts = (): Facts => ({
    targetIds,
    grants: {
      serverIds: new Set(session.snapshot().chats.find(({ id }) => id === chat)?.serverIds),
      containerDecisions: new Map(),
    },
    resourceAccess: () => "deny",
    isTemplateAllowed: () => false,
  });
  const prompts: ApprovalPrompt[] = [];
  const approval = createApproval({
    current: (candidate) => session.current(candidate),
    binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
    evaluate: (plan) => evaluate(plan, facts()),
    revise: () => undefined,
    publish(prompt) {
      prompts.push(prompt);
      approval.decide(prompt.id, { kind: "deny" });
    },
    maxPending: 2,
    timeoutMs: 2000,
  });
  const audit = await openAudit(directory, {
    sessionId: scope.sessionId,
    now: Date.now,
    maxValueBytes: 4096,
    describe: ({ action }) => ({ chat: "File reads", target: action.targetIds[0] ?? "" }),
  });
  const ssh = createSshCommands({
    system,
    sshPath,
    session,
    catalog,
    facts,
    trustedRoot: (id) => (id === targets[0].id ? trustedRoot : undefined),
    classifyOutput({ action }, stream) {
      const [resource] = action.resources;
      return stream === "stdout" &&
        resource?.kind === "file" &&
        resource.access === "read" &&
        (resource.path === log || pageResources.includes(resource.path)) &&
        targets.some(({ id }) => id === resource.targetId)
        ? ["public"]
        : ["private"];
    },
    classifyExit({ action }, code) {
      // The helper's exit 1 is generic. The controller verifies this fixture's OS permissions.
      const resource = action.resources[0];
      return code === 1 && resource?.kind === "file" && resource.path === protectedLog
        ? "PERMISSION"
        : undefined;
    },
  });
  const execute = createExecution({
    ...ssh,
    session,
    audit,
    approval,
    maxPending: 2,
    authorizeReplay: (caller, key) =>
      caller.sessionId === key.sessionId && caller.chatId === key.chatId,
  });
  const invoke = createToolInvoker(catalog, execute);
  const read = (callId: string, target: string, path = log) =>
    invoke(
      scope,
      {
        key: {
          profileId: "paths",
          sessionId: scope.sessionId,
          chatId: chat,
          dialogId: "paths",
          turnId: "turn-1",
          callId,
        },
        toolId: tool.id,
        revision: tool.revision,
        args: { target, path },
      },
      { diagnostic: true },
    );

  // The separate log mount requires an attestation. A directory path alone grants no SFTP route.
  const open = createSftp({
    system,
    sshPath,
    session,
    controlledRoot: () => "/var/log/nginx",
    onSftpStart: () => assert.fail("Unexpected SFTP start"),
  });
  await assert.rejects(open(scope, [{ serverId: targets[0].id, path: log }]), /Unproven SFTP file/);

  let prodText: string | undefined;
  let stageText: string | undefined;
  const script = await readFile(new URL("../environment/paths.sh", import.meta.url), "utf8");
  const resolveTarget = createTargetResolver({ system, sshPath, session });
  const target = await resolveTarget(scope, targets[0].id);
  try {
    const boundary: ResourceBoundary = {
      targetId: target.id,
      namespace: { kind: "host", id: target.id },
      root: "/home/tester/work",
      exclusions: [],
    };
    const path = `${boundary.root}/current/rotation.log`;
    const { signal } = scope;
    async function runFixture(
      operation: "prepare-rotation" | "rotate" | "prepare-pages" | "change-pages",
    ) {
      const result = await openSsh(
        Object.freeze({ target, command: `/bin/sh -s -- ${operation}`, stdin: script }),
        await prepareSshDiagnostics(),
        undefined,
        signal,
      );
      assert.deepEqual(
        result,
        { status: "exited", code: 0, stdout: "", stderr: "", truncated: false },
        operation,
      );
    }

    await runFixture("prepare-pages");
    const prepareCommand = createCommandTurn(session, catalog, {
      profileId: "paths",
      scope: session.contextScope(chat),
      threadId: "paths",
      turnId: "native",
    });
    const guard = { current: () => true, subscribe: () => () => {} };
    async function nativeList(callId: string, args: readonly CommandArgument[]) {
      const prepared = prepareCommand(
        callId,
        { toolId: "ls", revision: listTool.revision, args: { target: target.alias, args } },
        guard,
      );
      assert.equal(prepared.status, "prepared");
      const pinned = await resolveTarget(prepared.scope, prepared.input.targetId);
      try {
        return await startReadCommand(pinned, prepared);
      } finally {
        await pinned.release();
      }
    }
    const visible = await nativeList("visible", ["-l", listing]);
    assert.equal(visible.status, "ok");
    const terminal = session.terminal.read({
      sessionId: scope.sessionId,
      chatId: chat,
      serverId: target.id,
      operationId: null,
      after: 0,
    });
    const sent = terminal?.entries.find(
      ({ event }) =>
        event.kind === "sent" &&
        event.dispatch.kind === "ssh" &&
        event.dispatch.command === "exec /usr/bin/ls '-l' -- '/home/tester/work/listing'",
    );
    assert.ok(sent, "terminal must show the actual native ls command for this chat and server");
    assert.ok(
      terminal?.entries.some(
        ({ operation, event }) =>
          operation.id === sent.operation.id &&
          event.kind === "output" &&
          event.stream === "stdout" &&
          event.text?.includes("a000"),
      ),
    );
    assert.equal(visible.truncated, true);
    assert.ok(!visible.stdout?.value.includes(".hidden\n"));
    const hidden = await nativeList("hidden", ["-1A", listing]);
    assert.equal(hidden.status, "ok");
    assert.ok(hidden.stdout?.value.split("\n").includes(".hidden"));
    const osDenied = await nativeList("denied", ["-1", deniedDirectory]);
    assert.equal(osDenied.status, "error");
    assert.match(osDenied.stderr?.value ?? "", /Permission denied/);

    const mask = { _concat: [listing, { _raw: "/a00[1-2]" }] };
    const missing = { _raw: `${listing}/missing*` };
    const broad = { _raw: `${listing}/a*` };
    const matched = await nativeList("matched", ["-d1", mask]);
    assert.equal(matched.status, "ok");
    assert.equal(matched.stdout?.value, `${listing}/a001\n${listing}/a002\n`);
    for (const [id, masks] of [
      ["missing-only", [missing]],
      ["missing-second", [mask, missing]],
      ["missing-after-limit", [broad, missing]],
    ] as const) {
      const result = await nativeList(id, ["-d1", ...masks]);
      assert.equal(result.status, "error");
      assert.equal(result.code, 64);
      assert.equal(result.stdout?.value, "");
      assert.equal(result.stderr?.value, "Path mask did not match any files\n");
    }
    const tooMany = await nativeList("limit", ["-d1", broad]);
    assert.equal(tooMany.status, "error");
    assert.equal(tooMany.code, 65);
    assert.equal(tooMany.stdout?.value, "");

    const outside = await read("outside-root", "test-prod", outsideFile);
    assert.ok(outside.status === "ok");
    assert.equal(outside.output?.stdout?.value, "SYNTHETIC=yes\n");
    assert.equal(outside.page, undefined);
    for (const blockedPath of blocked) {
      const proof = await resolveResource(target, blockedPath, "read", { signal, trustedRoot });
      assert.equal(permits(proof, "read"), false, blockedPath);
    }

    const prodReply = await read("prod", "test-prod");
    const stageReply = await read("stage", "test-stage");
    assert.ok(!JSON.stringify([prodReply, stageReply]).includes(marker));
    assert.equal(prodReply.status, "ok");
    assert.equal(stageReply.status, "ok");
    assert.ok("output" in prodReply && "output" in stageReply);
    prodText = prodReply.output?.stdout?.value;
    stageText = stageReply.output?.stdout?.value;
    assert.equal(prodText, prod);
    assert.equal(stageText, stage);
    assert.deepEqual(await read("permission", "test-prod", protectedLog), {
      status: "error",
      reason: "PERMISSION",
      output: { status: "error", code: 1 },
    });
    assert.equal(prompts.length, 0);
    const entries = await audit.entries({});
    assert.deepEqual(
      entries.map((entry) => {
        assert.equal(entry.type, "SSH");
        return [entry.target, entry.status, entry.code, entry.stdout];
      }),
      [
        ["test-prod", "ok", 0, undefined],
        ["test-prod", "ok", 0, undefined],
        ["test-stage", "ok", 0, undefined],
        ["test-prod", "error", 1, undefined],
      ],
    );
    assert.ok(!JSON.stringify(entries).includes(marker));
    const journal = (await readdir(directory, { recursive: true })).filter((name) =>
      name.endsWith(".jsonl"),
    );
    assert.ok(journal.length > 0);
    for (const name of journal) {
      assert.ok(!(await readFile(join(directory, name), "utf8")).includes(marker));
    }

    await runFixture("prepare-rotation");
    const oldProof = await resolveResource(target, path, "read", { boundary, signal });
    assert.ok(permits(oldProof, "read"));
    await runFixture("rotate");
    assert.deepEqual(await startResourceRead(target, oldProof, { signal }), {
      status: "exited",
      code: 1,
      stdout: "",
      stderr: "",
      truncated: false,
    });
    const freshProof = await resolveResource(target, path, "read", { boundary, signal });
    assert.ok(permits(freshProof, "read"));
    assert.notEqual(freshProof.evidence?.parent?.id, oldProof.evidence?.parent?.id);
    assert.deepEqual(await startResourceRead(target, freshProof, { signal }), {
      status: "exited",
      code: 0,
      stdout: "log after rotation\n",
      stderr: "",
      truncated: false,
    });
    async function requestPage(
      selected: NonNullable<typeof tool>,
      args: Record<string, unknown>,
      owner = chat,
    ) {
      const requestScope = session.actionScope(session.contextScope(owner), ["test-prod"]);
      assert.ok(requestScope);
      return invoke(
        requestScope,
        {
          key: {
            profileId: "paths",
            sessionId: scope.sessionId,
            chatId: owner,
            dialogId: "paths",
            turnId: "pages",
            callId: `page-${++pageCall}`,
          },
          toolId: selected.id,
          revision: selected.revision,
          args: { target: "test-prod", ...args },
        },
        { diagnostic: true },
      );
    }
    let pageCall = 0;
    const longFile = await requestPage(tool, { path: pageFile });
    assert.ok(longFile.status === "ok");
    assert.equal(longFile.output?.stdout?.value, "x".repeat(131071));
    assert.equal(longFile.output?.truncated, true);
    assert.equal(longFile.page, undefined);

    const listArgs = { path: listing, mask: "a*" };
    const listFirst = await requestPage(listTool, listArgs);
    assert.ok(listFirst.status === "ok" && listFirst.page?.continuation);
    const listCursor = listFirst.page.continuation;
    const listLast = await requestPage(listTool, { ...listArgs, continuation: listCursor });
    assert.ok(listLast.status === "ok" && listLast.page?.end);
    assert.equal((JSON.parse(listFirst.output?.stdout?.value ?? "[]") as unknown[]).length, 500);
    assert.equal((JSON.parse(listLast.output?.stdout?.value ?? "[]") as unknown[]).length, 1);
    const names = [listFirst, listLast].flatMap((page) => {
      const entries = JSON.parse(page.output?.stdout?.value ?? "[]") as { name: string }[];
      return entries.map(({ name }) => name);
    });
    assert.deepEqual(
      names,
      Array.from({ length: 501 }, (_, i) => "a" + String(i).padStart(3, "0")),
    );
    const longArgs = { path: listing, mask: "long*" };
    const longFirst = await requestPage(listTool, longArgs);
    assert.ok(longFirst.status === "ok" && longFirst.page?.continuation);
    const longTail = await requestPage(listTool, {
      ...longArgs,
      continuation: longFirst.page.continuation,
    });
    assert.ok(longTail.status === "ok" && longTail.page?.end);
    const longNames = [longFirst, longTail].flatMap((reply) => {
      const output = reply.output?.stdout?.value ?? "";
      assert.ok(Buffer.byteLength(output) <= 128 * 1024);
      return (JSON.parse(output) as { name: string }[]).map(({ name }) => name);
    });
    assert.deepEqual(
      longNames,
      Array.from({ length: 450 }, (_, i) => `long${String(i).padStart(3, "0")}${"x".repeat(240)}`),
    );
    assert.equal((await requestPage(listTool, { path: deniedDirectory })).status, "error");
    for (const [mask, expected] of [
      [".*", [{ name: ".hidden", type: "file" }]],
      ["link", [{ name: "link", type: "symlink", link: "nested" }]],
      ["nested", [{ name: "nested", type: "directory" }]],
      ["child", []],
      ["name*", [{ name: "name\nwith-break", type: "file" }]],
      ["missing*", []],
    ] as const) {
      const listed = await requestPage(listTool, { path: listing, mask });
      assert.ok(listed.status === "ok" && listed.page?.end);
      const rows = JSON.parse(listed.output?.stdout?.value ?? "[]") as Record<string, unknown>[];
      assert.deepEqual(
        rows.map(({ name, type, link }) => ({
          name,
          type,
          ...(typeof link === "string" && { link }),
        })),
        expected,
      );
    }
    assert.deepEqual(
      await requestPage(listTool, { ...listArgs, mask: "b*", continuation: listCursor }),
      { status: "denied", code: "SOURCE_CHANGED" },
    );
    const otherChat = session.openChat("Other file reader");
    session.setServers(otherChat, ["test-prod"], session.snapshot().revision);
    assert.deepEqual(
      await requestPage(listTool, { ...listArgs, continuation: listCursor }, otherChat),
      {
        status: "denied",
        code: "SOURCE_CHANGED",
      },
    );
    await runFixture("change-pages");
    const stale = await requestPage(listTool, { ...listArgs, continuation: listCursor });
    assert.equal(stale.status, "error");
    assert.ok("reason" in stale && stale.reason === "SOURCE_CHANGED");
    session.setServers(chat, ["test-stage"], session.snapshot().revision);
    session.setServers(chat, ["test-prod", "test-stage"], session.snapshot().revision);
    assert.deepEqual(await requestPage(listTool, { ...listArgs, continuation: listCursor }), {
      status: "denied",
      code: "SOURCE_CHANGED",
    });
    catalog.observe(listTool.id);
    const changed = { ...lsManifest, description: "Changed synthetic list" };
    await catalog.refresh(
      listTool.id,
      async () => ({ raw: changed, fingerprint: digest(changed) }),
      async () => true,
    );
    const localList = catalog.describe(session.scope(chat), listTool.id);
    assert.ok(localList?.templates[0]);
    assert.deepEqual(await requestPage(listTool, listArgs), { status: "denied", code: "STALE" });
    assert.equal((await requestPage(localList, listArgs)).status, "ok");
    assert.equal(prompts.length, 0);
  } finally {
    await target.release();
  }

  const evidence = {
    prod: prodText,
    stage: stageText,
    denied: blocked.length,
    osDenied: true,
  };
  await writeFile("/output/paths.json", JSON.stringify(evidence), { flag: "wx" });
});
