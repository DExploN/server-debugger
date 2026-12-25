import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import type { Facts } from "../../src/domain/policy";
import type { ResourceBoundary } from "../../src/domain/resource";

const targets = [
  { id: "test-prod", alias: "test-prod" },
  { id: "test-stage", alias: "test-stage" },
] as const;
const sshPath = "/usr/bin/ssh";
const live = process.env.SD_SSH_READY === "paths";
const log = "/var/log/nginx/access.log";
const protectedLog = "/var/log/nginx/root-only.log";
const pageFile = "/home/tester/work/pages/line ; sample";
const binaryFile = "/home/tester/work/pages/binary";
const listing = "/home/tester/work/listing";
const deniedDirectory = `${listing}/noread`;
const pageResources = [pageFile, binaryFile, listing, deniedDirectory];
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

  // The integration runner uses node:test and application imports omit the extension.
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(
        /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier) ? `${specifier}.ts` : specifier,
        context,
      );
    },
  });
  const [
    { createApproval },
    { createExecution },
    { createCatalog },
    { createToolInvoker, readTemplate },
    { createSession },
    { parseManifest },
    { evaluate },
    { permits },
    { openAudit },
    { openSsh, prepareSshDiagnostics },
    { createSshCommands },
    { observeSshAliases },
    { resolveResource, startResourceRead },
    { createTargetResolver },
    { createSftp },
    { openTemplateGrants },
  ] = await Promise.all([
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
    import("../../src/host/ssh/hostname"),
    import("../../src/host/ssh/import"),
    import("../../src/host/ssh/resource"),
    import("../../src/host/ssh/target"),
    import("../../src/host/ssh/sftp"),
    import("../../src/host/storage/template-grants"),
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

  const grants = await openTemplateGrants(join(directory, "grants.json"));
  const review = grants.review({
    utilityId: tool.id,
    executable: template.executable,
    args: template.args,
    input: tool.input,
    description: tool.description,
    effect: "read",
  });
  grants.seed(readTemplate(listTool, listTool.templates[0]));
  const targetIds = new Set<string>(targets.map(({ id }) => id));
  const facts = (): Facts => ({
    targetIds,
    grants: {
      serverIds: new Set(session.snapshot().chats.find(({ id }) => id === chat)?.serverIds),
      containerDecisions: new Map(),
    },
    // Admit the fixture paths to exercise the SSH adapter's own filesystem checks.
    resourceAccess: (resource) =>
      resource.kind === "file" &&
      resource.access === "read" &&
      (resource.path === log ||
        (resource.targetId === "test-prod" &&
          (resource.path === protectedLog ||
            blocked.includes(resource.path) ||
            pageResources.includes(resource.path))))
        ? "allow"
        : "deny",
    isTemplateAllowed: (key) => grants.has(key),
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
  let excludeChild = false;
  const ssh = createSshCommands({
    system,
    sshPath,
    session,
    catalog,
    facts,
    trustedRoot: (id) => (id === targets[0].id ? trustedRoot : undefined),
    readBoundary(id, path) {
      if (!pageResources.includes(path)) return;
      return {
        targetId: id,
        namespace: { kind: "host", id },
        root: "/home/tester/work",
        exclusions: excludeChild ? [`${listing}/.hidden`] : [],
      };
    },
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
    invoke(scope, {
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
    });

  assert.deepEqual(await read("without-grant", "test-prod"), { status: "denied" });
  assert.deepEqual(await audit.entries({}), []);
  assert.equal(prompts.length, 1);
  assert.equal(grants.has(review.key), false);
  review.allowTemplate(review.key);

  // The separate log mount requires an attestation. A directory path alone grants no SFTP route.
  const open = createSftp({
    system,
    sshPath,
    session,
    controlledRoot: () => "/var/log/nginx",
    onSftpStart: () => assert.fail("Unexpected SFTP start"),
  });
  await assert.rejects(open(scope, [{ serverId: targets[0].id, path: log }]), /Unproven SFTP file/);

  const prodReply = await read("prod", "test-prod");
  const stageReply = await read("stage", "test-stage");
  assert.ok(!JSON.stringify([prodReply, stageReply]).includes(marker));
  assert.equal(prodReply.status, "ok");
  assert.equal(stageReply.status, "ok");
  assert.ok("output" in prodReply && "output" in stageReply);
  const prodText = prodReply.output?.stdout?.value;
  const stageText = stageReply.output?.stdout?.value;
  assert.equal(prodText, prod);
  assert.equal(stageText, stage);
  for (const [index, path] of blocked.entries()) {
    assert.deepEqual(
      await read(`blocked-${index}`, "test-prod", path),
      { status: "denied", code: "PREPARE_FAILED" },
      path,
    );
  }
  assert.deepEqual(await read("permission", "test-prod", protectedLog), {
    status: "error",
    reason: "PERMISSION",
    output: { status: "error", code: 1 },
  });
  assert.equal(prompts.length, 1);
  const entries = await audit.entries({});
  assert.deepEqual(
    entries.map((entry) => {
      assert.equal(entry.type, "SSH");
      return [entry.target, entry.status, entry.code, entry.stdout];
    }),
    [
      ["test-prod", "ok", 0, prod],
      ["test-stage", "ok", 0, stage],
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
    await runFixture("prepare-pages");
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
    const range = { path: pageFile, start_line: 2, end_line: 2 };
    const firstPage = await requestPage(tool, range);
    assert.ok(
      firstPage.status === "ok" && firstPage.page?.continuation,
      `first page: ${firstPage.status}`,
    );
    assert.equal(firstPage.page.format, "utf8");
    assert.equal(firstPage.output?.stdout?.value, "x".repeat(131071));
    const continuation = firstPage.page.continuation;
    const secondPage = await requestPage(tool, { ...range, continuation });
    assert.ok(secondPage.status === "ok" && secondPage.page?.end);
    assert.equal(secondPage.output?.stdout?.value, "λ\n");
    assert.deepEqual(await requestPage(tool, { ...range, end_line: 3, continuation }), {
      status: "denied",
      code: "SOURCE_CHANGED",
    });
    assert.deepEqual(await requestPage(tool, { ...range, end_line: 1 }), {
      status: "denied",
      code: "INVALID",
    });
    const binary = await requestPage(tool, { path: binaryFile });
    assert.ok(
      binary.status === "ok" && binary.page?.format === "base64" && binary.page.continuation,
    );
    assert.deepEqual(
      Buffer.from(binary.output?.stdout?.value ?? "", "base64"),
      Buffer.from("\0ÿ".repeat(65536), "latin1"),
    );
    const binaryTail = await requestPage(tool, {
      path: binaryFile,
      continuation: binary.page.continuation,
    });
    assert.ok(binaryTail.status === "ok" && binaryTail.page?.end);
    assert.equal(binaryTail.output?.stdout?.value, "Z");
    const otherChat = session.openChat("Other file reader");
    session.setServers(otherChat, ["test-prod"], session.snapshot().revision);
    assert.deepEqual(await requestPage(tool, { ...range, continuation }, otherChat), {
      status: "denied",
      code: "SOURCE_CHANGED",
    });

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
    excludeChild = true;
    assert.deepEqual(await requestPage(listTool, { path: listing }), {
      status: "denied",
      code: "PREPARE_FAILED",
    });
    excludeChild = false;
    await runFixture("change-pages");
    for (const reply of [
      await requestPage(tool, { ...range, continuation }),
      await requestPage(listTool, { ...listArgs, continuation: listCursor }),
    ]) {
      assert.equal(reply.status, "error");
      assert.ok("reason" in reply && reply.reason === "SOURCE_CHANGED");
    }
    session.setServers(chat, ["test-stage"], session.snapshot().revision);
    session.setServers(chat, ["test-prod", "test-stage"], session.snapshot().revision);
    assert.deepEqual(
      await requestPage(tool, {
        path: binaryFile,
        continuation: binary.page.continuation,
      }),
      { status: "denied", code: "SOURCE_CHANGED" },
    );
    assert.equal(prompts.length, 1);
    catalog.observe(listTool.id);
    const changed = { ...lsManifest, description: "Changed synthetic list" };
    await catalog.refresh(
      listTool.id,
      async () => ({ raw: changed, fingerprint: digest(changed) }),
      async () => true,
    );
    const localList = catalog.describe(session.scope(chat), listTool.id);
    assert.ok(localList?.templates[0]);
    assert.deepEqual(await requestPage(localList, listArgs), { status: "denied" });
    assert.equal(prompts.length, 2);
    const localGrant = grants.review(readTemplate(localList, localList.templates[0]));
    localGrant.allowTemplate(localGrant.key);
    assert.equal((await requestPage(localList, listArgs)).status, "ok");
    assert.equal(prompts.length, 2);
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
