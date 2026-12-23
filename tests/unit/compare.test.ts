import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { expect, test } from "vitest";
import { createApproval } from "../../src/application/approval";
import { createFiles, type FileAccess } from "../../src/application/files";
import { createSession } from "../../src/application/session";
import type { ApprovalPrompt, Decision } from "../../src/contracts/approval";
import { evaluate, type Facts } from "../../src/domain/policy";
import { openAudit } from "../../src/host/audit/jsonl";
import {
  prodConfig,
  stageConfig,
  configTargets,
  previousConfig,
  binaryConfig,
} from "../fixtures/remote/configs";

test("only the confirmed destination changes", async () => {
  const directory = await mkdtemp("/tmp/sd-compare-unit-");
  const session = createSession(configTargets, "compare");
  try {
    const chat = session.openChat("Compare");
    const ids = configTargets.map(({ id }) => id);
    session.setServers(chat, ids);
    const scope = session.scope(chat);
    let deniedTarget: string | undefined;
    const facts = (): Facts => ({
      targetIds: new Set(ids),
      grants: { serverIds: new Set(ids), containerDecisions: new Map() },
      resourceAccess: (file) => (file.targetId === deniedTarget ? "deny" : "allow"),
      isTemplateAllowed: () => false,
    });
    let prompt = Promise.withResolvers<ApprovalPrompt>();
    const approval = createApproval({
      current: () => session.current(scope),
      binding: () => ({ documentId: 1, routeRevision: scope.generation }),
      evaluate: (plan) => evaluate(plan, facts()),
      revise: () => undefined,
      publish(question) {
        if (question.effect === "read") approval.decide(question.id, { kind: "allow" });
        else prompt.resolve(question);
      },
      maxPending: 4,
      timeoutMs: 2000,
    });
    const audit = await openAudit(directory, {
      sessionId: scope.sessionId,
      now: Date.now,
      maxValueBytes: 4096,
      describe: ({ action }) => ({ chat: "Compare", target: action.targetIds[0] ?? "" }),
    });
    const disk = new Map<string, Uint8Array>([
      [stageConfig.serverId, binaryConfig],
      [prodConfig.serverId, previousConfig],
    ]);
    let opens = 0;
    let reads = 0;
    let writes = 0;
    let rechecks = 0;
    let holdNextWrite:
      | { entered: ReturnType<typeof Promise.withResolvers<void>>; release: Promise<void> }
      | undefined;
    const open: FileAccess = async (_scope, pair) => {
      expect(pair).toEqual([stageConfig, prodConfig]);
      opens++;
      return {
        fingerprint: "pair-route",
        release: () => Promise.resolve(),
        async transfer(plan, operation) {
          if (plan.action.kind !== "sftp" || !operation.current()) return { status: "notSent" };
          const { source, destination } = plan.action;
          const bytes = disk.get(source.targetId)!;
          if (operation.kind === "read") {
            reads++;
            operation.receive(bytes);
          } else if (destination) {
            const hold = holdNextWrite;
            holdNextWrite = undefined;
            if (hold) {
              hold.entered.resolve();
              await hold.release;
            }
            rechecks += 2;
            if (!operation.matches(bytes, disk.get(destination.targetId)!))
              return { status: "notSent" };
            writes++;
            disk.set(destination.targetId, operation.bytes);
          }
          return { status: "ok" };
        },
      };
    };
    const files = createFiles({
      session,
      audit,
      approval,
      facts,
      open,
      id: randomUUID,
      maxPending: 4,
      authorizeReplay: () => true,
    });

    deniedTarget = prodConfig.serverId;
    expect(await files.compare(scope, stageConfig, prodConfig)).toEqual({ kind: "unavailable" });
    expect([opens, reads]).toEqual([0, 0]);
    deniedTarget = undefined;

    async function copy(decision: Decision, beforeDecision = () => {}) {
      const diff = await files.compare(scope, stageConfig, prodConfig);
      expect(diff.kind).toBe("different");
      if (diff.kind !== "different") throw new Error("Expected a difference");
      prompt = Promise.withResolvers<ApprovalPrompt>();
      const result = files.copy(scope, diff.id);
      const question = await prompt.promise;
      expect(question.action).toMatchObject({
        kind: "sftp",
        source: { targetId: stageConfig.serverId, path: stageConfig.path },
        destination: { targetId: prodConfig.serverId, path: prodConfig.path },
      });
      beforeDecision();
      approval.decide(question.id, decision);
      return result;
    }

    expect((await copy({ kind: "deny" })).status).toBe("denied");
    expect([disk.get(stageConfig.serverId), disk.get(prodConfig.serverId)]).toEqual([
      binaryConfig,
      previousConfig,
    ]);
    const external = Uint8Array.of(67, 0, 10, 253);
    for (const [target, initial] of disk) {
      expect((await copy({ kind: "allow" }, () => disk.set(target, external))).status).toBe(
        "notSent",
      );
      expect(disk.get(target)).toEqual(external);
      disk.set(target, initial);
    }
    expect(
      (await copy({ kind: "edit", input: { from: prodConfig, to: stageConfig } })).status,
    ).toBe("denied");
    expect([writes, rechecks]).toEqual([0, 4]);

    const before = reads;
    expect(await copy({ kind: "allow" })).toEqual({ status: "ok" });
    expect([reads - before, writes, rechecks]).toEqual([2, 1, 6]);
    expect([disk.get(stageConfig.serverId), disk.get(prodConfig.serverId)]).toEqual([
      binaryConfig,
      binaryConfig,
    ]);
    expect((await files.compare(scope, stageConfig, prodConfig)).kind).toBe("equal");

    disk.set(prodConfig.serverId, previousConfig);
    const first = await files.compare(scope, stageConfig, prodConfig);
    const second = await files.compare(scope, stageConfig, prodConfig);
    if (first.kind !== "different" || second.kind !== "different")
      throw new Error("Expected two snapshots of the same pair");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    holdNextWrite = { entered, release: release.promise };
    prompt = Promise.withResolvers<ApprovalPrompt>();
    const firstCopy = files.copy(scope, first.id);
    approval.decide((await prompt.promise).id, { kind: "allow" });
    await entered.promise;
    try {
      prompt = Promise.withResolvers<ApprovalPrompt>();
      const secondCopy = files.copy(scope, second.id);
      approval.decide((await prompt.promise).id, { kind: "allow" });
      release.resolve();
      expect(await Promise.all([firstCopy, secondCopy])).toEqual([
        { status: "ok" },
        { status: "notSent" },
      ]);
      expect(writes).toBe(2);
    } finally {
      release.resolve();
    }
  } finally {
    await session.close();
    await rm(directory, { recursive: true, force: true });
  }
});
