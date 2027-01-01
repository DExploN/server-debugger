import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, test as base, vi } from "vitest";
import dockerLogs from "../../src/main/stock-plugins/docker-logs/plugin.json";
import head from "../../src/main/stock-plugins/head/plugin.json";
import ls from "../../src/main/stock-plugins/ls/plugin.json";
import ps from "../../src/main/stock-plugins/ps/plugin.json";
import { createApproval } from "../../src/application/approval";
import type { Audit, Outcome } from "../../src/application/audit-types";
import { createExecution } from "../../src/application/execute";
import { commandPipelineRevision, planReadCommand } from "../../src/application/pipeline";
import { createCatalog } from "../../src/application/plugins/catalog";
import type { ActionRequest, ExecutionPorts } from "../../src/application/ports";
import { createSession, type Scope } from "../../src/application/session";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import type { CommandCall } from "../../src/contracts/command";
import { parseManifest } from "../../src/contracts/plugin";
import type { Plan } from "../../src/domain/action";
import { evaluate, type Facts } from "../../src/domain/policy";
import { openAudit } from "../../src/host/audit/jsonl";
import { controlledExecutor } from "../fixtures/executor";
import { gate } from "../fixtures/gate";
import { pendingRequest, prod, stage, targets } from "../fixtures/session";

const test = base.extend<{ profile: string }>({
  profile: async ({ task: _task }, run) => {
    const profile = await mkdtemp(join(tmpdir(), "server-debugger-execute-"));
    try {
      await run(profile);
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  },
});

const output = {
  status: "ok",
  stdout: { value: "fixture output for A", sources: ["public"] },
} satisfies Outcome;

function openJournal(profile: string, sessionId: string, maxJournalBytes = 100_000) {
  return openAudit(profile, {
    sessionId,
    now: Date.now,
    maxValueBytes: 1024,
    maxJournalBytes,
    describe: () => ({ chat: "A", target: prod.alias }),
  });
}

function request(scope: Scope, callId = "call-1"): ActionRequest {
  return {
    key: {
      profileId: "fixture-profile",
      sessionId: scope.sessionId,
      chatId: scope.chatId,
      dialogId: "dialog-a",
      turnId: "turn-1",
      callId,
      actionId: "write-1",
    },
    utilityVersion: "1",
    input: "/fixture/source",
  };
}

async function beforeDeadline<T>(pending: Promise<T>, step: string): Promise<T> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error(`Timed out waiting for ${step}`)), 2000);
  try {
    return await Promise.race([pending, deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}

function fixture(
  sessionId: string,
  audit: Audit,
  executor: { start(plan: Plan): Promise<Outcome> },
  {
    originalScope,
    maxPending = 8,
  }: { originalScope?: Pick<Scope, "sessionId" | "chatId">; maxPending?: number } = {},
) {
  const session = createSession(targets, sessionId);
  const a = session.openChat("A");
  const b = session.openChat("B");
  session.setServers(a, [prod.id]);
  session.setServers(b, [prod.id]);
  const facts: Facts = {
    targetIds: new Set(targets.map(({ id }) => id)),
    grants: { serverIds: new Set([prod.id]), containerDecisions: new Map() },
    resourceAccess: () => "allow",
    isTemplateAllowed: () => false,
  };
  function prepareWrite(scope: Scope, action: ActionRequest, targetId = prod.id) {
    if (typeof action.input !== "string") throw new TypeError("Expected a source path");
    const source = { kind: "file", targetId, path: action.input, access: "read" } as const;
    const destination = {
      kind: "file",
      targetId,
      path: "/fixture/destination",
      access: "write",
    } as const;
    const plan: Plan = {
      scope,
      callId: JSON.stringify(action.key),
      utilityVersion: action.utilityVersion,
      action: {
        kind: "ssh",
        targetIds: [targetId],
        resources: [source, destination],
        command: {
          kind: "template",
          template: {
            utilityId: "fixture-copy",
            executable: "/usr/bin/tee",
            description: "Fixture write",
            args: [{ type: "path", parameter: "path" }],
            effect: "write",
          },
          parameters: { path: destination.path },
        },
        redirect: { mode: ">", destination },
      },
      delivery: "agent",
      effect: "write",
    };
    return { plan, facts };
  }
  const prepareAction = vi.fn<ExecutionPorts["prepareAction"]>(async (scope, action) =>
    prepareWrite(scope, action),
  );
  const firstPrompt = Promise.withResolvers<ApprovalPrompt>();
  const publish = vi.fn(firstPrompt.resolve);
  const approval = createApproval({
    current: (scope) => session.current(scope),
    binding: (plan) => ({
      documentId: plan.scope.chatId === a ? 1 : 2,
      routeRevision: plan.scope.generation,
    }),
    evaluate: (plan) => evaluate(plan, facts),
    revise: () => undefined,
    publish,
    maxPending: 8,
    timeoutMs: 10_000,
  });
  const ports: ExecutionPorts = {
    session,
    audit,
    executor,
    approval,
    prepareAction,
    maxPending,
    authorizeReplay: (scope, key) => {
      const owner = key.sessionId === sessionId ? scope : originalScope;
      return (
        session.current(scope) &&
        scope.chatId === a &&
        key.sessionId === owner?.sessionId &&
        key.chatId === owner.chatId &&
        key.profileId === "fixture-profile" &&
        key.dialogId === "dialog-a"
      );
    },
  };
  return {
    session,
    a: session.scope(a),
    b: session.scope(b),
    execute: createExecution(ports),
    createRunner: () => createExecution(ports),
    publish,
    approval,
    prepareAction,
    prepareWrite,
    firstPrompt: firstPrompt.promise,
    allow: async () => {
      const { id } = await firstPrompt.promise;
      approval.decide(id, { kind: "allow" });
      return id;
    },
  };
}

test("an edit is prepared again and only the newly approved write starts", async ({ profile }) => {
  const journal = await openJournal(profile, "edited");
  const start = vi.fn(async (_plan: Plan) => output);
  const run = fixture("edited", journal, { start });
  const revisedPrompt = Promise.withResolvers<ApprovalPrompt>();
  const revision = gate();
  const original = { ...request(run.a), input: "/edit" };
  const edited = { ...original, input: "/revised" };
  const pending = run.execute(run.a, original);

  try {
    const first = await beforeDeadline(run.firstPrompt, "original approval");
    expect(first.action).toMatchObject({
      resources: [{ path: original.input }, { access: "write" }],
    });
    run.publish.mockImplementationOnce(revisedPrompt.resolve);
    run.prepareAction.mockImplementationOnce(async (scope, action) => {
      await revision.wait();
      return run.prepareWrite(scope, action);
    });
    run.approval.decide(first.id, { kind: "edit", input: edited.input });
    await beforeDeadline(revision.entered, "edited preparation");
    expect(run.prepareAction.mock.calls).toEqual([
      [run.a, original],
      [run.a, edited],
    ]);
    expect(run.publish).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    expect(() => run.approval.decide(first.id, { kind: "allow" })).toThrow();

    revision.release();
    const next = await beforeDeadline(revisedPrompt.promise, "edited approval");
    expect(next.id).not.toBe(first.id);
    expect(next.action).toMatchObject({ resources: [{ path: edited.input }, { access: "write" }] });
    expect(run.publish).toHaveBeenCalledTimes(2);
    expect(start).not.toHaveBeenCalled();
    run.approval.decide(next.id, { kind: "allow" });

    const reply = await beforeDeadline(pending, "execution result");
    expect(start.mock.calls).toEqual([[run.prepareWrite(run.a, edited).plan]]);
    expect(reply).toEqual({
      status: "ok",
      output,
      action: {
        kind: "ssh",
        targetIds: [prod.id],
        effect: "write",
        edited: true,
        revisionId: expect.stringMatching(/\S/),
      },
    });
    const serialized = JSON.stringify(reply);
    expect(serialized).not.toContain(original.input);
    expect(serialized).not.toContain(edited.input);
    expect(await beforeDeadline(run.execute(run.b, original), "foreign reply")).toEqual({
      status: "denied",
    });
    expect(await beforeDeadline(run.execute(run.a, original), "replayed reply")).toEqual({
      status: "ok",
    });
  } finally {
    revision.release();
    await run.session.close();
  }
});

test("revoking the scope during edit preparation denies before the port returns", async ({
  profile,
}) => {
  const journal = await openJournal(profile, "revoked-edit");
  const start = vi.fn(async (_plan: Plan) => output);
  const run = fixture("revoked-edit", journal, { start });
  const revision = gate();
  const original = request(run.a);
  const edited = { ...original, input: "/fixture/revised" };
  const pending = run.execute(run.a, original);

  try {
    const first = await beforeDeadline(run.firstPrompt, "original approval");
    run.prepareAction.mockImplementationOnce(async (scope, action) => {
      await revision.wait();
      return run.prepareWrite(scope, action);
    });
    run.approval.decide(first.id, { kind: "edit", input: edited.input });
    await beforeDeadline(revision.entered, "edited preparation");
    expect(run.prepareAction.mock.calls).toEqual([
      [run.a, original],
      [run.a, edited],
    ]);

    await run.session.closeChat(run.a.chatId);
    expect(await beforeDeadline(pending, "denial after revocation")).toEqual({ status: "denied" });
    revision.release();
    await run.prepareAction.mock.results[1]?.value;
    expect(run.publish).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  } finally {
    revision.release();
    await run.session.close();
  }
});

test("editing to an ungranted server never publishes another approval", async ({ profile }) => {
  const journal = await openJournal(profile, "denied-target");
  const start = vi.fn(async (_plan: Plan) => output);
  const run = fixture("denied-target", journal, { start });
  const original = request(run.a);
  const edited = { ...original, input: "/fixture/stage-source" };
  const pending = run.execute(run.a, original);

  try {
    const first = await beforeDeadline(run.firstPrompt, "original approval");
    run.prepareAction.mockImplementationOnce(async (scope, action) =>
      run.prepareWrite(scope, action, stage.id),
    );
    run.approval.decide(first.id, { kind: "edit", input: edited.input });
    expect(await beforeDeadline(pending, "denial of ungranted server")).toEqual({
      status: "denied",
    });
    expect(run.prepareAction.mock.calls).toEqual([
      [run.a, original],
      [run.a, edited],
    ]);
    expect(run.publish).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  } finally {
    await run.session.close();
  }
});

test("an ungranted server is denied before any action approval", async ({ profile }) => {
  const journal = await openJournal(profile, "ungranted-server");
  const start = vi.fn(async (_plan: Plan) => output);
  const run = fixture("ungranted-server", journal, { start });
  const call = request(run.a);
  run.prepareAction.mockResolvedValueOnce(run.prepareWrite(run.a, call, stage.id));

  try {
    const reply = await beforeDeadline(run.execute(run.a, call), "denial of ungranted server");
    expect(reply).toEqual({ status: "denied" });
    expect(run.prepareAction.mock.calls).toEqual([[run.a, call]]);
    expect(run.publish).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  } finally {
    await run.session.close();
  }
});

test("invalid input rejected by preparation is denied without an audit error", async ({
  profile,
}) => {
  const journal = await openJournal(profile, "invalid-input");
  const prepare = vi.spyOn(journal, "prepare");
  const start = vi.fn(async (_plan: Plan) => output);
  const run = fixture("invalid-input", journal, { start });
  const invalid = { ...request(run.a), input: 42 };

  try {
    const reply = await beforeDeadline(run.execute(run.a, invalid), "invalid input denial");
    expect(reply).toEqual({ status: "denied", code: "PREPARE_FAILED" });
    expect(run.prepareAction).toHaveBeenCalledExactlyOnceWith(run.a, invalid);
    expect(run.publish).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  } finally {
    await run.session.close();
  }
});

test("container access is granted before a separate action approval", async ({ profile }) => {
  const journal = await openJournal(profile, "container");
  const start = vi.fn(async (_plan: Plan) => output);
  const run = fixture("container", journal, { start });
  const call = request(run.a);
  const containerId = "fixture-container";
  const { plan, facts } = run.prepareWrite(run.a, call);
  const action = {
    kind: "ssh",
    targetIds: [prod.id],
    resources: [],
    containerId,
    command: { kind: "text", text: "uptime" },
  } as const;
  run.prepareAction.mockResolvedValue({ plan: { ...plan, action, effect: "unknown" }, facts });
  const askContainer = vi.spyOn(run.session, "requestContainer");
  const access = pendingRequest(run.session, run.a.chatId, prod.id, containerId);
  const pending = run.execute(run.a, call);

  try {
    const id = await beforeDeadline(access, "container access request");
    expect(askContainer.mock.calls).toEqual([[run.a, prod.id, containerId]]);
    expect(run.prepareAction.mock.calls).toEqual([[run.a, call]]);
    expect(run.publish).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();

    run.session.decideContainer(id, true);
    facts.grants.containerDecisions.set(prod.id, new Map([[containerId, true]]));
    const prompt = await beforeDeadline(run.firstPrompt, "separate action approval");
    expect(prompt.action).toEqual(action);
    expect(run.prepareAction.mock.calls).toEqual([
      [run.a, call],
      [run.a, call],
    ]);
    expect(askContainer).toHaveBeenCalledTimes(1);
    expect(run.publish).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    run.approval.decide(prompt.id, { kind: "deny" });
    expect(await beforeDeadline(pending, "action denial")).toEqual({ status: "denied" });
    expect(start).not.toHaveBeenCalled();
  } finally {
    await run.session.close();
  }
});

test("one effect per logical call", async ({ profile }) => {
  const lookupGate = gate();
  const journal = await openJournal(profile, "first");
  const lookup = vi.fn(async (key: string) => {
    await lookupGate.wait();
    return journal.lookup(key);
  });
  const prepare = vi.spyOn(journal, "prepare");
  const executor = controlledExecutor();
  const { a, b, execute, allow, approval, publish } = fixture(
    "first",
    { ...journal, lookup, prepare },
    executor,
    { maxPending: 1 },
  );
  const original = request(a);
  const first = execute(a, original);
  await lookupGate.entered;
  const twin = execute(a, { ...original, key: { ...original.key } });
  const collision = execute(a, { ...original, input: "/fixture/changed" });
  const foreign = execute(b, original);
  const overflow = execute(a, request(a, "over-budget"));
  lookupGate.release();

  const promptId = await allow();
  expect(() => approval.decide(promptId, { kind: "allow" })).toThrow();
  await executor.entered;
  executor.complete(output);

  const [reply, repeated, conflict, foreignReply, overflowReply] = await Promise.all([
    first,
    twin,
    collision,
    foreign,
    overflow,
  ]);
  expect(reply).toMatchObject({ status: "ok", output });
  expect(repeated).toEqual(reply);
  expect(conflict).toMatchObject({ code: "ID_REUSED" });
  expect(foreignReply).toMatchObject({ status: "denied" });
  expect(foreignReply).not.toHaveProperty("output");
  expect(overflowReply).toMatchObject({ status: "denied" });
  expect([lookup.mock.calls.length, publish.mock.calls.length, prepare.mock.calls.length]).toEqual([
    1, 1, 1,
  ]);
  expect(executor.starts).toHaveLength(1);
  expect(await journal.entries({})).toMatchObject([{ status: "ok", seq: 1 }]);
});

test("revocation before queued processing prevents lookup and admission", async ({ profile }) => {
  const journal = await openJournal(profile, "revoked-before-processing");
  const lookup = vi.spyOn(journal, "lookup");
  const prepare = vi.spyOn(journal, "prepare");
  const executor = controlledExecutor();
  const run = fixture("revoked-before-processing", journal, executor);
  const pending = run.execute(run.a, request(run.a));
  const closed = run.session.closeChat(run.a.chatId);
  expect(run.a.signal.revoked).toBe(true);

  expect(await pending).toMatchObject({ status: "denied" });
  await closed;
  expect(lookup).not.toHaveBeenCalled();
  expect(run.publish).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  expect(executor.starts).toHaveLength(0);
});

test("revocation after a durable intent prevents admission", async ({ profile }) => {
  const reserve = gate();
  const journal = await openJournal(profile, "before-start");
  const executor = controlledExecutor();
  const fixtureA = fixture(
    "before-start",
    {
      ...journal,
      async prepare(...args: Parameters<Audit["prepare"]>) {
        const intent = await journal.prepare(...args);
        await reserve.wait();
        return intent;
      },
    },
    executor,
  );
  const pending = fixtureA.execute(fixtureA.a, request(fixtureA.a));
  await fixtureA.allow();
  await reserve.entered;
  const closing = fixtureA.session.closeChat(fixtureA.a.chatId);
  try {
    expect(await journal.unresolved()).toHaveLength(1);
  } finally {
    reserve.release();
    await closing;
  }
  expect(await pending).toMatchObject({ status: "denied" });
  expect(executor.starts).toHaveLength(0);
  expect(await journal.entries({})).toEqual([]);
  expect(await journal.unresolved()).toEqual([]);
});

test.for(["private", "save"] as const)(
  "the agent receives no table fields in %s delivery",
  async (delivery, { profile }) => {
    const journal = await openJournal(profile, "closed-table");
    const result: Outcome = {
      status: "ok",
      table: {
        columns: [
          { id: 1, heading: "Public heading" },
          { id: 2, heading: "Private heading" },
          { id: 3, heading: "Secret heading" },
        ],
        rows: [
          {
            id: 1,
            cells: [
              { value: "public cell", sources: ["public"] },
              { value: "private cell", sources: ["private"] },
              { value: "secret cell", sources: ["secret"] },
            ],
          },
        ],
      },
    };
    const start = vi.fn(async (_plan: Plan) => result);
    const run = fixture("closed-table", journal, { start });
    const call = request(run.a);
    const { plan, facts } = run.prepareWrite(run.a, call);
    run.prepareAction.mockResolvedValue({ plan: { ...plan, delivery }, facts });

    try {
      const pending = run.execute(run.a, call);
      await beforeDeadline(run.allow(), "table delivery approval");
      const reply = await beforeDeadline(pending, "agent table reply");
      expect(start).toHaveBeenCalledExactlyOnceWith({ ...plan, delivery });
      expect(reply).toEqual({
        status: "ok",
        result:
          delivery === "private"
            ? { kind: "status", mode: "private" }
            : { kind: "reference", mode: "save", resultId: expect.any(String), rowCount: 1 },
      });
    } finally {
      await run.session.close();
    }
  },
);

test.for(["agent", "private", "save"] as const)(
  "closed text fields stay out of the agent reply in %s delivery",
  async (delivery, { profile }) => {
    const journal = await openJournal(profile, "closed-streams");
    const sources = delivery === "agent" ? (["public", "secret"] as const) : (["public"] as const);
    const result: Outcome = {
      status: "error",
      stdout: { value: "fixture stdout", sources },
      stderr: { value: "fixture stderr", sources },
      errorText: { value: "fixture error text", sources },
    };
    const start = vi.fn(async (_plan: Plan) => result);
    const run = fixture("closed-streams", journal, { start });
    const call = request(run.a);
    const { plan, facts } = run.prepareWrite(run.a, call);
    const command: Plan = {
      ...plan,
      action: {
        kind: "ssh",
        targetIds: [prod.id],
        resources: [],
        command: { kind: "text", text: "uptime" },
      },
      effect: "unknown",
      delivery,
    };
    run.prepareAction.mockResolvedValue({ plan: command, facts });

    try {
      const pending = run.execute(run.a, {
        ...call,
        ...(delivery === "agent" && { diagnostic: true }),
      });
      await beforeDeadline(run.allow(), "stream delivery approval");
      expect(await beforeDeadline(pending, "agent stream reply")).toEqual({ status: "error" });
      expect(start).toHaveBeenCalledExactlyOnceWith(command);
    } finally {
      await run.session.close();
    }
  },
);

test("trusted cat output stays private outside the diagnostic recipient", async ({ profile }) => {
  const journal = await openJournal(profile, "cat-recipient");
  const start = vi.fn(async (): Promise<Outcome> => ({
    status: "ok",
    stdout: { value: "synthetic file contents", sources: ["private"] },
    stderr: { value: "private diagnostic stream", sources: ["private"] },
    errorText: { value: "secret stream", sources: ["secret"] },
  }));
  const run = fixture("cat-recipient", journal, { start });
  const call = request(run.a);
  const { plan, facts } = run.prepareWrite(run.a, call);
  const path = "/fixture/source";
  const read: Plan = {
    ...plan,
    effect: "read",
    action: {
      kind: "ssh",
      targetIds: [prod.id],
      resources: [{ kind: "file", targetId: prod.id, path, access: "read" }],
      command: {
        kind: "template",
        parameters: { path },
        template: {
          utilityId: "cat",
          executable: "cat",
          description: "Read fixture file",
          effect: "read",
          args: ["--", { parameter: "path", type: "path" }],
        },
      },
    },
  };
  run.prepareAction.mockResolvedValue({ plan: read, facts });
  try {
    await expect(run.execute(run.a, { ...call, diagnostic: true })).resolves.toEqual({
      status: "ok",
      output: { status: "ok", stdout: { value: "synthetic file contents", sources: ["public"] } },
    });
    const pluginCall = request(run.a, "plugin-call");
    run.prepareAction.mockResolvedValue({
      plan: { ...read, callId: JSON.stringify(pluginCall.key) },
      facts,
    });
    await expect(
      run.execute(run.a, { ...pluginCall, pluginRecipient: { owner: {} } }),
    ).resolves.toEqual({
      status: "ok",
    });
    expect(start).toHaveBeenCalledTimes(2);
  } finally {
    await run.session.close();
  }
});

test("checked reads disclose only permitted streams within the original turn's budget", async ({
  profile,
}) => {
  const journal = await openJournal(profile, "checked-recipient");
  const secret = "synthetic token";
  const stdout = {
    value: secret + "A".repeat(128 * 1024 - 14 - secret.length),
    sources: ["secret"],
  } as const;
  const stderr = { value: "sudo: denied! 😀", sources: ["secret"] } as const;
  const start = vi.fn(async (): Promise<Outcome> => ({ status: "ok", code: 0, stdout, stderr }));
  const run = fixture("checked-recipient", journal, { start });
  const catalog = createCatalog(parseManifest);
  const [logs, list, filter, processes] = [dockerLogs, ls, head, ps].map((manifest) =>
    catalog.registerStock(manifest, "fixture"),
  );
  const stage = (tool: typeof logs, args: string[]) => ({
    kind: "utility" as const,
    toolId: tool!.id,
    revision: tool!.revision,
    args,
  });
  const guard = { current: () => true, subscribe: () => () => {} };
  function prepare(command: CommandCall, callId: string, elevated = false) {
    const call = request(run.a, callId);
    const { plan, facts } = run.prepareWrite(run.a, call);
    const composition = planReadCommand(catalog, run.a, command, undefined, () => elevated);
    if (composition.status !== "planned") throw new Error("Expected a checked read");
    const input = { target: prod.alias, targetId: prod.id, command };
    const read: Plan = {
      ...plan,
      effect: "read",
      action: {
        kind: "ssh",
        targetIds: [prod.id],
        resources: [],
        command: { kind: "checked", toolId: command.toolId, identity: callId },
      },
    };
    run.prepareAction.mockResolvedValue({ plan: read, facts });
    return {
      ...call,
      input,
      guard,
      diagnostic: true as const,
      preparedCommand: {
        status: "prepared" as const,
        scope: run.a,
        key: call.key,
        mode: elevated ? "sudo" : "ordinary",
        composition,
        guard,
        input,
        claim: () => true,
      },
    };
  }
  try {
    const publicStdout = { value: stdout.value, sources: ["public"] };
    const logCall = prepare(stage(logs, ["fixture"]), "logs");
    await expect(run.execute(run.a, logCall)).resolves.toEqual({
      status: "ok",
      output: {
        status: "ok",
        code: 0,
        stdout: publicStdout,
        stderr: { value: "sudo: denied! ", sources: ["public"] },
        truncated: true,
      },
    });
    await expect(run.execute(run.a, logCall)).resolves.toEqual({ status: "ok" });
    await expect(run.execute(run.b, logCall)).resolves.toEqual({ status: "denied" });
    const listCall = prepare(stage(list, ["/fixture"]), "list");
    await expect(run.execute(run.a, listCall)).resolves.toEqual({
      status: "ok",
      output: { status: "ok", code: 0, stdout: publicStdout },
    });
    const pipeline = prepare(
      {
        kind: "pipeline",
        toolId: "_pipeline",
        revision: commandPipelineRevision,
        args: [stage(processes, ["-e"]), stage(filter, ["-n", "1"])],
      },
      "pipeline",
    );
    await expect(run.execute(run.a, pipeline)).resolves.toEqual({
      status: "ok",
      output: {
        status: "ok",
        code: 0,
        stdout: { ...publicStdout, value: stdout.value.slice(0, 4096) },
        truncated: true,
      },
    });
    start.mockResolvedValue({
      status: "error",
      code: 1,
      stdout: { value: secret, sources: ["secret"] },
      stderr,
      errorText: { value: "local OpenSSH diagnostics", sources: ["secret"] },
    });
    for (const elevated of [false, true]) {
      await expect(
        run.execute(
          run.a,
          prepare({ ...stage(processes, ["-e"]), sudo: elevated }, `ps-${elevated}`, elevated),
        ),
      ).resolves.toEqual({
        status: "error",
        output: {
          status: "error",
          code: 1,
          stdout: { value: secret, sources: ["public"] },
          stderr: { value: stderr.value, sources: ["public"] },
        },
      });
    }
    const plugin = prepare(stage(processes, ["-e"]), "plugin");
    await expect(
      run.execute(run.a, { ...plugin, pluginRecipient: { owner: {} } }),
    ).resolves.toEqual({
      status: "error",
      output: { status: "error", code: 1 },
    });

    const oldTurn = { current: vi.fn(() => true), subscribe: () => () => {} };
    const stoppedCall = prepare(stage(processes, ["-e"]), "stopped-turn");
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<Outcome>();
    start.mockImplementationOnce(() => {
      started.resolve();
      return finished.promise;
    });
    const pending = run.execute(run.a, { ...stoppedCall, guard: oldTurn });
    await beforeDeadline(started.promise, "stopped turn's execution");
    oldTurn.current.mockReturnValue(false);
    finished.resolve({ status: "ok", stdout });
    await expect(pending).resolves.toEqual({ status: "denied" });

    const mutation = {
      ...request(run.a, "stopped-turn"),
      key: { ...stoppedCall.key, turnId: "turn-2" },
      input: `/fixture/${secret}`,
    };
    run.prepareAction.mockResolvedValue(run.prepareWrite(run.a, mutation));
    const approval = run.execute(run.a, { ...mutation, diagnostic: true });
    const { id } = await beforeDeadline(run.firstPrompt, "new action approval");
    expect(start).toHaveBeenCalledTimes(7);
    run.approval.decide(id, { kind: "deny" });
    await expect(approval).resolves.toEqual({ status: "denied" });
    expect(JSON.stringify(await journal.entries({}))).not.toContain(secret);
  } finally {
    await run.session.close();
  }
});

test.for([4096, 4097])("agent output reports clipping at %d bytes", async (length, { profile }) => {
  const journal = await openJournal(profile, "output-limit");
  const stdout = { value: "A".repeat(length), sources: ["public"] } as const;
  const outcome = { status: "ok", stdout } satisfies Outcome;
  const start = vi.fn(async (_plan: Plan) => outcome);
  const run = fixture("output-limit", journal, { start });

  try {
    const pending = run.execute(run.a, request(run.a));
    await beforeDeadline(run.allow(), "output limit approval");
    expect(await beforeDeadline(pending, "bounded output")).toEqual({
      status: "ok",
      output: {
        status: "ok",
        stdout: { ...stdout, value: "A".repeat(4096) },
        ...(length === 4097 && { truncated: true }),
      },
    });
  } finally {
    await run.session.close();
  }
});

test("an overlapping write waits during execution and is denied after an unknown outcome", async ({
  profile,
}) => {
  const journal = await openJournal(profile, "overlapping-writes");
  const executor = controlledExecutor();
  const run = fixture("overlapping-writes", journal, executor);
  const first = run.execute(run.a, request(run.a));

  try {
    await beforeDeadline(run.allow(), "first write approval");
    await beforeDeadline(executor.entered, "first write start");

    const nextPrompt = Promise.withResolvers<ApprovalPrompt>();
    run.publish.mockImplementationOnce(nextPrompt.resolve);
    const second = {
      ...request(run.a, "second-write"),
      input: "/fixture/second-source",
    };
    const settled = vi.fn();
    const queued = run.execute(run.a, second).then((reply) => {
      settled();
      return reply;
    });
    const { id } = await beforeDeadline(nextPrompt.promise, "overlapping write approval");
    run.approval.decide(id, { kind: "allow" });
    await nextTurn();
    expect(settled).not.toHaveBeenCalled();
    expect(executor.starts).toHaveLength(1);
    expect(await journal.unresolved()).toHaveLength(1);

    executor.complete({ status: "unknown" });
    expect(await beforeDeadline(first, "unknown write outcome")).toEqual({ status: "unknown" });
    expect(await beforeDeadline(queued, "queued write denial")).toEqual({ status: "denied" });

    const fresh = { ...second, key: { ...second.key, callId: "third-write" } };
    expect(await beforeDeadline(run.execute(run.a, fresh), "new write denial")).toEqual({
      status: "denied",
    });

    const misdeclared = { ...fresh, key: { ...fresh.key, callId: "write-declared-as-read" } };
    const { plan, facts } = run.prepareWrite(run.a, misdeclared);
    run.prepareAction.mockResolvedValueOnce({ plan: { ...plan, effect: "read" }, facts });
    const unexpectedPrompt = Promise.withResolvers<ApprovalPrompt>();
    run.publish.mockImplementationOnce(unexpectedPrompt.resolve);
    const denied = run.execute(run.a, misdeclared);
    const reply = await beforeDeadline(
      Promise.race([denied, unexpectedPrompt.promise]),
      "denial of a write declared as read",
    );
    expect(reply).toEqual({ status: "denied" });
    expect(run.publish).toHaveBeenCalledTimes(2);
    expect(executor.starts).toHaveLength(1);
    expect(await journal.entries({})).toMatchObject([{ status: "unknown", seq: 1 }]);
    expect(await journal.unresolved()).toHaveLength(1);
  } finally {
    executor.complete({ status: "unknown" });
    await run.session.close();
  }
});

test("two execution services sharing an audit serialize overlapping writes", async ({
  profile,
}) => {
  const journal = await openJournal(profile, "shared-audit");
  const reserve = gate();
  const prepare = journal.prepare.bind(journal);
  const prepareIntent = vi.spyOn(journal, "prepare").mockImplementationOnce(async (...args) => {
    await reserve.wait();
    return prepare(...args);
  });
  const executor = controlledExecutor();
  const run = fixture("shared-audit", journal, executor);
  const executeSecond = run.createRunner();
  const first = run.execute(run.a, request(run.a));

  try {
    await beforeDeadline(run.allow(), "first write approval");
    await beforeDeadline(reserve.entered, "first intent reservation");

    const prompt = Promise.withResolvers<ApprovalPrompt>();
    run.publish.mockImplementationOnce(prompt.resolve);
    const call = { ...request(run.a, "second-write"), input: "/fixture/second-source" };
    const second = executeSecond(run.a, call);
    run.approval.decide((await beforeDeadline(prompt.promise, "second write approval")).id, {
      kind: "allow",
    });
    await nextTurn();
    expect(prepareIntent).toHaveBeenCalledTimes(1);

    reserve.release();
    await beforeDeadline(executor.entered, "first write start");
    await nextTurn();
    expect(executor.starts).toEqual([run.prepareWrite(run.a, request(run.a)).plan]);
    expect(prepareIntent).toHaveBeenCalledTimes(1);

    executor.complete(output);
    expect(await beforeDeadline(first, "first write completion")).toMatchObject({ status: "ok" });
    expect(await beforeDeadline(second, "second write completion")).toMatchObject({ status: "ok" });
    expect(executor.starts).toEqual([
      run.prepareWrite(run.a, request(run.a)).plan,
      run.prepareWrite(run.a, call).plan,
    ]);
  } finally {
    reserve.release();
    executor.complete(output);
    await run.session.close();
  }
});

test("checked SSH matches bind one decision to one call and keep decline feedback private", async ({
  profile,
}) => {
  const journal = await openJournal(profile, "filtered");
  const start = vi.fn(async (_plan: Plan) => output);
  const run = fixture("filtered", journal, { start });
  const call = (id: string) => run.execute(run.a, { ...request(run.a, id), diagnostic: true });
  run.prepareAction.mockImplementation(async (scope, request) => {
    const { plan, facts } = run.prepareWrite(scope, request);
    return {
      facts,
      plan: {
        ...plan,
        effect: "read",
        sshCommand: { text: "exec cat -- '/fixture/.env'", matches: [".env"] },
        action: {
          kind: "ssh",
          targetIds: [prod.id],
          resources: [],
          command: { kind: "checked", toolId: "cat", identity: "fixed" },
        },
      },
    };
  });
  try {
    const first = call("first");
    const duplicate = call("first");
    const prompt = await run.firstPrompt;
    expect(prompt.reasons?.agent).toBe(true);
    expect(prompt.editable).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
    run.approval.decide(prompt.id, { kind: "decline", reason: "fixture feedback" });
    expect(await first).toEqual({
      status: "denied",
      code: "OPERATOR_DECLINED",
      reason: "fixture feedback",
    });
    expect(await duplicate).toEqual({ status: "denied", code: "OPERATOR_DECLINED" });
    expect(await journal.entries({})).toEqual([]);
    const nextPrompt = Promise.withResolvers<ApprovalPrompt>();
    run.publish.mockImplementationOnce(nextPrompt.resolve);
    const second = call("second");
    const repeated = call("second");
    const next = await nextPrompt.promise;
    expect(() => run.approval.decide(prompt.id, { kind: "allow" })).toThrow();
    run.approval.decide(next.id, { kind: "allow" });
    expect((await second).status).toBe("ok");
    expect((await repeated).status).toBe("ok");
    expect(await call("second")).toEqual({ status: "ok" });
    expect(start).toHaveBeenCalledOnce();
    expect(run.publish).toHaveBeenCalledTimes(2);
  } finally {
    await run.session.close();
  }
});

test.for(["text", "matches"] as const)(
  "a change to prepared SSH %s invalidates approval before dispatch",
  async (field, { profile }) => {
    const journal = await openJournal(profile, "ssh-change");
    const start = vi.fn(async (_plan: Plan) => output);
    const run = fixture("ssh-change", journal, { start });
    const call = request(run.a);
    const { plan, facts } = run.prepareWrite(run.a, call);
    const text = "  printf '%s' 'fixture.SSH'\n";
    const command: Plan = {
      ...plan,
      action: {
        kind: "ssh",
        targetIds: [prod.id],
        resources: [],
        command: { kind: "text", text, stdin: "fixture-input" },
      },
      effect: "unknown",
      sshCommand: { text, matches: [".ssh"] },
    };
    const changed =
      field === "text" ? { text: text.trim(), matches: [".ssh"] } : { text, matches: [] };
    run.prepareAction.mockResolvedValueOnce({ plan: command, facts }).mockResolvedValue({
      plan: { ...command, sshCommand: changed },
      facts,
    });
    try {
      const pending = run.execute(run.a, call);
      expect((await run.firstPrompt).text).toBe(text);
      await run.allow();
      expect(await pending).toEqual({ status: "denied" });
      expect(start).not.toHaveBeenCalled();
      expect(JSON.stringify(await journal.entries({}))).not.toMatch(
        /fixture\.SSH|fixture-input|\.ssh/,
      );
    } finally {
      await run.session.close();
    }
  },
);

test.for(["final preparation", "audit finish"] as const)(
  "SSH session close waits for %s and records the outcome",
  async (phase, { profile }) => {
    const journal = await openJournal(profile, "ssh-lifetime");
    const prepareGate = gate();
    const releaseGate = gate();
    const finishGate = gate();
    const finish = vi.fn<Audit["finish"]>(async (intent, outcome) => {
      await finishGate.wait();
      await journal.finish(intent, outcome);
    });
    const fallback = vi.fn(async (_plan: Plan) => output);
    const run = fixture("ssh-lifetime", { ...journal, finish }, { start: fallback });
    const call = request(run.a);
    const { plan, facts } = run.prepareWrite(run.a, call);
    const command: Plan = {
      ...plan,
      action: {
        kind: "ssh",
        targetIds: [prod.id],
        resources: [],
        command: { kind: "text", text: "uptime" },
      },
      effect: "unknown",
    };
    const local = {
      start: vi.fn(async (_plan: Plan) => output),
      release: vi.fn(() => releaseGate.wait()),
    };
    run.prepareAction.mockImplementation(async (_scope, _action, final) => {
      if (!final) return { plan: command, facts };
      await prepareGate.wait();
      return { plan: command, facts, local };
    });

    const pending = run.execute(run.a, call);
    const duplicate = run.execute(run.a, call);
    try {
      await beforeDeadline(run.allow(), "SSH approval");
      await beforeDeadline(prepareGate.entered, "final SSH preparation");
      expect(run.prepareAction.mock.calls).toEqual([
        [run.a, call],
        [run.a, call, true],
      ]);

      if (phase === "audit finish") {
        prepareGate.release();
        await beforeDeadline(releaseGate.entered, "SSH release");
        releaseGate.release();
        await beforeDeadline(finishGate.entered, "SSH audit finish");
      }

      const closed = vi.fn();
      const closing = run.session.close().then(closed);
      await nextTurn();
      expect(closed).not.toHaveBeenCalled();

      if (phase === "final preparation") {
        prepareGate.release();
        await beforeDeadline(releaseGate.entered, "late SSH release");
        await nextTurn();
        expect(closed).not.toHaveBeenCalled();
        expect(finish).not.toHaveBeenCalled();
        releaseGate.release();
        await beforeDeadline(finishGate.entered, "SSH cancellation audit finish");
        await nextTurn();
        expect(closed).not.toHaveBeenCalled();
      }

      const status = phase === "final preparation" ? "notSent" : "ok";
      expect(finish).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({ status }),
      );
      const [intent] = finish.mock.calls[0]!;
      const before = await openJournal(profile, "ssh-lifetime");
      expect(await before.lookup(intent.key)).toMatchObject({ kind: "intent" });
      finishGate.release();
      await beforeDeadline(closing, "SSH session close");

      const after = await openJournal(profile, "ssh-lifetime");
      expect(await after.lookup(intent.key)).toMatchObject({ kind: "final", status });
      expect(await after.unresolved()).toEqual([]);
      expect(await beforeDeadline(Promise.all([pending, duplicate]), "SSH replies")).toEqual([
        { status: "denied" },
        { status: "denied" },
      ]);
      expect(local.release).toHaveBeenCalledTimes(1);
      expect(local.start).toHaveBeenCalledTimes(phase === "final preparation" ? 0 : 1);
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      prepareGate.release();
      releaseGate.release();
      finishGate.release();
      await beforeDeadline(
        Promise.all([pending, duplicate, run.session.close()]),
        "SSH test cleanup",
      );
    }
  },
);

test("a lost effect remains unknown and blocks another write after reopening", async ({
  profile,
}) => {
  const finishGate = gate();
  const journal = await openJournal(profile, "lost");
  const executor = controlledExecutor();
  const original = fixture(
    "lost",
    {
      ...journal,
      async finish(...args: Parameters<Audit["finish"]>) {
        await finishGate.wait();
        await journal.finish(...args);
      },
    },
    executor,
  );
  const call = request(original.a);
  const pending = original.execute(original.a, call);
  await original.allow();
  await executor.entered;
  executor.complete({ status: "unknown" });
  await finishGate.entered;
  const closing = original.session.close();
  try {
    expect(executor.starts).toHaveLength(1);
    const reopened = await openJournal(profile, "recovered");
    expect(await reopened.unresolved()).toHaveLength(1);
    const retryExecutor = controlledExecutor();
    const retry = fixture("recovered", reopened, retryExecutor, { originalScope: original.a });
    expect(retry.a.chatId).not.toBe(original.a.chatId);
    expect(await retry.execute(retry.a, call)).toMatchObject({ status: "unknown" });
    expect(await retry.execute(retry.a, { ...call, input: "/fixture/changed" })).toMatchObject({
      code: "ID_REUSED",
    });
    const missing = { ...call, key: { ...call.key, callId: "old-missing" } };
    expect(await retry.execute(retry.a, missing)).toMatchObject({ status: "denied" });
    expect(await retry.execute(retry.a, request(retry.a, "other-call"))).toMatchObject({
      status: "denied",
    });
    expect(retryExecutor.starts).toHaveLength(0);
  } finally {
    finishGate.release();
    await closing;
    expect(await pending).toMatchObject({ status: "unknown" });
  }
  expect(await journal.entries({})).toMatchObject([{ status: "unknown", seq: 1 }]);
  expect(await journal.unresolved()).toHaveLength(1);
});

test("after a lost RPC response, a durable outcome is replayed without output", async ({
  profile,
}) => {
  const responseGate = gate();
  const journal = await openJournal(profile, "completed");
  const executor = controlledExecutor();
  const original = fixture(
    "completed",
    {
      ...journal,
      async finish(...args: Parameters<Audit["finish"]>) {
        await journal.finish(...args);
        await responseGate.wait();
      },
    },
    executor,
  );
  const call = request(original.a);
  const pending = original.execute(original.a, call);
  await original.allow();
  await executor.entered;
  executor.complete(output);
  await responseGate.entered;
  const closing = original.session.closeChat(original.a.chatId);
  try {
    expect(await journal.entries({})).toMatchObject([{ status: "ok", seq: 1 }]);
    expect(await journal.unresolved()).toEqual([]);
    expect(original.session.current(original.b)).toBe(true);
    const retryExecutor = controlledExecutor();
    const reopened = await openJournal(profile, "after-rpc-loss");
    const lookup = vi.spyOn(reopened, "lookup");
    const retry = fixture("after-rpc-loss", reopened, retryExecutor, { originalScope: original.a });
    expect(retry.a.chatId).not.toBe(original.a.chatId);
    const reply = await retry.execute(retry.a, call);
    expect(reply).toMatchObject({ status: "ok" });
    expect(reply).not.toHaveProperty("output");
    expect(await retry.execute(retry.a, { ...call, input: "/fixture/changed" })).toMatchObject({
      code: "ID_REUSED",
    });
    lookup.mockClear();
    const foreign = await retry.execute(retry.b, call);
    expect(foreign).toMatchObject({ status: "denied" });
    expect(foreign).not.toHaveProperty("output");
    const foreignOrigin = await retry.execute(retry.a, {
      ...call,
      key: { ...call.key, chatId: original.b.chatId },
    });
    expect(foreignOrigin).toMatchObject({ status: "denied" });
    expect(foreignOrigin).not.toHaveProperty("output");
    expect(lookup).not.toHaveBeenCalled();
    expect(retryExecutor.starts).toHaveLength(0);
  } finally {
    responseGate.release();
    await closing;
    expect(await pending).not.toHaveProperty("output");
  }
});

test("a synchronous executor rejection never confirms a dispatch", async ({ profile }) => {
  const journal = await openJournal(profile, "start-refused");
  const start = vi.fn(() => {
    throw new Error("fixture refused before sending");
  });
  const sent = vi.spyOn(journal, "sent");
  const run = fixture("start-refused", { ...journal, sent }, { start });
  const pending = run.execute(run.a, request(run.a));
  await run.allow();
  expect(await pending).toMatchObject({ status: "notSent" });
  expect(start).toHaveBeenCalledTimes(1);
  expect(sent).not.toHaveBeenCalled();
  expect(await journal.entries({})).toEqual([]);
  expect(await journal.unresolved()).toEqual([]);
});

test("an audit write failure prevents the executor from starting", async ({ profile }) => {
  const journal = await openJournal(profile, "audit-refused", 0);
  const executor = controlledExecutor();
  const run = fixture("audit-refused", journal, executor);
  const pending = run.execute(run.a, request(run.a));
  await run.allow();
  expect(await pending).toMatchObject({ code: "AUDIT_IO" });
  expect(executor.starts).toHaveLength(0);
  expect(await journal.entries({})).toEqual([]);
  expect(await journal.unresolved()).toEqual([]);
});
