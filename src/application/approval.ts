import type { ApprovalAction, ApprovalPrompt, Decision } from "../contracts/approval";
import type { Action, Plan, Resource, Template } from "../domain/action";
import type { Verdict } from "../domain/policy";

/** Additional lifetime check supplied by a trusted caller, outside serialized action input. */
export interface ActionGuard {
  current(): boolean;
  subscribe(cancel: () => void): () => void;
  /** Rechecks delivery permissions after this action has reached its executor. */
  afterStart?(): boolean;
  acceptsInput?(input: unknown): boolean;
}

// The core uses only the timer operations shared by its host runtimes.
declare function setTimeout(callback: () => void, delay: number): unknown;
declare function clearTimeout(timer: unknown): void;

const warning =
  "Не удалось проверить все действия скрипта. Он может изменить данные или обратиться к ресурсам, закрытым для этого чата. Подтверждение разрешит один запуск.";
const deny = Object.freeze({ kind: "deny" } as const);
const ticketBrand: unique symbol = Symbol("approval ticket");
let nextPromptId = 0;

export interface Ticket {
  readonly [ticketBrand]: true;
}

export type Resolution =
  | { readonly kind: "deny" }
  | { readonly kind: "develop"; readonly plan: Plan; readonly current?: () => boolean }
  | { readonly kind: "approved"; readonly plan: Plan; readonly ticket: Ticket };

interface Binding {
  readonly documentId: number;
  readonly routeRevision: number;
}

interface Review {
  readonly filePreview?: ApprovalPrompt["filePreview"];
  readonly plan: Plan;
  readonly binding: Binding;
  readonly deadline: number;
  readonly evaluate?: (plan: Plan) => Verdict;
  readonly guard?: ActionGuard;
}

type ApprovedVerdict = Exclude<Verdict, "deny" | "clarify">;
const verdictOrder: readonly Verdict[] = ["deny", "clarify", "warnOnce", "confirm", "auto"];

interface ProposalChecks {
  readonly filePreview?: ApprovalPrompt["filePreview"];
  readonly guard?: ActionGuard;
  readonly evaluate: (plan: Plan) => Verdict;
  readonly editable?: boolean;
  onPublished?(this: void): void;
  revise(plan: Plan, input: unknown, current: () => boolean): Promise<Plan | undefined>;
}

interface ApprovalPorts {
  current(scope: Plan["scope"]): boolean;
  binding(plan: Plan): Binding | undefined;
  evaluate(plan: Plan): Verdict;
  revise(plan: Plan, input: unknown): Plan | undefined;
  publish(prompt: ApprovalPrompt): void | Promise<void>;
  dismiss?(id: string): void;
  onChange?(notify: () => void): () => void;
  allowTemplate?(template: Template): void;
  readonly maxPending: number;
  readonly timeoutMs: number;
}

// Scope is an identity issued by the session and owns the live revocation signal.
export function snapshotPlan({
  scope,
  callId,
  utilityVersion,
  routeFingerprint,
  action,
  effect,
  delivery,
}: Plan): Plan {
  if (!Object.isFrozen(scope) || !Object.isFrozen(scope.signal)) {
    throw new Error("Expected an immutable session scope");
  }
  return Object.freeze({
    scope,
    callId,
    utilityVersion,
    ...(routeFingerprint !== undefined && { routeFingerprint }),
    action: snapshotData(action),
    effect,
    delivery,
  });
}

function snapshotData<T>(value: T): T {
  if (typeof value === "function" || typeof value === "symbol") {
    throw new Error("Invalid plan data");
  }
  if (value === null || typeof value !== "object") return value;

  const prototype: unknown = Object.getPrototypeOf(value);
  const array = Array.isArray(value);
  if (
    array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
  ) {
    throw new Error("Invalid plan data");
  }
  const copy: object = array
    ? new Array<unknown>(value.length)
    : prototype === null
      ? Object.create(null)
      : {};
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === "length") continue;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !field?.enumerable || !Object.hasOwn(field, "value")) {
      throw new Error("Invalid plan data");
    }
    Object.defineProperty(copy, key, {
      value: snapshotData(field.value as unknown),
      enumerable: true,
    });
  }
  return Object.freeze(copy) as T;
}

function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (
    Array.isArray(a) !== Array.isArray(b) ||
    Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)
  ) {
    return false;
  }
  const keys = Reflect.ownKeys(a);
  return (
    keys.length === Reflect.ownKeys(b).length &&
    keys.every((key) => {
      const left = Object.getOwnPropertyDescriptor(a, key);
      const right = Object.getOwnPropertyDescriptor(b, key);
      return (
        left &&
        right &&
        left.enumerable === right.enumerable &&
        Object.hasOwn(left, "value") &&
        Object.hasOwn(right, "value") &&
        sameData(left.value, right.value)
      );
    })
  );
}

export function samePlan(a: Plan, b: Plan): boolean {
  return (
    a.scope === b.scope &&
    a.callId === b.callId &&
    a.utilityVersion === b.utilityVersion &&
    a.routeFingerprint === b.routeFingerprint &&
    a.effect === b.effect &&
    a.delivery === b.delivery &&
    sameData(a.action, b.action)
  );
}

function describeFile<Access extends "read" | "write">({
  kind,
  targetId,
  path,
  access,
}: Extract<Resource, { kind: "file" }> & { readonly access: Access }) {
  return { kind, targetId, path, access };
}

function describeCommand(
  command: Extract<Action, { kind: "ssh" }>["command"],
): Extract<ApprovalAction, { kind: "ssh" }>["command"] {
  if (command.kind === "pipeline") {
    return {
      kind: command.kind,
      stages: command.stages.map((stage) => {
        switch (stage.toolId) {
          case "cat":
            return { toolId: stage.toolId, path: stage.path };
          case "grep":
            return { toolId: stage.toolId, pattern: stage.pattern };
          case "tail":
            return { toolId: stage.toolId, lines: stage.lines };
        }
      }),
    };
  }
  if (command.kind === "text") {
    const { kind, text, stdin } = command;
    return { kind, text, ...(stdin !== undefined && { stdin }) };
  }
  const { utilityId, executable, description, effect, input } = command.template;
  const parameters: Record<string, string | number> = Object.create(null);
  const args = command.template.args.map((arg) => {
    if (typeof arg === "string") return arg;
    const { type, parameter } = arg;
    const value = command.parameters[parameter];
    if (typeof value !== "string" && typeof value !== "number") {
      throw new Error("Invalid approval parameter");
    }
    parameters[parameter] = value;
    return type === "integer"
      ? { type, parameter, min: arg.min, max: arg.max }
      : { type, parameter };
  });
  return {
    kind: "template",
    template: { utilityId, executable, description, args, effect, ...(input && { input }) },
    parameters,
  };
}

function describeAction(action: Action): ApprovalAction {
  const common = {
    targetIds: [...action.targetIds],
    resources: action.resources.map((resource) =>
      resource.kind === "file"
        ? describeFile(resource)
        : { kind: resource.kind, targetId: resource.targetId, connectionId: resource.connectionId },
    ),
  };
  const { kind } = action;
  switch (kind) {
    case "ssh": {
      const { containerId, redirect } = action;
      return {
        ...common,
        kind,
        command: describeCommand(action.command),
        ...(containerId === undefined ? {} : { containerId }),
        ...(redirect === undefined
          ? {}
          : {
              redirect: {
                mode: redirect.mode,
                ...(redirect.destination === undefined
                  ? {}
                  : { destination: describeFile(redirect.destination) }),
              },
            }),
      };
    }
    case "sftp":
      return {
        ...common,
        kind,
        source: describeFile(action.source),
        ...(action.destination === undefined
          ? {}
          : { destination: describeFile(action.destination) }),
      };
    case "sql":
      return {
        ...common,
        kind,
        connectionId: action.connectionId,
        text: action.text,
        ...(action.destination && { destination: { ...action.destination } }),
        ...(action.reviewKey && { reviewKey: action.reviewKey }),
        ...(action.locks && { locks: true }),
        ...(action.retarget && { retarget: true }),
        ...(action.note && { note: action.note }),
      };
    case "chain":
      return { ...common, kind, steps: action.steps.map(describeAction) };
    case "compare":
      return {
        ...common,
        kind,
        left: describeFile(action.left),
        right: describeFile(action.right),
      };
  }
}

function describe(id: string, { scope, action, effect, delivery }: Plan, verdict: Verdict) {
  const text =
    action.kind === "sql"
      ? action.text
      : action.kind === "ssh" && action.command.kind === "text"
        ? action.command.text
        : undefined;
  return {
    id,
    chatId: scope.chatId,
    targetIds: [...action.targetIds],
    action: describeAction(action),
    effect,
    delivery,
    ...(text === undefined ? {} : { text }),
    ...(verdict === "warnOnce" ? { warning } : {}),
  } satisfies ApprovalPrompt;
}

export function createApproval(ports: ApprovalPorts) {
  const pending = new Map<
    string,
    {
      review: Review;
      finish: (decision: Decision) => void;
      templateId: string | undefined;
      verdict: Verdict;
      developing?: true;
    }
  >();
  const tickets = new WeakMap<Ticket, { review: Review; verdict: ApprovedVerdict }>();
  const { maxPending, timeoutMs } = ports;
  if (!Number.isSafeInteger(maxPending) || maxPending < 1) {
    throw new RangeError("Invalid approval limit");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError("Invalid approval timeout");
  }

  function isCurrent({ plan, binding, deadline, guard }: Review): boolean {
    try {
      if (Date.now() >= deadline || plan.scope.signal.revoked || !ports.current(plan.scope)) {
        return false;
      }
      const current = ports.binding(plan);
      return (
        current?.documentId === binding.documentId &&
        current.routeRevision === binding.routeRevision &&
        (guard?.current() ?? true) &&
        !plan.scope.signal.revoked &&
        Date.now() < deadline
      );
    } catch {
      return false;
    }
  }

  function subscribe(review: Review, cancel: () => void): () => void {
    const scope = review.plan.scope.signal.subscribe(cancel);
    try {
      const guard = review.guard?.subscribe(cancel);
      return () => {
        scope();
        guard?.();
      };
    } catch (error) {
      scope();
      throw error;
    }
  }

  function wait(
    review: Review,
    verdict: Verdict,
    edited: boolean,
    editable: boolean,
    onPublished?: () => void,
  ): Promise<Decision> {
    const id = `approval-${++nextPromptId}`;
    const { plan } = review;
    const templateId =
      ports.allowTemplate &&
      verdict === "confirm" &&
      plan.effect === "read" &&
      plan.action.kind === "ssh" &&
      !plan.action.redirect &&
      plan.action.command.kind === "template" &&
      plan.action.command.template.effect === "read"
        ? `template-${id}`
        : undefined;
    const prompt: ApprovalPrompt = {
      ...describe(id, plan, verdict),
      ...(review.filePreview && { filePreview: review.filePreview }),
      ...(edited && { edited: true }),
      ...(editable && { editable: true }),
      ...(templateId && { templateId }),
    };
    const answer = Promise.withResolvers<Decision>();
    const cancel = () => finish(deny);
    const timer = setTimeout(cancel, review.deadline - Date.now());
    let unsubscribe: (() => void) | undefined;
    let unsubscribeChanges: (() => void) | undefined;

    function finish(decision: Decision): void {
      if (!pending.delete(id)) return;
      clearTimeout(timer);
      unsubscribe?.();
      unsubscribeChanges?.();
      answer.resolve(decision);
      ports.dismiss?.(id);
    }

    pending.set(id, { review, finish, templateId, verdict });
    try {
      unsubscribe = subscribe(review, cancel);
      if (!pending.has(id)) unsubscribe();
      else {
        unsubscribeChanges = ports.onChange?.(() => {
          if (!canDecide(review, templateId)) cancel();
        });
        if (!pending.has(id)) unsubscribeChanges?.();
        else
          Promise.resolve(ports.publish(prompt))
            .then(() => {
              if (pending.has(id)) onPublished?.();
            })
            .catch(cancel);
      }
    } catch {
      cancel();
    }
    return answer.promise;
  }

  function approve(review: Review, verdict: ApprovedVerdict): Resolution {
    const ticket = Object.freeze<Ticket>({ [ticketBrand]: true });
    tickets.set(ticket, { review, verdict });
    return { kind: "approved", plan: review.plan, ticket };
  }

  function evaluateReview({ plan, evaluate }: Review): Verdict {
    const local = ports.evaluate(plan);
    if (!evaluate || local === "deny") return local;
    const additional = evaluate(plan);
    return verdictOrder.find((verdict) => verdict === local || verdict === additional) ?? "deny";
  }

  async function reviseAsync(review: Review, input: unknown, checks: ProposalChecks) {
    const cancelled = Promise.withResolvers<undefined>();
    const cancel = () => cancelled.resolve(undefined);
    const timer = setTimeout(cancel, review.deadline - Date.now());
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = subscribe(review, cancel);
      const current = () => isCurrent(review);
      if (!current()) return undefined;
      return await Promise.race([cancelled.promise, checks.revise(review.plan, input, current)]);
    } finally {
      clearTimeout(timer);
      unsubscribe?.();
    }
  }

  async function propose(original: Plan, checks?: ProposalChecks): Promise<Resolution> {
    try {
      const plan = snapshotPlan(original);
      if (!ports.current(plan.scope)) return deny;
      const binding = ports.binding(plan);
      if (!binding) return deny;
      const deadline = Date.now() + timeoutMs;
      let review: Review = {
        plan,
        binding: { ...binding },
        deadline,
        ...(checks?.filePreview && { filePreview: checks.filePreview }),
        ...(checks && { evaluate: (plan: Plan) => checks.evaluate(plan) }),
        ...(checks?.guard && { guard: checks.guard }),
      };
      let edited = false;

      while (isCurrent(review)) {
        const verdict = evaluateReview(review);
        if (verdict === "deny" || verdict === "clarify" || !isCurrent(review)) return deny;
        if (verdict === "auto" && !edited) return approve(review, verdict);
        if (pending.size >= maxPending) return deny;

        const decision = await wait(
          review,
          verdict,
          edited,
          checks?.editable === true,
          checks?.onPublished,
        );
        if (decision.kind === "deny" || !isCurrent(review)) return deny;
        if (decision.kind === "allow") {
          return approve(review, verdict === "auto" ? "confirm" : verdict);
        }
        if (decision.kind === "develop") {
          const shown = review;
          const current = () => isCurrent(shown) && evaluateReview(shown) === verdict;
          return current() ? { kind: "develop", plan: shown.plan, current } : deny;
        }
        if (decision.kind !== "edit") return deny;

        const revised = checks
          ? await reviseAsync(review, decision.input, checks)
          : ports.revise(review.plan, decision.input);
        if (!revised || !isCurrent(review)) return deny;
        const next = snapshotPlan(revised);
        if (
          next.scope !== plan.scope ||
          next.callId !== plan.callId ||
          next.utilityVersion !== plan.utilityVersion
        ) {
          return deny;
        }
        const nextBinding = ports.binding(next);
        if (
          !nextBinding ||
          nextBinding.documentId !== review.binding.documentId ||
          !isCurrent(review)
        ) {
          return deny;
        }
        review = { ...review, plan: next, binding: { ...nextBinding } };
        edited = true;
      }
    } catch {
      return deny;
    }
    return deny;
  }

  function canDecide(review: Review, templateId: string | undefined): boolean {
    if (!isCurrent(review)) return false;
    const verdict = evaluateReview(review);
    return templateId ? verdict === "confirm" : verdict !== "deny" && verdict !== "clarify";
  }

  function decide(id: string, decision: Decision): void {
    const waiting = pending.get(id);
    if (waiting?.developing) throw new Error("Development transfer in progress");
    if (waiting && canDecide(waiting.review, waiting.templateId)) {
      try {
        const answer =
          decision.kind === "edit"
            ? { ...decision, input: snapshotData(decision.input) }
            : { ...decision };
        return waiting.finish(answer);
      } catch {
        return waiting.finish(deny);
      }
    }
    waiting?.finish(deny);
    throw new Error("Approval prompt is no longer active");
  }

  async function develop<T>(
    id: string,
    transfer: (
      resolution: Extract<Resolution, { kind: "develop" }>,
      current: () => boolean,
    ) => Promise<T>,
  ): Promise<T> {
    const waiting = pending.get(id);
    if (!waiting || waiting.developing) throw new Error("DENIED");
    const { review, verdict } = waiting;
    const { action } = review.plan;
    const current = () =>
      pending.get(id) === waiting && isCurrent(review) && evaluateReview(review) === verdict;
    if (
      !(
        action.kind === "sql" ||
        (action.kind === "ssh" &&
          action.command.kind === "text" &&
          !action.redirect &&
          action.targetIds.length === 1)
      ) ||
      !current()
    )
      throw new Error("DENIED");
    waiting.developing = true;
    try {
      const value = await transfer({ kind: "develop", plan: review.plan, current }, current);
      if (!current()) throw new Error("DENIED");
      return value;
    } finally {
      waiting.finish(deny);
    }
  }

  function decideTemplate(id: string, allow: boolean): void {
    const commandId = id.startsWith("template-") ? id.slice("template-".length) : "";
    const waiting = pending.get(commandId);
    if (!waiting || !ports.allowTemplate || waiting.templateId !== id)
      throw new Error("Expected a template request");
    if (!canDecide(waiting.review, id)) {
      waiting.finish(deny);
      throw new Error("Template request expired");
    }
    const { action, effect } = waiting.review.plan;
    if (
      effect !== "read" ||
      action.kind !== "ssh" ||
      action.redirect ||
      action.command.kind !== "template" ||
      action.command.template.effect !== "read"
    ) {
      throw new Error("Expected a read template request");
    }
    if (allow) ports.allowTemplate(action.command.template);
    waiting.finish(deny);
  }

  function consume(ticket: Ticket, plan: Plan): boolean {
    const approval = tickets.get(ticket);
    if (!approval) return false;
    // A port can reenter consume during validation.
    tickets.delete(ticket);
    const { review, verdict } = approval;
    try {
      if (!samePlan(review.plan, plan) || !isCurrent(review)) return false;
      const current = evaluateReview(review);
      const covered =
        current === "auto" ||
        (current === "confirm" && verdict !== "auto") ||
        (current === "warnOnce" && verdict === "warnOnce");
      return covered && isCurrent(review);
    } catch {
      return false;
    }
  }

  return {
    propose,
    decide,
    decideTemplate,
    develop,
    isDeveloping: (id: string) => pending.get(id)?.developing === true,
    consume,
    cancel: (id: string) => pending.get(id)?.finish(deny),
    pendingCount: () => pending.size,
  };
}
