import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import { createApproval } from "../../src/application/approval";
import { createExecution } from "../../src/application/execute";
import { createDrafts, type Draft } from "../../src/application/plugins/drafts";
import type { ExecutionPorts } from "../../src/application/ports";
import { createSession } from "../../src/application/session";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import type { Action } from "../../src/domain/action";
import { evaluate, type Facts } from "../../src/domain/policy";
import { openAudit } from "../../src/host/audit/jsonl";

export async function draftHandoff(openDraft?: ReturnType<typeof createDrafts>["openDraft"]) {
  const directory = await mkdtemp(join(tmpdir(), "sd-draft-unit-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const secret = "synthetic-private-token";
  const session = createSession([{ id: secret, alias: "test" }], "draft-test");
  onTestFinished(() => session.close());
  const chat = session.openChat("Synthetic private chat");
  session.setServers(chat, [secret]);
  const scope = session.scope(chat);
  const facts: Facts = {
    grants: { serverIds: new Set([secret]), containerDecisions: new Map() },
    targetIds: new Set([secret]),
    resourceAccess: () => "allow",
    isTemplateAllowed: () => false,
  };
  const records = new Map<string, Draft>();
  const drafts = createDrafts({
    read: (id) => Promise.resolve(records.get(id)),
    create: (draft) => {
      records.set(draft.id, draft);
      return Promise.resolve(draft);
    },
  });
  const open = openDraft ?? drafts.openDraft;
  let prompt = Promise.withResolvers<ApprovalPrompt>();
  const approval = createApproval({
    current: (candidate) => session.current(candidate),
    binding: () => ({ documentId: 1, routeRevision: 1 }),
    evaluate: (plan) => evaluate(plan, facts),
    revise: () => undefined,
    publish: (value) => prompt.resolve(value),
    maxPending: 1,
    timeoutMs: 5000,
  });
  const audit = await openAudit(directory, {
    sessionId: scope.sessionId,
    now: Date.now,
    maxValueBytes: 1024,
    describe: () => ({ chat: "fixture", target: "fixture" }),
  });
  const start = vi.fn<ExecutionPorts["executor"]["start"]>();
  const prepareAction = vi.fn<ExecutionPorts["prepareAction"]>((owner, request, final) => {
    if (final) throw new Error("Unexpected final preparation");
    return Promise.resolve({
      facts,
      plan: {
        scope: owner,
        callId: request.key.callId,
        utilityVersion: request.utilityVersion,
        effect: request.key.actionId === "sql" ? "write" : "unknown",
        delivery: "private",
        action: request.input as Action,
      },
    });
  });
  const execute = createExecution({
    session,
    audit,
    approval,
    executor: { start },
    prepareAction,
    authorizeReplay: () => true,
    maxPending: 1,
    async onDevelop(resolution) {
      await open({ id: resolution.plan.callId, resolution, includeSource: true });
    },
  });
  const ssh = (text: string): Action => ({
    kind: "ssh",
    targetIds: [secret],
    resources: [],
    command: { kind: "text", text, stdin: secret },
  });
  const sql = (text: string): Action => ({
    kind: "sql",
    targetIds: [secret],
    resources: [{ kind: "database", targetId: secret, connectionId: secret }],
    connectionId: secret,
    text,
  });
  async function develop(id: string, action: Action, revised?: Action) {
    prompt = Promise.withResolvers<ApprovalPrompt>();
    const result = execute(scope, {
      key: {
        profileId: secret,
        sessionId: scope.sessionId,
        chatId: scope.chatId,
        dialogId: secret,
        turnId: secret,
        callId: id,
        actionId: action.kind,
      },
      utilityVersion: "1",
      input: action,
    });
    const first = await prompt.promise;
    if (revised) {
      prompt = Promise.withResolvers<ApprovalPrompt>();
      approval.decide(first.id, { kind: "edit", input: revised });
      approval.decide((await prompt.promise).id, { kind: "develop" });
    } else approval.decide(first.id, { kind: "develop" });
    expect(await result).toEqual({ status: "denied" });
    return await open({ id });
  }
  return { develop, ssh, sql, start, prepareAction, records, secret, session, chat, scope };
}
