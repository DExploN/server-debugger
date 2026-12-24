import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { test, type TestContext } from "node:test";
import type { Scope } from "../../src/application/session";

const source = new URL("../../src/", import.meta.url).href;
const fixtures = new URL("../fixtures/", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(
      (context.parentURL === import.meta.url ||
        context.parentURL?.startsWith(source) ||
        context.parentURL?.startsWith(fixtures)) &&
        /^\.\.?\//.test(specifier) &&
        (!/\.[a-z]+$/i.test(specifier) || specifier.endsWith(".js"))
        ? `${specifier.replace(/\.js$/, "")}.ts`
        : specifier,
      context,
    );
  },
});
const [
  {
    acceptanceFile,
    checkpoint,
    initiate,
    journalFiles,
    logSearch,
    nginxConfig,
    probeFile,
    readSessionFixture,
    stderrCommand,
  },
  { failJournalWrite },
  { leakSites },
  { readArchive },
] = await Promise.all([
  import("../fixtures/initiator"),
  import("../fixtures/audit-faults"),
  import("../fixtures/leaks"),
  import("../../src/host/audit/archive-format"),
]).finally(() => hook.deregister());

const marker = readSessionFixture();
const proceed = { kind: "allow" } as const;
const privateStderr = `${marker}-private-stderr`;
const append = (name: string, hold = false) => {
  const id = `${marker}-${name}`;
  const path = `/home/tester/work/${id}`;
  return hold
    ? `/home/tester/fixtures/append-wait.sh ${id} ${path}`
    : `printf '%s\\n' ${id} >> /home/tester/fixtures/.starts/${id}; printf '%s\\n' ${id} >> ${path}; sync -d ${path}`;
};

async function open(t: TestContext, options?: Parameters<typeof initiate>[2], directory?: string) {
  const profile = directory ?? (await mkdtemp("/home/node/sd-sessions-"));
  const core = await initiate(profile, randomUUID(), options);
  t.after(async () => {
    await core.session.close();
    if (!directory) await rm(profile, { recursive: true, force: true });
  });
  return { ...core, profile };
}

if (process.env.SD_SESSION_PROBE === "1") {
  await test("client reads its own marker with SSH and SFTP", { timeout: 20_000 }, async (t) => {
    const core = await open(t);
    const scope = core.chat("Isolation probe", "server-1");
    const allow = () => core.operator.answer(core.approval.decide, proceed);
    const file = core.ssh(scope, "file", probeFile);
    await allow();
    const reply = await file;
    assert.equal(reply.status, "ok");
    assert.equal(reply.status === "ok" && reply.output?.stdout?.value === `${marker}\n`, true);
    const download = core.download(scope, "server-1", acceptanceFile);
    await allow();
    assert.equal(await download, `${marker}\n`);
  });
} else {
  await test("one chronology and no cross-chat access", { timeout: 58_000 }, async (t) => {
    const core = await open(t);
    const { approval, audit, archive, operator, starts } = core;
    const allow = () => operator.answer(approval.decide, proceed);
    const a = core.chat("A", "server-1", "server-2");
    const b = core.chat("B", "server-2");
    const command = core.ssh(a, "search", logSearch);
    await allow();
    const sshReply = await command;
    assert.equal(sshReply.status, "ok");
    assert.match(JSON.stringify(sshReply), /502 timeout.*502 refused/);
    const download = core.download(b, "server-2", nginxConfig);
    await allow();
    assert.equal(await download, "proxy_read_timeout 60s;\n");
    const read = core.agent(a, "ssh-command", "file-marker", {
      target: "test-prod",
      command: probeFile,
    });
    await allow();
    const markerReply = await read;
    assert.equal(markerReply.status === "ok" && markerReply.output?.stdout?.value, `${marker}\n`);
    const rows = await audit.entries({});
    assert.deepEqual(
      rows.map(({ seq, chatId, type }) => [seq, chatId, type]),
      [
        [1, a.chatId, "SSH"],
        [2, b.chatId, "SFTP"],
        [3, a.chatId, "SSH"],
      ],
    );
    const beforeDenied = { ...starts };
    assert.equal((await core.ssh(b, "foreign-target", probeFile)).status, "denied");
    assert.deepEqual(starts, beforeDenied);

    const owner = {};
    const file = await archive.exportLog(owner, { kind: "live" }, {});
    const beforeReplay = { ...starts };
    const replay = archive.load(owner, file.bytes);
    const replayFile = await archive.exportLog(owner, { kind: "archive", id: replay.id }, {});
    assert.deepEqual(starts, beforeReplay);
    assert.deepEqual(readArchive(replayFile.bytes).entries, readArchive(file.bytes).entries);
    const parts = await Promise.all(
      [
        [a.chatId, "server-1"],
        [b.chatId, "server-2"],
      ].map(async ([chatId, serverId]) => {
        assert.ok(chatId && serverId);
        return readArchive(
          (await archive.exportLog(owner, { kind: "live" }, { chatId, serverId })).bytes,
        ).entries;
      }),
    );
    assert.deepEqual(
      parts.flat().sort((x, y) => x.seq - y.seq),
      readArchive(file.bytes).entries,
    );
    const edited = core.ssh(a, "edit", append("original"));
    const editPrompt = await operator.prompt();
    assert.equal(editPrompt.text, append("original"));
    approval.decide(editPrompt.id, {
      kind: "edit",
      input: {
        toolId: "ssh-command",
        revision: core.call(a, "ssh-command", "edit", {}).revision,
        args: { target: "test-prod", command: append("edit") },
      },
    });
    const editedPrompt = await operator.prompt();
    assert.equal(editedPrompt.text, append("edit"));
    assert.throws(() => approval.decide(editPrompt.id, proceed));
    approval.decide(editedPrompt.id, proceed);
    assert.throws(() => approval.decide(editedPrompt.id, proceed));
    assert.equal((await edited).status, "ok");
    const beforeDuplicate = starts.ssh;
    assert.equal((await core.ssh(a, "edit", append("original"))).status, "ok");
    assert.equal(starts.ssh, beforeDuplicate);
    await checkpoint("sessions", "after-edit");

    for (const name of ["deny", "revoke", "move", "closed"]) {
      const active = core.chat(name, "server-1");
      const action = core.ssh(active, name, append(name));
      const confirmation = await operator.prompt();
      const before = starts.ssh;
      if (name === "deny") approval.decide(confirmation.id, { kind: "deny" });
      else if (name === "closed") await core.session.closeChat(active.chatId);
      else core.session.setServers(active.chatId, name === "move" ? ["server-2"] : []);
      assert.throws(() => approval.decide(confirmation.id, proceed));
      assert.equal((await action).status, "denied");
      assert.equal(starts.ssh, before);
    }

    const secretStderr = core.invoke(
      a,
      core.call(a, "ssh-command", "secret-stderr", {
        target: "test-prod",
        command: stderrCommand,
      }),
    );
    await allow();
    const stderr = await secretStderr;
    assert.equal(stderr.status, "error");
    const live = core.ssh(a, "live", append("live", true));
    await allow();
    await checkpoint("sessions", "await-start");
    const closing = core.session.closeChat(a.chatId);
    await checkpoint("sessions", "after-start");
    assert.equal((await live).status, "unknown");
    await closing;
    assert.equal(core.session.current(a), false);
    assert.equal(core.session.current(b), true);
    const stillActive = core.download(b, "server-2", nginxConfig);
    await allow();
    assert.equal(await stillActive, "proxy_read_timeout 60s;\n");

    const rawJournal = await journalFiles(core.profile);
    const privateExport = (await archive.exportLog(owner, { kind: "live" }, {})).bytes;
    const finalArchive = archive.load(owner, privateExport);
    const reexport = (await archive.exportLog(owner, { kind: "archive", id: finalArchive.id }, {}))
      .bytes;
    assert.deepEqual(reexport, privateExport);
    const report = { status: "ok", chronology: rows.map(({ seq, type }) => [seq, type]) };
    assert.equal(Buffer.concat(core.remoteStderr).toString(), privateStderr);
    assert.deepEqual(
      leakSites(
        {
          protocol: core.protocol,
          stderr,
          rawJournal,
          privateExport,
          reexport,
          report,
          prompts: operator.prompts,
        },
        [privateStderr],
      ),
      [],
    );
    await writeFile("/output/sessions.json", JSON.stringify(report));
  });

  await test(
    "audit failures and damaged import cannot trigger a retry",
    { timeout: 58_000 },
    async (t) => {
      await checkpoint("sessions", "before-faults");
      const retained: { core: Awaited<ReturnType<typeof open>>; scope: Scope }[] = [];
      for (const [phase, kind] of [
        ["prepare", "intent"],
        ["finish", "final"],
      ] as const) {
        const fault = failJournalWrite(kind);
        const original = await open(t, fault);
        const source = original.chat("Original", "server-1");
        const pending = original.ssh(source, phase, append(phase));
        await original.operator.answer(original.approval.decide, proceed);
        const reply = await pending;
        assert.equal(reply.code, "AUDIT_IO");
        assert.equal(reply.status, phase === "finish" ? "ok" : "denied");
        assert.equal(fault.failures, 1);
        await original.session.close();
        await checkpoint("sessions", `after-${phase}`);

        const core = await open(t, { previous: source }, original.profile);
        const scope = core.chat("Reopened", "server-1");
        assert.notEqual(scope.sessionId, source.sessionId);
        assert.equal((await core.audit.unresolved()).length, phase === "finish" ? 1 : 0);
        assert.equal(
          (await core.ssh(scope, phase, append(phase), "test-prod", source)).status,
          phase === "finish" ? "unknown" : "denied",
        );
        if (phase === "finish") {
          assert.equal((await core.ssh(scope, "conflict", append(phase))).status, "denied");
          retained.push({ core, scope });
        }
        assert.deepEqual(core.starts, { ssh: 0, sftp: 0 });
        await checkpoint("sessions", `after-${phase}-reopen`);
      }

      const state = retained[0];
      assert.ok(state);
      const { core, scope } = state;
      const owner = {};
      const source = { kind: "live" } as const;
      const control = core.download(scope, "server-1", nginxConfig);
      await core.operator.answer(core.approval.decide, proceed);
      assert.equal(await control, "proxy_read_timeout 30s;\n");
      const beforeImport = { ...core.starts };
      const liveExport = (await core.archive.exportLog(owner, source, {})).bytes;
      const baseline = core.archive.load(owner, liveExport);
      assert.equal(baseline.entries.length, 1);
      const valid = core.archive.load(owner, liveExport);
      assert.deepEqual(valid.entries, baseline.entries);
      const text = new TextDecoder().decode(liveExport).trimEnd();
      const damagedMarker = `damaged-${randomUUID()}`;
      const damaged = new TextEncoder().encode(
        `${text.slice(0, -1)},"extra":"${damagedMarker}","operation":${JSON.stringify(append("finish"))}}\n`,
      );
      const liveSnapshot = core.session.snapshot();
      let importError: unknown;
      assert.throws(
        () => core.archive.load(owner, damaged),
        (error: unknown) => {
          importError = error;
          return error instanceof Error && error.message === "Invalid JSONL archive";
        },
      );
      assert.deepEqual(core.session.snapshot(), liveSnapshot);
      assert.equal(core.session.current(scope), true);
      const reexport = (await core.archive.exportLog(owner, { kind: "archive", id: valid.id }, {}))
        .bytes;
      const afterImport = (await core.archive.exportLog(owner, source, {})).bytes;
      assert.deepEqual(afterImport, liveExport);
      assert.deepEqual(reexport, liveExport);
      assert.deepEqual(core.starts, beforeImport);
      const report = JSON.stringify({ completed: true, importRejected: Boolean(importError) });
      assert.deepEqual(
        leakSites({ importError, report, afterImport, liveExport, reexport }, [damagedMarker]),
        [],
      );
      await checkpoint("sessions", "after-import");
    },
  );
}
