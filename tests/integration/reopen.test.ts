import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { test } from "node:test";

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
const { checkpoint, initiate, logSearch, nginxConfig, nginxLog } =
  await import("../fixtures/initiator").finally(() => hook.deregister());

await test(
  "reopen preserves the copied configuration until independent reset",
  { timeout: 45_000 },
  async (t) => {
    const profile = await mkdtemp("/home/node/sd-reopen-");
    const first = await initiate(profile, randomUUID());
    t.after(async () => {
      await first.session.close();
      await rm(profile, { recursive: true, force: true });
    });
    const allow = () => first.operator.answer(first.approval.decide, { kind: "allow" });
    const scope = first.chat("Files", "server-1", "server-2");
    const search = first.ssh(scope, "search", logSearch);
    await allow();
    const reply = await search;
    assert.equal(reply.status, "ok");
    assert.equal(
      reply.status === "ok" && reply.output?.stdout?.value,
      await readFile("/output/reopen-502", "utf8"),
    );
    const log = first.download(scope, "server-1", nginxLog);
    await allow();
    assert.equal((await log).split("\n").filter((line) => line.includes(" 502 ")).length, 2);
    const from = { serverId: "server-2", path: nginxConfig };
    const to = { serverId: "server-1", path: nginxConfig };
    async function compare() {
      const pending = first.files.compare(scope, from, to);
      await allow();
      await allow();
      const diff = await pending;
      assert.equal(diff.kind, "different");
      if (diff.kind !== "different") assert.fail("Expected differing configs");
      return diff;
    }
    const initial = await compare();
    const beforeCancel = first.starts.sftp;
    const cancelled = first.files.copy(scope, initial.id);
    await first.operator.answer(first.approval.decide, { kind: "deny" });
    assert.equal((await cancelled).status, "denied");
    assert.equal(first.starts.sftp, beforeCancel);
    await checkpoint("reopen", "cancelled");
    const diff = await compare();
    const beforeCopy = first.starts.sftp;
    const approved = first.files.copy(scope, diff.id);
    await allow();
    assert.equal((await approved).status, "ok");
    assert.equal(first.starts.sftp - beforeCopy, 3);
    const copies = (await first.audit.entries({})).filter(
      (entry) => entry.type === "SFTP" && entry.action === "copy",
    );
    assert.deepEqual(
      copies.map(({ session, chatId, target, status }) => [session, chatId, target, status]),
      [[scope.sessionId, scope.chatId, "server-1", "ok"]],
    );
    await first.session.close();

    const reopened = await initiate(profile, randomUUID());
    t.after(() => reopened.session.close());
    const active = reopened.chat("Reopened", "server-1", "server-2");
    const approvals = () => reopened.operator.answer(reopened.approval.decide, { kind: "allow" });
    const reading = reopened.download(active, "server-1", nginxConfig);
    await approvals();
    assert.equal(await reading, "proxy_read_timeout 60s;\n");
    await checkpoint("reopen", "reopened");
    const reset = reopened.download(active, "server-1", nginxConfig);
    await approvals();
    assert.equal(await reset, "proxy_read_timeout 30s;\n");
    await checkpoint("reopen", "restored");
    const before = reopened.sshRoutes.length;
    const down = reopened.ssh(active, "down", logSearch);
    await approvals();
    assert.equal((await down).status, "unknown");
    assert.deepEqual(reopened.sshRoutes.slice(before), [{ alias: "test-prod", pinned: true }]);
    const neighbour = reopened.download(active, "server-2", nginxConfig);
    await approvals();
    assert.equal(await neighbour, "proxy_read_timeout 60s;\n");
  },
);
