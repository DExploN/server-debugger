import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { expect, test } from "vitest";
import { createApproval } from "../../src/application/approval";
import { createFiles, type FileAccess } from "../../src/application/files";
import { createSession } from "../../src/application/session";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import { evaluate, type Facts } from "../../src/domain/policy";
import { openAudit } from "../../src/host/audit/jsonl";
import {
  prodConfig,
  stageConfig,
  configTargets,
  previousConfig,
  binaryConfig,
} from "../fixtures/remote/configs";

test("confirmed copy survives closing the session and reopening history", async () => {
  const directory = await mkdtemp("/tmp/sd-compare-unit-");
  const session = createSession(configTargets, "compare");
  try {
    const chat = session.openChat("Compare");
    const ids = configTargets.map(({ id }) => id);
    session.setServers(chat, ids);
    const scope = session.scope(chat);
    const facts = (): Facts => ({
      targetIds: new Set(ids),
      grants: { serverIds: new Set(ids), containerDecisions: new Map() },
      resourceAccess: () => "allow",
      isTemplateAllowed: () => false,
    });
    const prompt = Promise.withResolvers<ApprovalPrompt>();
    const approval = createApproval({
      current: (scope) => !scope.signal.revoked,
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
    const openJournal = (sessionId = scope.sessionId) =>
      openAudit(directory, {
        sessionId,
        now: Date.now,
        maxValueBytes: 4096,
        describe: ({ action }) => ({ chat: "Compare", target: action.targetIds[0] ?? "" }),
      });
    const disk = new Map<string, Uint8Array>([
      [stageConfig.serverId, binaryConfig],
      [prodConfig.serverId, previousConfig],
    ]);
    const open: FileAccess = async (_scope, pair) => {
      expect(pair).toEqual([stageConfig, prodConfig]);
      return {
        fingerprint: "pair-route",
        release: () => Promise.resolve(),
        async transfer(plan, operation) {
          if (plan.action.kind !== "sftp" || !operation.current()) return { status: "notSent" };
          const { source, destination } = plan.action;
          const bytes = disk.get(source.targetId)!;
          if (operation.kind === "read") {
            operation.receive(bytes);
          } else if (destination) {
            if (!operation.matches(bytes, disk.get(destination.targetId)!))
              return { status: "notSent" };
            disk.set(destination.targetId, operation.bytes);
          }
          return { status: "ok" };
        },
      };
    };
    const files = createFiles({
      session,
      audit: await openJournal(),
      approval,
      facts,
      open,
      id: randomUUID,
      maxPending: 4,
      authorizeReplay: () => true,
    });

    const diff = await files.compare(scope, stageConfig, prodConfig);
    if (diff.kind !== "different") throw new Error("Expected a difference");
    const copy = files.copy(scope, diff.id);
    approval.decide((await prompt.promise).id, { kind: "allow" });
    expect(await copy).toEqual({ status: "ok" });
    await session.close();

    const reopened = createSession(configTargets, "reopened");
    try {
      const chat = reopened.openChat("Fresh session");
      reopened.setServers(chat, ids);
      const active = reopened.scope(chat);
      const journal = await openJournal(active.sessionId);
      const reader = createFiles({
        session: reopened,
        audit: journal,
        facts,
        open,
        approval,
        id: randomUUID,
        maxPending: 1,
        authorizeReplay: (caller, key) =>
          caller.sessionId === key.sessionId && caller.chatId === key.chatId,
      });
      expect(await reader.compare(active, stageConfig, prodConfig)).toMatchObject({
        kind: "equal",
      });
      expect(disk.get(prodConfig.serverId)).toEqual(binaryConfig);
      expect(
        (await (await openJournal()).entries({ serverId: prodConfig.serverId })).filter(
          (entry) => entry.type === "SFTP" && entry.action === "copy",
        ),
      ).toHaveLength(1);
    } finally {
      await reopened.close();
    }
  } finally {
    await session.close();
    await rm(directory, { recursive: true, force: true });
  }
});
