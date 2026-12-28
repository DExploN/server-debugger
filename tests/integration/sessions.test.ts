import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { registerSourceImports } from "./source-imports.ts";

const hook = registerSourceImports();
const [
  { initiate, journalFiles, logSearch, stageProbe, probeFile, readSessionFixture, stderrCommand },
  { leakSites },
] = await Promise.all([import("../fixtures/initiator"), import("../fixtures/leaks")]).finally(() =>
  hook.deregister(),
);

const marker = readSessionFixture();
const proceed = { kind: "allow" } as const;
const privateStderr = `${marker}-private-stderr`;
async function open(t: TestContext) {
  const profile = await mkdtemp("/home/node/sd-sessions-");
  const core = await initiate(profile, randomUUID());
  t.after(async () => {
    await core.session.close();
    await rm(profile, { recursive: true, force: true });
  });
  return { ...core, profile };
}

await test("one chronology and no cross-chat access", { timeout: 58_000 }, async (t) => {
  const core = await open(t);
  const { approval, audit, operator, starts } = core;
  const allow = () => operator.answer(approval.decide, proceed);
  const a = core.chat("A", "server-1", "server-2");
  const b = core.chat("B", "server-2");
  const command = core.ssh(a, "search", logSearch);
  await allow();
  const sshReply = await command;
  assert.equal(sshReply.status, "ok");
  assert.ok("output" in sshReply);
  assert.equal(sshReply.output?.code, 0);
  assert.equal(
    sshReply.output?.stdout?.value,
    "GET /api/orders 502 timeout\nGET /api/cart 502 refused\n",
  );
  const stage = core.ssh(b, "stage-probe", stageProbe, "test-stage");
  await allow();
  const stageReply = await stage;
  assert.equal(stageReply.status === "ok" && stageReply.output?.stdout?.value, "stage");
  const read = core.agent(a, "ssh-exec", "file-marker", {
    target: "test-prod",
    command: probeFile,
    purpose: "Check fixture output",
    details: probeFile,
  });
  await allow();
  const markerReply = await read;
  assert.equal(markerReply.status === "ok" && markerReply.output?.stdout?.value, `${marker}\n`);
  const rows = await audit.entries({});
  assert.deepEqual(
    rows.map(({ seq, chatId, type }) => [seq, chatId, type]),
    [
      [1, a.chatId, "SSH"],
      [2, b.chatId, "SSH"],
      [3, a.chatId, "SSH"],
    ],
  );
  const beforeDenied = { ...starts };
  assert.equal((await core.ssh(b, "foreign-target", probeFile)).status, "denied");
  assert.deepEqual(starts, beforeDenied);

  const parts = await Promise.all([
    audit.entries({ chatId: a.chatId, serverId: "server-1" }),
    audit.entries({ chatId: b.chatId, serverId: "server-2" }),
  ]);
  assert.deepEqual(
    parts.flat().sort((x, y) => x.seq - y.seq),
    rows,
  );
  const secretStderr = core.invoke(
    a,
    core.call(a, "ssh-exec", "secret-stderr", {
      target: "test-prod",
      command: stderrCommand,
      purpose: "Check fixture output",
      details: stderrCommand,
    }),
  );
  await allow();
  const stderr = await secretStderr;
  assert.equal(stderr.status, "error");
  const errorEntry = (await audit.entries({})).at(-1);
  assert.equal(errorEntry?.status, "error");
  assert.equal(errorEntry?.stderr, undefined);
  const continuationMarker = `${marker}-diagnostic`;
  const approvedText = `IFS= read -r value; printf '%s' "$value"; printf '%s' '${continuationMarker}' >&2; exit 7`;
  const diagnosticArgs = {
    target: "test-prod",
    command: approvedText,
    purpose: "Check fixture output",
    details: approvedText,
    stdin: `${continuationMarker}\n`,
  };
  const diagnostic = core.agent(a, "ssh-exec", "diagnostic", diagnosticArgs);
  const completedDiagnostic = core.call(a, "ssh-exec", "diagnostic", diagnosticArgs);
  const genericDuplicate = core.invoke(a, completedDiagnostic);
  const nestedDuplicate = core.invoke(a, completedDiagnostic, true);
  await allow();
  const diagnosticReply = await diagnostic;
  assert.equal(diagnosticReply.status, "error");
  assert.ok("output" in diagnosticReply);
  assert.equal(diagnosticReply.output?.code, 7);
  assert.equal(diagnosticReply.output?.stdout?.value, continuationMarker);
  assert.equal(diagnosticReply.output?.stderr?.value, continuationMarker);
  assert.deepEqual(await genericDuplicate, { status: "error" });
  assert.deepEqual(await nestedDuplicate, { status: "error" });
  const diagnosticRow = (await audit.entries({})).at(-1);
  assert.ok(diagnosticRow?.type === "SSH");
  const address = {
    sessionId: a.sessionId,
    chatId: a.chatId,
    serverId: "server-1",
    after: 0,
    operationId: null,
  };
  const visible = core.session.terminal.read(address)?.entries ?? [];
  const sent = visible.findLast(({ event }) => event.kind === "sent");
  assert.ok(sent?.event.kind === "sent" && sent.event.dispatch.kind === "ssh");
  assert.equal(sent.event.dispatch.command, approvedText);
  const output = visible.find(
    ({ operation, event }) =>
      operation.id === sent.operation.id && event.kind === "output" && event.stream === "stdout",
  );
  assert.equal(output?.event.kind === "output" && output.event.text, continuationMarker);
  assert.equal(core.session.terminal.read({ ...address, chatId: b.chatId }), undefined);

  const large = core.agent(a, "ssh-exec", "large", {
    target: "test-prod",
    purpose: "Generate large fixture output",
    details: "head limits the data and tr replaces NUL with x",
    command: "/usr/bin/head -c 131073 /dev/zero | /usr/bin/tr '\\000' x",
  });
  await allow();
  const largeReply = await large;
  assert.ok(largeReply.status === "ok" && largeReply.output?.truncated);
  assert.equal(largeReply.output.stdout?.value, "x".repeat(128 * 1024));

  const rawJournal = await journalFiles(core.profile);
  assert.deepEqual(leakSites({ rawJournal }, [continuationMarker]), []);
  const context = core.session.contextScope(a.chatId);
  const onlyB = core.session.actionScope(context, ["test-stage"]);
  const both = core.session.actionScope(context, ["test-prod", "test-stage"]);
  assert.ok(onlyB && both);
  const waiting = core.ssh(both, "selected-pair", "printf pair");
  const stale = await operator.prompt();
  const beforeRevocation = { ...starts };
  core.session.setServers(a.chatId, ["server-2"]);
  assert.equal((await waiting).status, "denied");
  assert.deepEqual(starts, beforeRevocation);
  assert.throws(() => approval.decide(stale.id, proceed));
  const surviving = core.ssh(onlyB, "surviving-target", "printf stage", "test-stage");
  await allow();
  assert.equal((await surviving).status, "ok");
  core.session.setServers(a.chatId, ["server-1", "server-2"]);
  assert.equal(core.session.current(both), false);
  assert.equal(core.session.current(onlyB), true);
  await core.session.closeChat(a.chatId);
  assert.equal(core.session.terminal.read(address), undefined);
  await core.session.close();
  const reopened = await initiate(core.profile, diagnosticRow.session);
  try {
    const rows = await reopened.audit.entries({});
    const restored = rows.find(
      ({ session, seq }) => session === diagnosticRow.session && seq === diagnosticRow.seq,
    );
    assert.equal(restored?.status, "error");
    assert.equal(restored?.type === "SSH" && restored.code, 7);
    assert.equal(reopened.session.terminal.read(address), undefined);
    assert.deepEqual(leakSites({ rows }, [continuationMarker]), []);
  } finally {
    await reopened.session.close();
  }
  const restarted = await initiate(core.profile, randomUUID());
  try {
    assert.deepEqual(await restarted.audit.entries({}), []);
    assert.equal(restarted.session.terminal.read(address), undefined);
  } finally {
    await restarted.session.close();
  }
  const report = { status: "ok", chronology: rows.map(({ seq, type }) => [seq, type]) };
  assert.equal(Buffer.concat(core.remoteStderr).toString(), privateStderr);
  assert.deepEqual(
    leakSites(
      {
        protocol: core.protocol,
        stderr,
        rawJournal,
        report,
        prompts: operator.prompts,
      },
      [privateStderr],
    ),
    [],
  );
  await writeFile("/output/sessions.json", JSON.stringify(report));
});
