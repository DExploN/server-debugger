import { createForms } from "../../src/application/plugins/forms";
import { createWorkbenchApproval } from "../../src/main/approval";
import { expect, test, vi } from "vitest";
import { createApproval } from "../../src/application/approval";
import { createSession } from "../../src/application/session";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import { templateKey } from "../../src/domain/action";
import type { Action, Plan } from "../../src/domain/action";
import { evaluate } from "../../src/domain/policy";
import type { Facts } from "../../src/domain/policy";
import { gate } from "../fixtures/gate";
import { prod, stage, submitInvalidCommand, targets } from "../fixtures/session";

const warning =
  "Не удалось проверить все действия скрипта. Он может изменить данные или обратиться к ресурсам, закрытым для этого чата. Подтверждение разрешит один запуск.";

type SshPlan = Plan & { action: Extract<Plan["action"], { kind: "ssh" }> };
type Resolution = Awaited<ReturnType<ReturnType<typeof createApproval>["propose"]>>;
type FixtureOptions = Partial<
  Pick<
    Parameters<typeof createApproval>[0],
    "binding" | "revise" | "maxPending" | "timeoutMs" | "allowTemplate"
  > &
    Pick<Facts, "isTemplateAllowed"> &
    Pick<Facts["grants"], "containerDecisions">
>;

function approved(result: Resolution) {
  expect(result.kind).toBe("approved");
  if (result.kind !== "approved") throw new Error("Expected an approved plan");
  return result;
}

function setup(
  onPublish?: (prompt: ApprovalPrompt) => void | Promise<void>,
  options: FixtureOptions = {},
) {
  const session = createSession(targets);
  const a = session.openChat("A");
  const b = session.openChat("B");
  session.setServers(a, [prod.id, stage.id]);
  session.setServers(b, [stage.id]);
  let activeChat = a;
  let documentId = 0;
  let routeRevision = 0;
  let call = 0;
  let published = Promise.withResolvers<void>();
  let read = 0;
  const prompts: ApprovalPrompt[] = [];
  const actualTexts: string[] = [];
  const approval = createApproval({
    onCancelApproval: session.onCancelApproval,
    current: (scope: Plan["scope"]) => session.current(scope),
    binding:
      options.binding ??
      ((plan: Plan) => {
        if (plan.scope.chatId === activeChat) return { documentId, routeRevision };
      }),
    evaluate(plan: Plan) {
      const chat = session.snapshot().chats.find(({ id }) => id === plan.scope.chatId);
      return evaluate(plan, {
        targetIds: new Set(targets.map(({ id }) => id)),
        grants: {
          serverIds: new Set(chat?.serverIds),
          containerDecisions: options.containerDecisions ?? new Map(),
        },
        resourceAccess: (resource) =>
          resource.kind === "file" && resource.path === "/closed/private" ? "deny" : "allow",
        isTemplateAllowed: options.isTemplateAllowed ?? (() => false),
      });
    },
    revise:
      options.revise ??
      ((plan: Plan, input: unknown): Plan | undefined => {
        if (plan.action.kind !== "ssh" || typeof input !== "string" || !input.trim()) return;
        return { ...plan, action: { ...plan.action, command: { kind: "text", text: input } } };
      }),
    publish(prompt: ApprovalPrompt) {
      prompts.push(prompt);
      published.resolve();
      published = Promise.withResolvers<void>();
      return onPublish?.(prompt);
    },
    ...(options.allowTemplate && { allowTemplate: options.allowTemplate }),
    maxPending: options.maxPending ?? 2,
    timeoutMs: options.timeoutMs ?? 1_000,
  });

  return {
    session,
    a,
    b,
    select(this: void, chatId: string) {
      activeChat = chatId;
      documentId += 1;
    },
    reroute(this: void) {
      routeRevision += 1;
    },
    approval,
    prompts,
    actualTexts,
    plan(this: void, text: string): SshPlan {
      return {
        scope: session.scope(activeChat),
        callId: `call-${++call}`,
        utilityVersion: "1",
        action: {
          kind: "ssh",
          targetIds: [stage.id],
          resources: [],
          command: { kind: "text", text },
        },
        effect: "unknown",
        delivery: "agent",
      };
    },
    async nextPrompt(this: void) {
      if (read === prompts.length) await published.promise;
      const prompt = prompts[read++];
      if (!prompt) throw new Error("Expected an approval prompt");
      return prompt;
    },
    start(this: void, ticket: ReturnType<typeof approved>["ticket"], plan: Plan) {
      const used = approval.consume(ticket, plan);
      if (used && plan.action.kind === "ssh" && plan.action.command.kind === "text") {
        actualTexts.push(plan.action.command.text);
      }
      return used;
    },
  };
}

test("edit revoke race and duplicate approval", async () => {
  const { approval, actualTexts, plan, nextPrompt, session, a, b, select, start } = setup();
  const original = plan("hostname");
  const proposed = approval.propose(original);
  const first = await nextPrompt();
  expect(first).toMatchObject({
    text: "hostname",
    targetIds: [stage.id],
    effect: "unknown",
    delivery: "agent",
  });

  approval.decide(first.id, { kind: "edit", input: "whoami" });
  const edited = await nextPrompt();
  expect(edited).toMatchObject({ text: "whoami", targetIds: [stage.id] });
  expect(edited.id).not.toBe(first.id);
  submitInvalidCommand(() => approval.decide(first.id, { kind: "allow" }));
  approval.decide(edited.id, { kind: "allow" });
  submitInvalidCommand(() => approval.decide(edited.id, { kind: "allow" }));

  const review = approved(await proposed);
  expect(review.plan.action).toMatchObject({ command: { kind: "text", text: "whoami" } });
  const forged = { ...review.ticket } as typeof review.ticket;
  const forgedUsed = start(forged, review.plan);
  const race = gate();
  const contender = async () => {
    await race.wait();
    return start(review.ticket, review.plan);
  };
  const attempts = [contender(), contender()];
  await race.entered;
  expect(actualTexts).toEqual([]);
  race.release();
  expect((await Promise.all(attempts)).filter(Boolean)).toEqual([true]);
  expect(actualTexts).toEqual(["whoami"]);

  // Use a fresh ticket so a rejection cannot be explained by earlier consumption.
  const secondOriginal = plan("hostname");
  const originalCheck = approval.propose(secondOriginal);
  approval.decide((await nextPrompt()).id, { kind: "edit", input: "whoami" });
  approval.decide((await nextPrompt()).id, { kind: "allow" });
  const oldUsed = start(approved(await originalCheck).ticket, secondOriginal);

  const awaitingTicket = approval.propose(plan("hostname"));
  approval.decide((await nextPrompt()).id, { kind: "allow" });
  const held = approved(await awaitingTicket);
  const awaitingPrompt = approval.propose(plan("whoami"));
  const heldPrompt = await nextPrompt();

  const beforeStart = gate();
  const delayedStart = async () => {
    await beforeStart.wait();
    return start(held.ticket, held.plan);
  };
  const staleTicket = delayedStart();
  await beforeStart.entered;
  select(b);
  select(a);
  session.setServers(a, [prod.id]);
  session.setServers(a, [prod.id, stage.id]);
  expect(await awaitingPrompt).toMatchObject({ kind: "deny" });
  expect(approval.pendingCount()).toBe(0);
  submitInvalidCommand(() => approval.decide(heldPrompt.id, { kind: "allow" }));
  beforeStart.release();

  const revokedUsed = await staleTicket;
  expect([oldUsed, revokedUsed, forgedUsed]).toEqual([false, false, false]);
  expect(actualTexts).toEqual(["whoami"]);
  expect(approval.pendingCount()).toBe(0);

  const fresh = approval.propose(plan("whoami"));
  approval.decide((await nextPrompt()).id, { kind: "allow" });
  const freshReview = approved(await fresh);
  expect(start(freshReview.ticket, freshReview.plan)).toBe(true);
  expect(actualTexts).toEqual(["whoami", "whoami"]);
  expect(approval.pendingCount()).toBe(0);
});

test("warns on each unknown script and gives no ticket for denial", async () => {
  const { approval, actualTexts, plan, nextPrompt, prompts, start } = setup();
  const script = plan("/opt/diagnostics.sh");
  const first = approval.propose({ ...script, approved: true } as Plan);
  const firstPrompt = await nextPrompt();
  expect(actualTexts).toEqual([]);
  expect(firstPrompt.warning).toBe(warning);
  approval.decide(firstPrompt.id, { kind: "allow" });
  const review = approved(await first);
  expect(start(review.ticket, review.plan)).toBe(true);

  const second = approval.propose({ ...script, callId: "script-retry" });
  const secondPrompt = await nextPrompt();
  expect(secondPrompt.warning).toBe(warning);
  expect(secondPrompt.id).not.toBe(firstPrompt.id);
  approval.decide(secondPrompt.id, { kind: "deny" });
  expect(await second).toMatchObject({ kind: "deny" });

  const forbidden = plan("cat /closed/private");
  expect(
    await approval.propose({
      ...forbidden,
      action: {
        ...forbidden.action,
        resources: [{ kind: "file", targetId: stage.id, path: "/closed/private", access: "read" }],
      },
    }),
  ).toMatchObject({ kind: "deny" });
  expect(prompts).toHaveLength(2);

  expect(actualTexts).toEqual(["/opt/diagnostics.sh"]);
  expect(approval.pendingCount()).toBe(0);
});

test("rechecks raw edits and rejects an edit denied by the policy", async () => {
  const { approval, plan, nextPrompt, prompts, actualTexts } = setup();
  const malformed = approval.propose(plan("hostname"));
  approval.decide((await nextPrompt()).id, { kind: "edit", input: { text: "whoami" } });
  expect(await malformed).toMatchObject({ kind: "deny" });

  const denied = approval.propose(plan("hostname"));
  approval.decide((await nextPrompt()).id, { kind: "edit", input: "cat /closed/private" });
  expect(await denied).toMatchObject({ kind: "deny" });
  expect(prompts).toHaveLength(2);
  expect(actualTexts).toEqual([]);
  expect(approval.pendingCount()).toBe(0);
});

test.each(["document", "route", "scope"] as const)(
  "rejects stale buttons and tickets after a %s change",
  async (changed) => {
    const { approval, plan, nextPrompt, select, reroute, session, a, b, start, actualTexts } =
      setup();
    const ticketRequest = approval.propose(plan("hostname"));
    approval.decide((await nextPrompt()).id, { kind: "allow" });
    const review = approved(await ticketRequest);
    const pending = approval.propose(plan("whoami"));
    const button = await nextPrompt();

    if (changed === "document") {
      select(b);
      select(a);
    } else if (changed === "route") {
      reroute();
    } else {
      session.setServers(a, [prod.id]);
      session.setServers(a, [prod.id, stage.id]);
    }
    submitInvalidCommand(() => approval.decide(button.id, { kind: "allow" }));
    expect(await pending).toMatchObject({ kind: "deny" });
    expect(start(review.ticket, review.plan)).toBe(false);
    expect(actualTexts).toEqual([]);
    expect(approval.pendingCount()).toBe(0);
  },
);

test.each<[string, (plan: Plan) => Plan]>([
  ["call", (plan) => ({ ...plan, callId: "other-call" })],
  ["utility version", (plan) => ({ ...plan, utilityVersion: "2" })],
  ["delivery", (plan) => ({ ...plan, delivery: "private" })],
  ["effect", (plan) => ({ ...plan, effect: "write" })],
  [
    "targets and resources",
    (plan) => ({
      ...plan,
      action: {
        ...plan.action,
        targetIds: [stage.id],
        resources: plan.action.resources.filter(({ targetId }) => targetId === stage.id),
      },
    }),
  ],
  [
    "arguments",
    (plan) => {
      if (plan.action.kind !== "ssh") throw new Error("Expected SSH");
      return {
        ...plan,
        action: { ...plan.action, command: { kind: "text", text: "echo revised" } },
      };
    },
  ],
])("binds an unused ticket to the reviewed %s", async (_field, change) => {
  const { approval, plan, nextPrompt } = setup();
  const original = plan("echo original");
  const reviewed: Plan = {
    ...original,
    action: {
      ...original.action,
      targetIds: [stage.id, prod.id],
      resources: targets.map(({ id }) => ({
        kind: "file",
        targetId: id,
        path: "/logs/file",
        access: "read",
      })),
    },
  };
  const proposed = approval.propose(reviewed);
  const prompt = await nextPrompt();
  expect(prompt).toMatchObject({
    text: "echo original",
    targetIds: [stage.id, prod.id],
    effect: "unknown",
    delivery: "agent",
  });
  approval.decide(prompt.id, { kind: "allow" });
  const review = approved(await proposed);
  expect(approval.consume(review.ticket, change(review.plan))).toBe(false);
  expect(approval.pendingCount()).toBe(0);
});

test.each([false, true])(
  "handles two synchronous responses from publish (revoke: %s)",
  async (revoke) => {
    vi.useFakeTimers();
    try {
      const { approval, plan, actualTexts, start, session, a } = setup(({ id }) => {
        approval.decide(id, { kind: "allow" });
        submitInvalidCommand(() => approval.decide(id, { kind: "allow" }));
        if (revoke) session.setServers(a, [prod.id]);
      });
      const outcome = await approval.propose(plan("hostname"));
      if (outcome.kind === "approved") {
        expect(start(outcome.ticket, outcome.plan)).toBe(!revoke);
      } else {
        expect(revoke).toBe(true);
        expect(outcome.kind).toBe("deny");
      }
      expect(actualTexts).toEqual(revoke ? [] : ["hostname"]);
      expect(approval.pendingCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

test.each(["deny", "close", "throw", "undelivered"] as const)(
  "clears pending approvals and timers on %s",
  async (exit) => {
    vi.useFakeTimers();
    try {
      const delivery = Promise.withResolvers<void>();
      const { approval, session, a, plan, nextPrompt } = setup(() => {
        if (exit === "throw") throw new Error("Transport unavailable");
        if (exit === "undelivered") return delivery.promise;
      });
      const outcome = approval.propose(plan("hostname"));
      const prompt = await nextPrompt();
      if (exit === "close") await session.closeChat(a);
      if (exit === "undelivered") delivery.reject(new Error("Transport disconnected"));
      if (exit === "deny") approval.decide(prompt.id, { kind: exit });
      expect(await outcome).toMatchObject({ kind: "deny" });
      submitInvalidCommand(() => approval.decide(prompt.id, { kind: "allow" }));
      expect(approval.pendingCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("limits pending approvals and invalidates expired buttons and tickets", async () => {
  vi.useFakeTimers();
  try {
    const { approval, plan, nextPrompt, prompts, start, actualTexts } = setup();
    const held = approval.propose(plan("hostname"));
    const heldPrompt = await nextPrompt();
    const waiting = approval.propose(plan("whoami"));
    const waitingPrompt = await nextPrompt();
    expect(approval.pendingCount()).toBe(2);
    expect(await approval.propose(plan("date"))).toMatchObject({ kind: "deny" });
    expect(prompts).toHaveLength(2);
    approval.decide(heldPrompt.id, { kind: "allow" });
    const review = approved(await held);

    await vi.advanceTimersByTimeAsync(1_001);
    expect(await waiting).toMatchObject({ kind: "deny" });
    submitInvalidCommand(() => approval.decide(waitingPrompt.id, { kind: "allow" }));
    expect(start(review.ticket, review.plan)).toBe(false);
    expect(actualTexts).toEqual([]);
    expect(approval.pendingCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("a custom SSH command waits one minute and expires without approval", async () => {
  vi.useFakeTimers();
  try {
    const { approval, plan, nextPrompt } = setup(undefined, { timeoutMs: 120_000 });
    const outcome = approval.propose(plan("whoami"));
    const { id } = await nextPrompt();

    await vi.advanceTimersByTimeAsync(59_999);
    expect(approval.pendingCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toMatchObject({ kind: "deny" });
    submitInvalidCommand(() => approval.decide(id, { kind: "allow" }));
    expect(approval.pendingCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

const file = <Access extends "read" | "write">(path: string, access: Access) =>
  ({ kind: "file", targetId: stage.id, path, access }) as const;

const redirectedAction = (destinationPath: string) => {
  const destination = file(destinationPath, "write");
  return {
    ...tail,
    resources: [source, destination],
    redirect: { mode: ">", destination },
  } as const satisfies Action;
};

test("shows changed destination after an SSH edit", async () => {
  const before = redirectedAction("/one");
  const after = redirectedAction("/two");
  const { approval, plan, nextPrompt } = setup(undefined, {
    revise: (original, input) => (input === "change" ? { ...original, action: after } : undefined),
  });
  const proposed = approval.propose({
    ...plan("unused"),
    action: before,
    effect: "write",
  });
  const first = await nextPrompt();
  expect(first.action).toEqual(before);

  approval.decide(first.id, { kind: "edit", input: "change" });
  const edited = await Promise.race([nextPrompt(), proposed]);
  expect(edited).toMatchObject({ action: after });
  if (!("id" in edited)) throw new Error("Expected the edited prompt");
  expect(edited.id).not.toBe(first.id);
  expect(first.action).toEqual(before);
  submitInvalidCommand(() => approval.decide(first.id, { kind: "allow" }));
  approval.decide(edited.id, { kind: "allow" });
  const review = approved(await proposed);
  expect(review.plan.action).toEqual(after);
  expect(approval.consume(review.ticket, review.plan)).toBe(true);
});

const source = file("/logs/service.log", "read");
const tail = {
  kind: "ssh",
  targetIds: [stage.id],
  resources: [source],
  command: {
    kind: "template",
    template: {
      utilityId: "log-tail",
      executable: "tail",
      description: "Read recent log lines",
      args: [
        "-n",
        { type: "integer", parameter: "lines", min: 1, max: 50 },
        "--",
        {
          type: "path",
          parameter: "path",
        },
      ],
      effect: "read",
    },
    parameters: { lines: 10, path: source.path },
  },
} as const satisfies Action;

test("publishes a data-only description of nested action details", async () => {
  const { approval, plan, nextPrompt } = setup(undefined, {
    containerDecisions: new Map([[stage.id, new Map([["nginx", true]])]]),
  });
  const destination = file("/export/log", "write");
  const right = file("/logs/previous.log", "read");
  const ssh = {
    ...tail,
    containerId: "nginx",
    resources: [source, destination],
    redirect: { mode: ">>", destination },
  } as const satisfies Action;
  const secondary = {
    ...tail,
    resources: [right],
    command: { ...tail.command, parameters: { lines: 10, path: right.path } },
  } as const satisfies Action;
  const nested = {
    kind: "chain",
    targetIds: [stage.id],
    resources: secondary.resources,
    steps: [secondary],
  } as const satisfies Action;
  const action = {
    kind: "chain",
    targetIds: [stage.id],
    resources: [source, destination, right],
    steps: [ssh, nested],
  } as const satisfies Action;
  const original = plan("unused");
  const command = { ...ssh.command, internal: "private" };
  const internal = {
    ...action,
    steps: [{ ...ssh, command }, nested],
  } satisfies Action;
  const proposed = approval.propose({ ...original, action: internal, effect: "write" });
  const prompt = await Promise.race([nextPrompt(), proposed]);
  if (!("id" in prompt)) throw new Error("Expected a nested action prompt");
  expect(prompt).toEqual({
    id: prompt.id,
    chatId: original.scope.chatId,
    targetIds: [stage.id],
    action,
    delivery: "agent",
    effect: "write",
  });
  expect(structuredClone(prompt)).toEqual(prompt);
  approval.decide(prompt.id, { kind: "deny" });
  expect(await proposed).toEqual({ kind: "deny" });
});

test.each(["approve", "expire", "old route changes"] as const)(
  "rebinds a target edit in the same document (%s)",
  async (outcome) => {
    vi.useFakeTimers();
    try {
      let stageRevision = 7;
      const { approval, plan, nextPrompt, prompts } = setup(undefined, {
        binding: ({ action }) => ({
          documentId: 1,
          routeRevision: action.targetIds.includes(prod.id) ? 14 : stageRevision,
        }),
        revise: (original, input) => {
          if (input !== prod.id) return;
          if (outcome === "old route changes") stageRevision += 1;
          return { ...original, action: { ...original.action, targetIds: [prod.id] } };
        },
      });
      const proposed = approval.propose(plan("hostname"));
      const first = await nextPrompt();
      expect(first.action.targetIds).toEqual([stage.id]);
      await vi.advanceTimersByTimeAsync(750);
      approval.decide(first.id, { kind: "edit", input: prod.id });

      if (outcome === "old route changes") {
        expect(await Promise.race([nextPrompt(), proposed])).toEqual({ kind: "deny" });
        expect(prompts).toHaveLength(1);
      } else {
        const edited = await Promise.race([nextPrompt(), proposed]);
        if (!("id" in edited)) throw new Error("Expected a prompt for the prod route");
        expect(edited.id).not.toBe(first.id);
        expect(edited.action.targetIds).toEqual([prod.id]);
        submitInvalidCommand(() => approval.decide(first.id, { kind: "allow" }));
        if (outcome === "expire") {
          await vi.advanceTimersByTimeAsync(250);
          expect(approval.pendingCount()).toBe(0);
          expect(await proposed).toEqual({ kind: "deny" });
        } else {
          approval.decide(edited.id, { kind: "allow" });
          const review = approved(await proposed);
          expect(review.plan.action.targetIds).toEqual([prod.id]);
          expect(approval.consume(review.ticket, review.plan)).toBe(true);
        }
      }
      expect(approval.pendingCount()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("matches override automatic template admission but never a forbidden path", async () => {
  const { approval, plan, nextPrompt, prompts } = setup(undefined, {
    isTemplateAllowed: () => true,
    allowTemplate: vi.fn(),
  });
  const path = "/fixture/.ENV";
  const action = {
    ...tail,
    resources: [file(path, "read")],
    command: { ...tail.command, parameters: { lines: 10, path } },
  };
  const read = {
    ...plan("unused"),
    action,
    effect: "read",
    sshCommand: { text: `tail -n 10 -- '${path}'`, matches: [".env"] },
  } as const;
  const pending = approval.propose(read);
  const prompt = await nextPrompt();
  expect(prompt.reasons).toMatchObject({ toolId: "log-tail", matches: [".env"] });
  expect(prompt.templateId).toBeUndefined();
  approval.decide(prompt.id, { kind: "allow" });
  const result = approved(await pending);
  expect(approval.consume(result.ticket, read)).toBe(true);
  expect(approval.consume(result.ticket, read)).toBe(false);
  expect(await approval.propose({ ...read, action: redirectedAction("/closed/private") })).toEqual({
    kind: "deny",
  });
  expect(prompts).toHaveLength(1);
});

test("admits an automatic read while the only approval slot is occupied", async () => {
  const { approval, plan, nextPrompt, prompts } = setup(undefined, {
    maxPending: 1,
    isTemplateAllowed: (key) => key === templateKey(tail.command.template),
  });
  const waiting = approval.propose(plan("hostname"));
  const first = await nextPrompt();
  expect(approval.pendingCount()).toBe(1);
  const automatic = approved(
    await approval.propose({
      ...plan("unused"),
      action: tail,
      effect: "read",
    }),
  );
  expect(approval.consume(automatic.ticket, automatic.plan)).toBe(true);
  expect(prompts).toHaveLength(1);
  expect(approval.pendingCount()).toBe(1);
  approval.decide(first.id, { kind: "deny" });
  expect(await waiting).toEqual({ kind: "deny" });
});

test("old nginx decisions and issued tickets expire when the policy denies the operation", async () => {
  const session = createSession(targets);
  const chat = session.openChat("Legacy approval");
  session.setServers(chat, [stage.id]);
  const scope = session.scope(chat);
  const prompts: ApprovalPrompt[] = [];
  const containerId = "1".repeat(64);
  const facts: Facts = {
    targetIds: new Set([stage.id]),
    grants: {
      serverIds: new Set([stage.id]),
      containerDecisions: new Map([[stage.id, new Map([[containerId, true]])]]),
    },
    resourceAccess: () => "allow",
    isTemplateAllowed: () => true,
  };
  let legacy = true;
  const approval = createApproval({
    current: (candidate) => session.current(candidate),
    binding: () => ({ documentId: 1, routeRevision: 1 }),
    evaluate: (plan) => (legacy ? "confirm" : evaluate(plan, facts)),
    revise: () => undefined,
    publish: (prompt) => {
      prompts.push(prompt);
    },
    maxPending: 2,
    timeoutMs: 1_000,
  });
  const logs: Action = {
    kind: "ssh",
    containerId,
    targetIds: [stage.id],
    resources: [],
    command: {
      kind: "template",
      template: {
        utilityId: "nginx-logs",
        executable: "/usr/bin/docker",
        description: "Legacy log read",
        args: ["logs", "--since=2m", "--tail=50"],
        effect: "read",
      },
      parameters: {},
    },
  };
  const sftp: Action = { kind: "sftp", targetIds: [stage.id], resources: [source], source };
  for (const action of [logs, sftp]) {
    legacy = true;
    const plan: Plan = {
      scope,
      callId: action.kind,
      utilityVersion: "1.0.0",
      effect: "read",
      delivery: "private",
      action,
    };
    const before = approval.propose(plan);
    approval.decide(prompts.at(-1)!.id, { kind: "allow" });
    const { ticket } = approved(await before);
    const waiting = approval.propose(plan);
    legacy = false;
    expect(() => approval.decide(prompts.at(-1)!.id, { kind: "allow" })).toThrow();
    expect(await waiting).toEqual({ kind: "deny" });
    expect(approval.consume(ticket, plan)).toBe(false);
    expect(await approval.propose(plan)).toEqual({ kind: "deny" });
  }
  await session.close();
});

test("checked prompt rejects edits and distinguishes operator decline from expiry and chat cancellation", async () => {
  const { session, a, plan } = setup();
  const workbench = createWorkbenchApproval(session);
  workbench.bind(true);
  const request = () =>
    workbench.approval.propose(
      {
        ...plan("unused"),
        effect: "read",
        sshCommand: { text: "exec cat -- '/fixture/.env'", matches: [".env"] },
        action: {
          kind: "ssh",
          targetIds: [stage.id],
          resources: [],
          command: { kind: "checked", toolId: "cat", identity: "fixed" },
        },
      },
      { diagnostic: true, evaluate: () => "confirm", revise: async () => undefined },
    );
  const id = () => workbench.snapshot(session.snapshot().chats)[0]!.prompts![0]!.id;
  vi.useFakeTimers();
  try {
    const first = request();
    const original = id();
    expect(() =>
      workbench.replyPrompt(original, { kind: "edit", target: prod.alias, command: "hostname" }),
    ).toThrow();
    expect(() =>
      workbench.replyPrompt(original, { kind: "decline", reason: "x".repeat(2049) }),
    ).toThrow();
    workbench.replyPrompt(original, { kind: "decline" });
    expect(await first).toEqual({ kind: "decline" });
    const second = request();
    const expired = id();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await second).toEqual({ kind: "deny" });
    expect(() => workbench.replyPrompt(expired, { kind: "allow" })).toThrow();
    const third = request();
    const cancelled = id();
    session.cancelApprovals(a);
    expect(await third).toEqual({ kind: "deny" });
    expect(() => workbench.replyPrompt(cancelled, { kind: "decline", reason: "draft" })).toThrow();
  } finally {
    vi.useRealTimers();
    await session.close();
  }
});

test("cancels the review itself during revision and rejects late decisions", async () => {
  const { session, a, approval, plan, prompts, nextPrompt } = setup();
  const original = plan("hostname");
  const revision = Promise.withResolvers<Plan>();
  const entered = Promise.withResolvers<() => boolean>();
  const result = approval.propose(original, {
    evaluate: () => "confirm",
    editable: true,
    revise: (_plan, _input, current) => {
      entered.resolve(current);
      return revision.promise;
    },
  });
  const old = await nextPrompt();
  approval.decide(old.id, { kind: "edit", input: "whoami" });
  const current = await entered.promise;
  session.cancelApprovals(a);
  expect(current()).toBe(false);
  expect(await result).toEqual({ kind: "deny" });
  const fresh = approval.propose(plan("hostname"));
  const replacement = await nextPrompt();
  expect(replacement.id).not.toBe(old.id);
  revision.resolve(original);
  expect(() => approval.decide(old.id, { kind: "allow" })).toThrow();
  approval.decide(replacement.id, { kind: "deny" });
  expect(await fresh).toEqual({ kind: "deny" });
  expect(prompts).toHaveLength(2);
  await session.close();
});

test("revokes SDK form waiters without accepting an old reply for the next request", async () => {
  const session = createSession(targets);
  const chat = session.openChat("A");
  const prompts = createWorkbenchApproval(session);
  prompts.bind(true);
  const forms = createForms(prompts.forms, { save: vi.fn() }, (_scope, notify) =>
    session.onChange(notify),
  );
  const request = () =>
    forms.requestForm(
      {
        scope: session.scope(chat),
        callId: "call",
        toolId: "tool",
        revision: "1",
        guard: { current: () => true, subscribe: () => () => {} },
      },
      { title: "Title", fields: [] },
      "form",
    );
  const id = () => prompts.snapshot(session.snapshot().chats)[0]!.prompts![0]!.id;
  const first = request();
  const old = id();
  session.cancelApprovals(chat);
  expect(await first).toBeUndefined();
  const next = request();
  expect(id()).not.toBe(old);
  expect(() => prompts.replyFields(old, { values: {} })).toThrow();
  prompts.replyFields(id(), { values: {} });
  expect(await next).toEqual({ values: {} });
  await session.close();
});
