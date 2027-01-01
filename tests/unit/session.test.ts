import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { createApproval } from "../../src/application/approval";
import { createSession } from "../../src/application/session";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import type { Plan } from "../../src/domain/action";
import { isSessionView } from "../../src/contracts/session";
import { pendingRequest, prod, stage, submitInvalidCommand, targets } from "../fixtures/session";

test("A B revoke regrant", async () => {
  const session = createSession(targets, "test-session");
  const a = session.openChat("A");
  const b = session.openChat("B");
  session.setServers(a, [prod.id, stage.id]);
  session.setServers(b, [stage.id]);
  const oldScopeA = session.scope(a);
  const scopeB = session.scope(b);
  const revoked = vi.fn();
  oldScopeA.signal.subscribe(revoked);
  const removedListener = vi.fn();
  oldScopeA.signal.subscribe(removedListener)();
  const revokedResource = Promise.withResolvers<void>();
  session.own(oldScopeA, async () => revokedResource.resolve());

  session.setServers(a, [stage.id]);
  session.setServers(a, [prod.id, stage.id]);
  const scopeA = session.scope(a);
  const validOldBeforeClose = session.current(oldScopeA);
  const validNewBeforeClose = session.current(scopeA);
  expect([validOldBeforeClose, validNewBeforeClose]).toEqual([false, true]);
  expect(oldScopeA).toMatchObject({ sessionId: "test-session", chatId: a });
  expect(oldScopeA.signal.revoked).toBe(true);
  expect(scopeA.signal.revoked).toBe(false);
  expect(revoked).toHaveBeenCalledOnce();
  expect(removedListener).not.toHaveBeenCalled();
  await revokedResource.promise;
  expect(await session.requestContainer(oldScopeA, stage.id, "nginx")).toBe(false);

  const cleanupError = new Error("test cleanup failure");
  const cleanupEntered = Promise.withResolvers<void>();
  const finishCleanup = Promise.withResolvers<void>();
  const finishCreation = Promise.withResolvers<void>();
  const lateClosed = Promise.withResolvers<void>();
  let liveResourcesA = 1;
  let liveResourcesB = 1;
  let lateCloses = 0;
  session.own(scopeA, async () => {
    throw cleanupError;
  });
  session.own(scopeA, async () => {
    cleanupEntered.resolve();
    await finishCleanup.promise;
    liveResourcesA -= 1;
  });
  session.own(scopeB, async () => {
    liveResourcesB -= 1;
  });
  const creating = finishCreation.promise.then(() => {
    liveResourcesA += 1;
    session.own(scopeA, async () => {
      lateCloses += 1;
      liveResourcesA -= 1;
      lateClosed.resolve();
    });
  });

  const closing = session.closeChat(a).then(
    () => undefined,
    (error: unknown) => {
      expect(liveResourcesA).toBe(0);
      return error;
    },
  );
  await cleanupEntered.promise;
  expect(session.current(scopeA)).toBe(false);
  finishCleanup.resolve();
  const error = await closing;
  expect(error).toBeInstanceOf(AggregateError);
  expect(error).toHaveProperty("errors", [cleanupError]);
  finishCreation.resolve();
  await creating;
  await lateClosed.promise;
  expect(session.snapshot().chats.map(({ id }) => id)).toEqual([b]);
  expect(session.current(scopeB)).toBe(true);
  expect([lateCloses, liveResourcesA, liveResourcesB]).toEqual([1, 0, 1]);
  await session.close();
  expect(session.current(scopeB)).toBe(false);
  expect([lateCloses, liveResourcesA, liveResourcesB]).toEqual([1, 0, 0]);
});

test("diagnostic operation scopes follow only the bound targets across selection changes", async () => {
  const session = createSession({ status: "ready", revision: 1, targets });
  const a = session.openChat("A");
  const b = session.openChat("B");
  const select = (chatId: string, ids: string[]) =>
    session.setServers(chatId, ids, session.snapshot().revision);
  select(a, [prod.id, stage.id]);
  select(b, [prod.id]);
  const context = session.contextScope(a);
  const first = session.actionScope(context, [prod.alias])!;
  const second = session.actionScope(context, [stage.alias])!;
  const pair = session.actionScope(context, [prod.alias, stage.alias])!;
  const elsewhere = session.actionScope(session.contextScope(b), [prod.alias])!;
  const release = vi.fn(async () => {});
  session.own(second, release);
  session.updateTargets({ status: "ready", revision: 2, targets: [stage] });
  expect(context.signal.revoked).toBe(false);
  expect([first, pair, elsewhere].every((scope) => scope.signal.revoked)).toBe(true);
  expect(session.current(second)).toBe(true);
  expect(session.authorizedTargets(second)).toEqual(new Set([stage.id]));
  expect(release).not.toHaveBeenCalled();
  session.updateTargets({ status: "ready", revision: 3, targets });
  select(a, [prod.id, stage.id]);
  expect(session.actionScope(context, [prod.alias])).not.toBe(first);
  expect(session.current(first)).toBe(false);
  expect(session.actionScope(context, [stage.alias])).toBe(second);
  await session.close();
  expect(release).toHaveBeenCalledOnce();
});

test("session close waits for cleanup registered after chat close and reports its error", async () => {
  const session = createSession(targets);
  const a = session.openChat("A");
  const oldScope = session.scope(a);
  await session.closeChat(a);

  const cleanupEntered = Promise.withResolvers<void>();
  const finishCleanup = Promise.withResolvers<void>();
  const cleanupError = new Error("late cleanup failure");
  const release = vi.fn(async () => {
    cleanupEntered.resolve();
    await finishCleanup.promise;
    throw cleanupError;
  });
  session.own(oldScope, release);

  const outcome = session.close().then(
    () => undefined,
    (error: unknown) => error,
  );
  const pending = Symbol("pending");
  try {
    await cleanupEntered.promise;
    expect(await Promise.race([outcome, nextTurn(pending)])).toBe(pending);
  } finally {
    finishCleanup.resolve();
  }
  const error = await outcome;
  expect(error).toBeInstanceOf(AggregateError);
  expect(error).toHaveProperty("errors", [cleanupError]);
  expect(release).toHaveBeenCalledOnce();
});

test("container decisions follow the chat, server and container instance", async () => {
  const session = createSession(targets);
  const a = session.openChat("A");
  const b = session.openChat("B");
  session.setServers(a, [prod.id, stage.id]);
  session.setServers(b, [stage.id]);
  const scopeA = session.scope(a);
  const scopeB = session.scope(b);
  const nginx = "nginx";
  const replacement = "nginx-recreated";
  const containerPrompts: string[] = [];
  const seen = new Set<string>();
  const unsubscribe = session.onChange(() => {
    for (const chat of session.snapshot().chats) {
      for (const request of chat.containerRequests) {
        if (!seen.has(request.requestId)) {
          seen.add(request.requestId);
          containerPrompts.push(`${chat.title}/${request.serverId}/${request.containerId}`);
        }
      }
    }
  });

  const firstA = session.requestContainer(scopeA, stage.id, nginx);
  const concurrentA = session.requestContainer(scopeA, stage.id, nginx);
  const requestA = await pendingRequest(session, a, stage.id, nginx);
  const firstB = session.requestContainer(scopeB, stage.id, nginx);
  const requestB = await pendingRequest(session, b, stage.id, nginx);
  expect(requestA).not.toBe(requestB);
  expect(containerPrompts).toHaveLength(2);
  session.decideContainer(requestA, true);
  session.decideContainer(requestB, false);
  const [stageA, joinedA, stageB] = await Promise.all([firstA, concurrentA, firstB]);
  const repeatA = await session.requestContainer(scopeA, stage.id, nginx);
  const repeatB = await session.requestContainer(scopeB, stage.id, nginx);
  expect([stageA, joinedA, repeatA, stageB, repeatB]).toEqual([true, true, true, false, false]);

  const prodA = session.requestContainer(scopeA, prod.id, nginx);
  session.decideContainer(await pendingRequest(session, a, prod.id, nginx), true);
  expect(await prodA).toBe(true);
  expect(containerPrompts).toEqual([`A/stage/${nginx}`, `B/stage/${nginx}`, `A/prod/${nginx}`]);

  const newInstance = session.requestContainer(scopeA, stage.id, replacement);
  session.decideContainer(await pendingRequest(session, a, stage.id, replacement), false);
  expect(await newInstance).toBe(false);
  expect(containerPrompts.at(-1)).toBe(`A/stage/${replacement}`);
  expect(session.snapshot().chats.flatMap((chat) => chat.containerRequests)).toEqual([]);
  unsubscribe();
  await session.close();
});

test("only selected target IDs from the trusted registry can request approval", async () => {
  const session = createSession(targets);
  const a = session.openChat("A");
  const beforeSelection = session.snapshot();
  expect(beforeSelection.chats).toEqual([
    { id: a, title: "A", serverIds: [], containerRequests: [] },
  ]);
  const changed = vi.fn();
  const unsubscribe = session.onChange(changed);
  expect(await session.requestContainer(session.scope(a), stage.id, "nginx")).toBe(false);
  for (const unknown of [stage.alias, "unregistered"]) {
    submitInvalidCommand(() => session.setServers(a, [unknown]));
    expect(await session.requestContainer(session.scope(a), unknown, "nginx")).toBe(false);
    expect(session.snapshot().chats).toEqual(beforeSelection.chats);
  }
  expect(changed).not.toHaveBeenCalled();

  session.setServers(a, [stage.id]);
  expect(session.snapshot().revision).toBeGreaterThan(beforeSelection.revision);
  expect(session.snapshot().chats[0]?.serverIds).toEqual([stage.id]);
  expect(beforeSelection.chats[0]?.serverIds).toEqual([]);
  expect(changed).toHaveBeenCalled();
  unsubscribe();
  changed.mockClear();
  await session.close();
  expect(changed).not.toHaveBeenCalled();

  const empty = createSession([]);
  expect(empty.snapshot().sessionId).not.toBe(beforeSelection.sessionId);
  const chat = empty.openChat("Empty registry");
  submitInvalidCommand(() => empty.setServers(chat, [stage.id]));
  expect(await empty.requestContainer(empty.scope(chat), stage.id, "nginx")).toBe(false);
  expect(empty.snapshot().chats[0]?.serverIds).toEqual([]);
  await empty.close();
});

test.each([
  { kind: "blank after trimming", containerId: " \t\n" },
  { kind: "longer than 256 characters", containerId: "x".repeat(257) },
])("rejects a container ID that is $kind", async ({ containerId }) => {
  const session = createSession(targets);
  const a = session.openChat("A");
  session.setServers(a, [stage.id]);
  const before = session.snapshot();
  const changed = vi.fn();
  session.onChange(changed);

  try {
    const requested = session.requestContainer(session.scope(a), stage.id, containerId);
    const after = session.snapshot();
    expect(isSessionView(after)).toBe(true);
    expect(after).toEqual(before);
    await expect(requested).resolves.toBe(false);
    expect(session.snapshot()).toEqual(before);
    expect(changed).not.toHaveBeenCalled();
  } finally {
    await session.close();
  }
});

test("revoking a server clears its decisions and settles all pending callers", async () => {
  const session = createSession(targets);
  const a = session.openChat("A");
  session.setServers(a, [stage.id]);
  const scope = session.scope(a);
  const allowed = session.requestContainer(scope, stage.id, "already-allowed");
  session.decideContainer(await pendingRequest(session, a, stage.id, "already-allowed"), true);
  expect(await allowed).toBe(true);
  const first = session.requestContainer(scope, stage.id, "nginx");
  const joined = session.requestContainer(scope, stage.id, "nginx");
  const obsoleteRequest = await pendingRequest(session, a, stage.id, "nginx");

  session.setServers(a, []);
  expect(await Promise.all([first, joined])).toEqual([false, false]);
  expect(session.snapshot().chats[0]?.containerRequests).toEqual([]);
  session.setServers(a, [stage.id]);
  const fresh = session.scope(a);
  const newAttempt = session.requestContainer(fresh, stage.id, "nginx");
  const freshRequest = await pendingRequest(session, a, stage.id, "nginx");
  expect(freshRequest).not.toBe(obsoleteRequest);
  submitInvalidCommand(() => session.decideContainer(obsoleteRequest, true));
  session.decideContainer(freshRequest, false);
  expect(await newAttempt).toBe(false);

  const formerlyAllowed = session.requestContainer(fresh, stage.id, "already-allowed");
  session.decideContainer(await pendingRequest(session, a, stage.id, "already-allowed"), false);
  expect(await formerlyAllowed).toBe(false);
  const closingRequest = session.requestContainer(fresh, stage.id, "closing");
  await pendingRequest(session, a, stage.id, "closing");
  await session.closeChat(a);
  expect(await closingRequest).toBe(false);
  await session.close();
});

test("a container request expires without retaining a decision", async () => {
  vi.useFakeTimers();
  const session = createSession(targets, "container-timeout");
  try {
    const chat = session.openChat("A");
    session.setServers(chat, [stage.id]);
    const scope = session.scope(chat);
    const container = "1".repeat(64);
    const first = session.requestContainer(scope, stage.id, container);
    const expired = await pendingRequest(session, chat, stage.id, container);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await first).toBe(false);
    expect(() => session.decideContainer(expired, true)).toThrow();
    expect(session.snapshot().chats[0]?.containerRequests).toEqual([]);

    const next = session.requestContainer(scope, stage.id, container);
    const request = await pendingRequest(session, chat, stage.id, container);
    expect(request).not.toBe(expired);
    session.decideContainer(request, true);
    expect(await next).toBe(true);
  } finally {
    await session.close();
    vi.useRealTimers();
  }
});

test("import revisions revoke affected chats and reject a stale selection after alias return", async () => {
  const session = createSession({ status: "loading", revision: 0, targets: [] });
  const first = session.openChat("A");
  const second = session.openChat("B");
  const independent = session.openChat("C");
  const select = (chat: string, ...ids: string[]) =>
    session.setServers(chat, ids, session.snapshot().revision);
  const view = () => session.snapshot().chats.map(({ serverIds }) => serverIds);

  expect(view()).toEqual([[], [], []]);
  expect(() => select(first, stage.id)).toThrow();
  session.updateTargets({ status: "ready", revision: 1, targets });
  select(first, stage.id);
  select(second, stage.id);
  select(independent, prod.id);
  const firstScope = session.scope(first);
  const secondScope = session.scope(second);
  const independentScope = session.scope(independent);
  expect(session.selectedAliases(firstScope)).toEqual([stage.alias]);

  const close = vi.fn(async () => {});
  session.own(secondScope, close);
  session.updateTargets({ status: "ready", revision: 2, targets });
  expect(session.scope(first)).toBe(firstScope);
  expect(session.scope(second)).toBe(secondScope);
  select(first);
  expect(view()).toEqual([[], [stage.id], [prod.id]]);
  expect(session.current(secondScope)).toBe(true);

  const seen = session.snapshot().revision;
  const pending = session.requestContainer(secondScope, stage.id, "nginx");
  const request = await pendingRequest(session, second, stage.id, "nginx");
  select(first, stage.id);
  session.updateTargets({
    status: "ready",
    revision: 3,
    targets: [prod, { id: "renamed", alias: "renamed" }],
  });
  expect(view()).toEqual([[], [], [prod.id]]);
  expect(session.current(secondScope)).toBe(false);
  expect(session.current(independentScope)).toBe(true);
  expect(await pending).toBe(false);
  expect(close).toHaveBeenCalledOnce();
  expect(() => session.decideContainer(request, true)).toThrow();
  session.updateTargets({ status: "ready", revision: 4, targets });
  session.updateTargets({ status: "ready", revision: 3, targets: [] });
  expect(() => session.setServers(second, [stage.id], seen)).toThrow();
  expect(() => session.setServers(second, [stage.id])).toThrow();
  expect(view()).toEqual([[], [], [prod.id]]);
  select(second, stage.id);
  expect(view()).toEqual([[], [stage.id], [prod.id]]);
  await session.close();
});

test("import failure preserves checked aliases and suppresses approvals until a fresh attempt", async () => {
  const session = createSession({ status: "ready", revision: 1, targets });
  const a = session.openChat("A");
  const b = session.openChat("B");
  session.setServers(a, [stage.id], session.snapshot().revision);
  session.setServers(b, [prod.id], session.snapshot().revision);
  const old = session.scope(a);
  const context = session.contextScope(a);
  const close = vi.fn(async () => {});
  session.own(old, close);
  expect(session.actionScope(context)).toBe(old);
  const plan: Plan = {
    scope: old,
    callId: "fixture",
    utilityVersion: "1",
    effect: "unknown",
    delivery: "private",
    action: {
      kind: "ssh",
      targetIds: [stage.id],
      resources: [],
      command: { kind: "text", text: "fixture" },
    },
  };
  const published = Promise.withResolvers<ApprovalPrompt>();
  const dismiss = vi.fn();
  let verdict: "auto" | "confirm" = "auto";
  const approval = createApproval({
    current: session.current,
    binding: () => ({ documentId: 1, routeRevision: 1 }),
    evaluate: () => verdict,
    revise: () => undefined,
    publish: published.resolve,
    dismiss,
    onChange: session.onChange,
    maxPending: 1,
    timeoutMs: 1000,
  });
  const issued = await approval.propose(plan);
  if (issued.kind !== "approved") throw new Error("Missing ticket");
  verdict = "confirm";
  const pending = approval.propose(plan);
  const prompt = await published.promise;
  session.updateTargets({ status: "unavailable", revision: 2, reason: "unreadable", targets });
  const paused = session.snapshot();
  expect(isSessionView(paused)).toBe(true);
  expect(paused.chats.map(({ serverIds }) => serverIds)).toEqual([[stage.id], [prod.id]]);
  expect(await pending).toEqual({ kind: "deny" });
  expect(dismiss).toHaveBeenCalledWith(prompt.id);
  expect(() => session.setServers(a, [stage.id, prod.id], paused.revision)).toThrow();
  const suspendedScope = session.scope(a);
  expect(session.actionScope(context)).toBeUndefined();
  expect(context.signal.revoked).toBe(false);
  expect(close).not.toHaveBeenCalled();
  expect(await approval.propose({ ...plan, scope: suspendedScope })).toEqual({ kind: "deny" });
  session.setServers(b, [], paused.revision);
  session.updateTargets({ status: "ready", revision: 3, targets });
  expect(session.current(suspendedScope)).toBe(false);
  expect(session.contextScope(a)).toBe(context);
  expect(session.actionScope(context)).toBe(session.scope(a));
  expect(session.actionScope(context)).not.toBe(old);
  expect(close).not.toHaveBeenCalled();
  expect(session.selectedAliases(session.scope(a))).toEqual([stage.alias]);
  expect(session.selectedAliases(session.scope(b))).toEqual([]);
  expect(approval.consume(issued.ticket, issued.plan)).toBe(false);
  expect(dismiss).toHaveBeenCalledOnce();
  await session.close();
  expect(close).toHaveBeenCalledOnce();
});

test("cancels shared container waiters by chat without revoking unrelated grants", async () => {
  const session = createSession(targets);
  const a = session.openChat("A");
  const b = session.openChat("B");
  for (const id of [a, b]) session.setServers(id, [prod.id, stage.id]);
  const request = (id: string) => session.requestContainer(session.scope(id), prod.id, "nginx");
  const waiting = [request(a), request(a)];
  const other = request(b);
  const stale = await pendingRequest(session, a, prod.id, "nginx");
  session.cancelApprovals(a);
  expect(await Promise.all(waiting)).toEqual([false, false]);
  const fresh = request(a);
  const next = await pendingRequest(session, a, prod.id, "nginx");
  expect(next).not.toBe(stale);
  expect(() => session.decideContainer(stale, true)).toThrow();
  session.decideContainer(next, false);
  session.decideContainer(await pendingRequest(session, b, prod.id, "nginx"), true);
  expect(await Promise.all([fresh, other])).toEqual([false, true]);
  await session.close();
});
