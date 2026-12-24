import { parsePipeline, pipelineTemplate } from "./pipeline";
import type { Grants } from "./access";
import { isCatTemplate, isHostnameTemplate, templateKey } from "./action";
import { containerOperation, containerRestartId, nginxLogsId } from "./container";
import type { Action, Effect, Plan, Resource, TemplateKey } from "./action";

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
  if (left.targetId !== right.targetId) return false;
  if (left.kind === "file" && right.kind === "file") {
    return left.path === right.path && left.access === right.access;
  }
  return (
    left.kind === "database" &&
    right.kind === "database" &&
    left.connectionId === right.connectionId
  );
}

function sqlClient(executable: string, subcommand?: unknown): boolean {
  const name = executable.split("/").pop();
  return (
    name === "psql" ||
    name === "mysql" ||
    name === "mariadb" ||
    name === "sqlite3" ||
    name === "clickhouse-client" ||
    (name === "clickhouse" && subcommand === "client")
  );
}

function invokesSqlClient(text: string): boolean {
  // Identify literal program positions without treating quoted separators as new commands.
  const tokens = text.matchAll(
    /([;&|()`\n])|(\d*[<>]+&?)|((?:[^\s;&|()<>`'"\\]+|'[^']*'|"[^"]*"|\\.)+)/g,
  );
  let executable: string | undefined;
  let hasArguments = false;
  let redirectTarget = false;
  for (const [token, boundary, redirect] of tokens) {
    if (boundary) {
      executable = undefined;
      hasArguments = false;
      redirectTarget = false;
      continue;
    }
    if (redirect) {
      redirectTarget = true;
      continue;
    }
    if (redirectTarget) {
      redirectTarget = false;
      continue;
    }
    const word = token.replace(/['"\\]/g, "");
    if (executable === undefined) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
      executable = word;
      if (sqlClient(executable)) return true;
    } else if (!hasArguments) {
      if (sqlClient(executable, word)) return true;
      hasArguments = true;
    }
  }
  return false;
}

function hasKnownTextDenial(text: string, targetIds: readonly string[], facts: Facts): boolean {
  // Recognize explicit Docker stages, including quoted IDs and ID:path operands.
  for (const stage of text.split(/[|;&\n]+/)) {
    const invocation =
      /^\s*(?:sudo[ \t]+)?(["']?)(?:[\w./-]*\/)?(docker(?:-compose)?)\1[ \t]+(.+)$/.exec(stage);
    if (!invocation?.[3]) continue;
    const words = new Set(invocation[3].split(/[\s'"`:()<>=]+/));
    if (words.has("restart") && (invocation[2] === "docker-compose" || words.has("compose")))
      return true;
    for (const targetId of targetIds) {
      for (const [id, decision] of facts.grants.containerDecisions.get(targetId) ?? []) {
        if (decision === false && words.has(id)) return true;
      }
    }
  }
  // shortcut: only literal words and pipes are recognized here, extend with a shell parser if needed.
  if (!/^[\w./+| \t-]+$/.test(text)) return false;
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
        return true;
      }
    }
  }
  return false;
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
  if (command.kind === "pipeline") {
    const destination = redirect?.destination;
    const stages = parsePipeline({
      stages: command.stages,
      ...(destination && {
        sink: {
          mode: redirect?.mode === ">" ? "replace" : "append",
          target: command.stages[0]?.target,
          path: destination.path,
        },
      }),
    })?.stages;
    const source = stages?.[0];
    if (
      !stages ||
      source?.toolId !== "cat" ||
      action.targetIds.length !== 1 ||
      action.containerId !== undefined ||
      (redirect !== undefined && destination === undefined) ||
      effect !== (destination ? "write" : "read") ||
      action.resources.length !== (destination ? 2 : 1) ||
      !action.resources.some((resource) =>
        sameResource(resource, {
          kind: "file",
          targetId: action.targetIds[0]!,
          access: "read",
          path: source.path,
        }),
      ) ||
      action.resources.some((resource) => facts.resourceAccess(resource) !== "allow")
    )
      return "deny";

    for (const [index, stage] of stages.entries()) {
      const input = command.templateInputs?.[index];
      if (
        !facts.isTemplateAllowed(
          templateKey({
            ...pipelineTemplate(stage.toolId),
            utilityId: stage.toolId,
            ...(input && { input }),
            description: "",
            effect: "read",
          }),
        )
      )
        verdict = stricter(verdict, "confirm");
    }
    return verdict;
  }
  if (command.kind === "text") {
    const text = command.text.trim();
    if (!text || invokesSqlClient(text) || hasKnownTextDenial(text, action.targetIds, facts)) {
      return "deny";
    }
    return stricter(verdict, "warnOnce");
  }

  const { template, parameters } = command;
  if (!absolutePath(template.executable) || sqlClient(template.executable, template.args[0]))
    return "deny";

  if (template.utilityId === nginxLogsId || template.utilityId === containerRestartId) {
    const operation = containerOperation(action, effect);
    if (!operation) return "deny";
    return stricter(
      verdict,
      operation.kind === "logs" && facts.isTemplateAllowed(templateKey(template))
        ? "auto"
        : "confirm",
    );
  }

  if (template.utilityId === "cat" || template.executable === "/usr/bin/cat") {
    const [resource] = action.resources;
    if (
      template.utilityId !== "cat" ||
      !isCatTemplate(template) ||
      template.effect !== "read" ||
      effect !== "read" ||
      action.containerId !== undefined ||
      redirect !== undefined ||
      action.targetIds.length !== 1 ||
      Reflect.ownKeys(parameters).length !== 1 ||
      !Object.hasOwn(parameters, "path") ||
      action.resources.length !== 1 ||
      resource?.kind !== "file" ||
      resource.access !== "read" ||
      resource.path !== parameters.path
    ) {
      return "deny";
    }
    return facts.isTemplateAllowed(templateKey(template)) ? "auto" : "confirm";
  }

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
    isHostnameTemplate(template) &&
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
    template.executable !== "/usr/bin/tail" ||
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

function assess(action: Action, effect: Effect, facts: Facts): Verdict {
  if (
    action.targetIds.length === 0 ||
    action.targetIds.some(
      (target) => !facts.targetIds.has(target) || !facts.grants.serverIds.has(target),
    )
  ) {
    return "deny";
  }

  let verdict: Verdict = "auto";
  for (const resource of action.resources) {
    if (
      !action.targetIds.includes(resource.targetId) ||
      (resource.kind === "file" &&
        (!absolutePath(resource.path) ||
          (resource.access !== "read" && resource.access !== "write"))) ||
      (resource.kind === "database" && !resource.connectionId)
    ) {
      return "deny";
    }
    const access = facts.resourceAccess(resource);
    if (access === "deny") return "deny";
    if (access !== "allow") {
      if (
        resource.kind === "file" &&
        resource.access === "write" &&
        action.kind === "ssh" &&
        action.redirect?.destination?.path === resource.path
      ) {
        return "deny";
      }
      verdict = "warnOnce";
    }
    if (resource.kind === "file" && resource.access === "write") {
      verdict = stricter(verdict, "confirm");
    }
  }

  const declared = (resource: Resource) =>
    action.resources.some((candidate) => sameResource(candidate, resource));

  switch (action.kind) {
    case "ssh":
      return stricter(verdict, assessSsh(action, effect, facts));
    case "sftp":
      if (action.source.access !== "read" || !declared(action.source)) return "deny";
      if (action.destination === undefined)
        return effect === "read" && action.resources.length === 1 && verdict === "auto"
          ? "confirm"
          : "deny";
      if (effect !== "write") return "deny";
      if (action.destination.access !== "write" || !declared(action.destination)) return "deny";
      return stricter(verdict, "confirm");
    case "sql":
      if (
        !action.text.trim() ||
        action.text.includes("\0") ||
        !action.targetIds.every((targetId) =>
          declared({ kind: "database", targetId, connectionId: action.connectionId }),
        )
      ) {
        return "deny";
      }
      return stricter(verdict, "confirm");
    case "compare":
      if (
        action.left.access !== "read" ||
        action.right.access !== "read" ||
        !declared(action.left) ||
        !declared(action.right)
      ) {
        return "deny";
      }
      return stricter(verdict, "confirm");
    case "chain":
      if (action.steps.length === 0) return "deny";
      for (const step of action.steps) {
        if (
          step.kind === "sql" ||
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
  return assess(plan.action, plan.effect, facts);
}
