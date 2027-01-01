import { sshReadPath } from "./pipeline";
import type { Grants } from "./access";
import {
  readUtilityAction,
  readUtilitySpec,
  isCatTemplate,
  isHostnameTemplate,
  isListTemplate,
  templateKey,
} from "./action";
import { containerOperation, containerRestartId } from "./container";
import type { Action, Effect, Plan, Resource, TemplateKey } from "./action";
import { readCommandRules, validateReadArgs, type ReadCommandWord } from "./read-command";

export function checkReadCommand<Args extends readonly ReadCommandWord[]>(
  utility: {
    readonly id: string;
    readonly executable: string | undefined;
    readonly allowedArgs?: readonly string[];
    readonly templateArgs?: readonly unknown[] | undefined;
  },
  args: Args,
  stdin: boolean,
) {
  const rule = readCommandRules(
    utility.id,
    utility.executable,
    utility.allowedArgs,
    utility.templateArgs,
  );
  if (!rule) return { ok: false, reason: "Untrusted command declaration" } as const;
  return validateReadArgs(rule, args, stdin);
}

export type Verdict = "deny" | "clarify" | "confirm" | "warnOnce" | "auto";

export interface Facts {
  readonly targetIds: ReadonlySet<string>;
  readonly grants: Grants;
  resourceAccess(resource: Resource): "allow" | "deny" | "unknown";
  isTemplateAllowed(key: TemplateKey): boolean;
}

const priority = { auto: 0, confirm: 1, warnOnce: 2, clarify: 3, deny: 4 } satisfies Record<
  Verdict,
  number
>;

function stricter(current: Verdict, next: Verdict): Verdict {
  return priority[next] > priority[current] ? next : current;
}

function absolutePath(path: string): boolean {
  return typeof path === "string" && path.startsWith("/") && !path.includes("\0");
}

function sameResource(left: Resource, right: Resource): boolean {
  return (
    left.targetId === right.targetId && left.path === right.path && left.access === right.access
  );
}

function* knownTextRisks(
  text: string,
  targetIds: readonly string[],
  facts: Facts,
): Generator<string, void> {
  // Recognize explicit Docker stages, including quoted IDs and ID:path operands.
  for (const stage of text.split(/[|;&\n]+/)) {
    const invocation =
      /^\s*(?:sudo[ \t]+)?(["']?)(?:[\w./-]*\/)?(docker(?:-compose)?)\1[ \t]+(.+)$/.exec(stage);
    if (!invocation?.[3]) continue;
    const words = new Set(invocation[3].split(/[\s'"`:()<>=]+/));
    if (words.has("restart") && (invocation[2] === "docker-compose" || words.has("compose")))
      yield "Docker Compose перезапустит сервисы и может прервать их работу.";
    for (const targetId of targetIds) {
      for (const [id, decision] of facts.grants.containerDecisions.get(targetId) ?? []) {
        if (decision === false && words.has(id))
          yield `Команда обращается к закрытому для этого чата контейнеру ${id}.`;
      }
    }
  }
  // shortcut: only literal words and pipes are recognized here, extend with a shell parser if needed.
  if (!/^[\w./+| \t-]+$/.test(text)) return;
  for (const stage of text.split("|")) {
    const [executable, ...args] = stage.trim().split(/[ \t]+/);
    if (!executable) continue;
    if (executable !== "cat" && !executable.endsWith("/cat")) continue;
    for (const path of args) {
      if (
        absolutePath(path) &&
        targetIds.some(
          (targetId) =>
            facts.resourceAccess({ kind: "file", targetId, path, access: "read" }) === "deny",
        )
      ) {
        yield `Команда читает закрытый для этого чата файл ${path}.`;
      }
    }
  }
}

// shortcut: recognize literal sudo stages and common flags, extend for other shell forms as needed.
export function explicitSudoGroups(text: string) {
  const groups = new Set<"system" | "docker">();
  for (const stage of text.split(/[|;&\n]+/)) {
    const match = /^\s*(?:exec[ \t]+)?(?:[\w./-]*\/)?sudo[ \t]+(.+)$/.exec(stage);
    if (!match?.[1]) continue;
    const words = match[1].trim().split(/[ \t]+/);
    let index = 0;
    while (words[index]?.startsWith("-")) {
      const flag = words[index++];
      if (flag === "--") break;
      if (flag === "-u" || flag === "-g" || flag === "--user" || flag === "--group") index++;
    }
    groups.add(
      /^(?:[\w./-]*\/)?docker(?:-compose)?$/.test(words[index] ?? "") ? "docker" : "system",
    );
  }
  return [...groups];
}

export function agentSshWarning({ action, agentSshExec }: Plan, facts: Facts) {
  if (agentSshExec && action.kind === "ssh" && action.command.kind === "text") {
    const risks = new Set(knownTextRisks(action.command.text.trim(), action.targetIds, facts));
    return risks.size ? [...risks].join(" ") : undefined;
  }
}

function assessSsh(
  action: Extract<Action, { kind: "ssh" }>,
  effect: Effect,
  facts: Facts,
): Verdict {
  let verdict: Verdict = "auto";
  if (action.containerId !== undefined) {
    if (!action.containerId) return "deny";
    for (const targetId of action.targetIds) {
      const decision = facts.grants.containerDecisions.get(targetId)?.get(action.containerId);
      if (decision === false) return "deny";
      if (decision !== true) verdict = "clarify";
    }
  }

  const redirect = action.redirect;
  if (redirect !== undefined) {
    if (redirect.mode !== ">" && redirect.mode !== ">>") return "deny";
    const destination = redirect.destination;
    if (destination === undefined) verdict = "clarify";
    else if (
      destination.access !== "write" ||
      !action.targetIds.includes(destination.targetId) ||
      !action.targetIds.every((targetId) =>
        action.resources.some((resource) => sameResource(resource, { ...destination, targetId })),
      )
    ) {
      return "deny";
    } else verdict = stricter(verdict, "confirm");
  }

  const command = action.command;
  if (command.kind === "text") {
    const text = command.text.trim();
    if (!text || !knownTextRisks(text, action.targetIds, facts).next().done) {
      return "deny";
    }
    return stricter(verdict, "warnOnce");
  }

  if (command.kind !== "template") return "deny";
  const { template, parameters } = command;
  const hostname = isHostnameTemplate(template);
  if (!hostname && template.executable !== "tail" && !absolutePath(template.executable))
    return "deny";

  if (template.utilityId === "nginx-logs" || template.utilityId === "nginx-compare") return "deny";
  if (template.utilityId === containerRestartId) {
    return containerOperation(action, effect) ? stricter(verdict, "confirm") : "deny";
  }

  if (isCatTemplate(template) || isListTemplate(template)) return "deny";

  const names = new Set<string>();
  for (const arg of template.args) {
    if (typeof arg === "string") {
      if (arg.includes("\0")) return "deny";
      continue;
    }
    if (!arg.parameter || !Object.hasOwn(parameters, arg.parameter)) return "deny";
    names.add(arg.parameter);
    const value = parameters[arg.parameter];
    switch (arg.type) {
      case "integer":
        if (
          typeof value !== "number" ||
          !Number.isSafeInteger(value) ||
          !Number.isSafeInteger(arg.min) ||
          !Number.isSafeInteger(arg.max) ||
          value < arg.min ||
          value > arg.max
        ) {
          return "deny";
        }
        break;
      case "path":
        if (
          typeof value !== "string" ||
          !absolutePath(value) ||
          !action.targetIds.every((targetId) =>
            action.resources.some(
              (resource) =>
                resource.kind === "file" &&
                resource.targetId === targetId &&
                resource.path === value &&
                (template.effect === "unknown" || resource.access === template.effect),
            ),
          )
        ) {
          return "deny";
        }
        break;
      default:
        return "deny";
    }
  }
  if (Object.keys(parameters).length !== names.size) return "deny";

  if (template.effect === "unknown" || effect === "unknown") return stricter(verdict, "warnOnce");
  if (template.effect === "write") return stricter(verdict, "confirm");

  const hasWrite = action.resources.some(
    (resource) => resource.kind === "file" && resource.access === "write",
  );
  if (effect === "write" && !hasWrite) return stricter(verdict, "clarify");
  if (
    hostname &&
    action.targetIds.length === 1 &&
    action.containerId === undefined &&
    redirect === undefined &&
    action.resources.length === 0 &&
    Reflect.ownKeys(parameters).length === 0
  ) {
    return facts.isTemplateAllowed(templateKey(template)) ? "auto" : "confirm";
  }

  // shortcut: file templates are checked by shape, add a verifier for each supported command.
  const [flag, count, separator, path] = template.args;
  if (
    template.executable !== "tail" ||
    template.args.length !== 4 ||
    flag !== "-n" ||
    typeof count !== "object" ||
    count.type !== "integer" ||
    count.min < 1 ||
    separator !== "--" ||
    typeof path !== "object" ||
    path.type !== "path" ||
    action.resources.some((resource) => resource.kind !== "file")
  ) {
    return stricter(verdict, "warnOnce");
  }

  if (hasWrite || effect === "write" || verdict !== "auto") return stricter(verdict, "confirm");
  return facts.isTemplateAllowed(templateKey(template)) ? "auto" : "confirm";
}

function assessTrustedRead(
  action: Extract<Action, { kind: "ssh" }>,
  effect: Effect,
): Verdict | undefined {
  const { command } = action;
  if (command.kind === "checked") {
    return effect === "read" &&
      action.targetIds.length === 1 &&
      action.containerId === undefined &&
      action.redirect === undefined &&
      action.resources.length === 0
      ? "auto"
      : "deny";
  }
  let path: unknown;
  if (command.kind === "template") {
    const { template, parameters } = command;
    if (template.effect !== "read") return;
    switch (template.utilityId) {
      case "hostname":
        if (!isHostnameTemplate(template) || Reflect.ownKeys(parameters).length) return "deny";
        break;
      case "cat":
        if (!isCatTemplate(template) || Reflect.ownKeys(parameters).length !== 1) return "deny";
        path = parameters.path;
        if (!sshReadPath(path)) return "deny";
        break;
      default:
        if (readUtilitySpec(template.utilityId)) {
          if (effect !== "read" || !readUtilityAction(action)) return "deny";
          return "auto";
        }
        return;
    }
  } else {
    return;
  }

  if (
    effect !== "read" ||
    action.targetIds.length !== 1 ||
    action.containerId !== undefined ||
    action.redirect !== undefined
  )
    return "deny";
  if (path === undefined) return action.resources.length === 0 ? "auto" : "deny";
  const [resource] = action.resources;
  return action.resources.length === 1 &&
    resource?.kind === "file" &&
    resource.targetId === action.targetIds[0] &&
    resource.access === "read" &&
    resource.path === path
    ? "auto"
    : "deny";
}

function assess(action: Action, effect: Effect, facts: Facts): Verdict {
  if (
    action.targetIds.length === 0 ||
    action.targetIds.some(
      (target) => !facts.targetIds.has(target) || !facts.grants.serverIds.has(target),
    )
  ) {
    return "deny";
  }

  if (action.kind === "ssh") {
    const trustedRead = assessTrustedRead(action, effect);
    if (trustedRead !== undefined) return trustedRead;
  }

  let verdict: Verdict = "auto";
  for (const resource of action.resources) {
    if (
      !action.targetIds.includes(resource.targetId) ||
      resource.kind !== "file" ||
      !absolutePath(resource.path) ||
      (resource.access !== "read" && resource.access !== "write")
    ) {
      return "deny";
    }
    const access = facts.resourceAccess(resource);
    if (access === "deny") return "deny";
    if (access !== "allow") {
      if (
        resource.access === "write" &&
        action.kind === "ssh" &&
        action.redirect?.destination?.path === resource.path
      ) {
        return "deny";
      }
      verdict = "warnOnce";
    }
    if (resource.access === "write") {
      verdict = stricter(verdict, "confirm");
    }
  }

  const declared = (resource: Resource) =>
    action.resources.some((candidate) => sameResource(candidate, resource));

  switch (action.kind) {
    case "ssh":
      return stricter(verdict, assessSsh(action, effect, facts));
    case "sftp":
    case "compare":
      return "deny";
    case "chain":
      if (action.steps.length === 0) return "deny";
      for (const step of action.steps) {
        if (
          step.targetIds.some((target) => !action.targetIds.includes(target)) ||
          step.resources.some((resource) => !declared(resource))
        ) {
          return "deny";
        }
        verdict = stricter(verdict, assess(step, "read", facts));
        if (verdict === "deny") return verdict;
      }
      if (effect === "write") return stricter(verdict, "confirm");
      if (effect === "unknown") return stricter(verdict, "warnOnce");
      return verdict;
    default:
      return "deny";
  }
}

export function evaluate(plan: Plan, facts: Facts): Verdict {
  if (plan.scope.signal.revoked) return "deny";
  if (plan.agentSshExec) {
    const { action } = plan;
    if (
      plan.effect !== "unknown" ||
      action.kind !== "ssh" ||
      action.command.kind !== "text" ||
      !action.command.proposal ||
      !action.command.text.trim() ||
      action.containerId !== undefined ||
      action.redirect !== undefined ||
      action.resources.length !== 0 ||
      action.targetIds.length !== 1 ||
      action.targetIds.some((id) => !facts.targetIds.has(id) || !facts.grants.serverIds.has(id))
    )
      return "deny";
    const risk = agentSshWarning(plan, facts);
    if (risk === undefined) return "confirm";
    return risk === plan.agentSshExec.warning ? "warnOnce" : "deny";
  }
  const verdict = assess(plan.action, plan.effect, facts);
  return plan.sshCommand?.matches.length ? stricter(verdict, "confirm") : verdict;
}
