import { isIP } from "node:net";
import type { PreparedCommand } from "../../application/ports";
import type { Outcome } from "../../application/audit-types";
import {
  readUtilityAction,
  readUtilitySpec,
  isCatTemplate,
  isHostnameTemplate,
  type Plan,
} from "../../domain/action";
import { sshReadPath } from "../../domain/pipeline";
import { truncateValue, utf8Size } from "../../domain/disclosure";
import type { DataClass } from "../../domain/disclosure";
import { quoteWord } from "./resource";
import { openSsh, prepareSshDiagnostics, type SshResult, type SshSpawn } from "./client";
import type { PinnedTarget } from "./target";
import { checkedCommand, completePipelines } from "./checked-command";

interface CommandOptions {
  readonly diagnostics?: Awaited<ReturnType<typeof prepareSshDiagnostics>>;
  readonly spawn?: SshSpawn;
  readonly classifyOutput?: (plan: Plan, stream: "stdout" | "stderr") => readonly DataClass[];
  readonly classifyExit?: (plan: Plan, code: number) => "PERMISSION" | undefined;
  readonly reportRefusal?: (code: "HOST_KEY" | "AUTH") => void;
}

export function catCommand(path: string): string {
  return `exec /usr/bin/cat -- ${quoteWord(path)}`;
}

function commandFailure(
  result: Exclude<SshResult, { status: "exited" }>,
  reportRefusal: CommandOptions["reportRefusal"],
): Outcome {
  if (result.status === "refused") {
    try {
      reportRefusal?.(result.code);
    } catch {
      // Reporting cannot change the proven refusal.
    }
    return { status: "notSent" };
  }
  if (result.status === "notStarted") return { status: "notSent", reason: result.code };
  return { status: "unknown", reason: result.reason };
}

/** Internal route for checked read commands. The caller owns the pinned target. */
export async function startReadCommand(
  target: PinnedTarget,
  prepared: PreparedCommand,
  { spawn, reportRefusal }: Pick<CommandOptions, "spawn" | "reportRefusal"> = {},
): Promise<Outcome> {
  const { guard, input, composition } = prepared;
  if (
    input.targetId !== target.id ||
    input.target !== target.alias ||
    (target.scope !== undefined && target.scope !== prepared.scope)
  )
    return { status: "notSent", reason: "PERMISSION" };
  if (!guard.current()) return { status: "notSent", reason: "CANCELLED" };
  const compiled = checkedCommand(prepared);
  const command = compiled.text;
  if (utf8Size(command) >= 131_072) return { status: "notSent" };
  const limits = composition.composed ? composition.limits(input.command) : undefined;
  const signal = {
    get revoked() {
      return !guard.current();
    },
    subscribe: (cancel: () => void) => guard.subscribe(cancel),
  };
  let diagnostics: CommandOptions["diagnostics"] = await prepareSshDiagnostics(target);
  let result: SshResult;
  try {
    if (target.refresh && !(await target.refresh()))
      return { status: "notSent", reason: "PERMISSION" };
    if (target.current?.() === false) return { status: "notSent", reason: "PERMISSION" };
    if (!prepared.claim()) return { status: "notSent", reason: "CANCELLED" };
    const channel = diagnostics;
    diagnostics = undefined;
    result = await openSsh(
      { target, command },
      channel,
      spawn,
      signal,
      limits?.maxBytes,
      limits && 4096,
    );
  } finally {
    await diagnostics?.close();
  }
  if (result.status !== "exited") return commandFailure(result, reportRefusal);
  const utility = input.command.kind === "utility" ? input.command : undefined;
  const ok = result.code === 0 || (utility?.toolId === "grep" && result.code === 1);
  const frame = limits
    ? /(^|\n)checked exit=([0-9]{1,3})\n(?![\s\S])/.exec(result.stderr)
    : undefined;
  if (
    limits &&
    (!frame ||
      Number(frame[2]) !== result.code ||
      !completePipelines(compiled, result.stderr, result.code, ok))
  )
    return { status: "partial", code: result.code, truncated: true };
  const exit = { code: result.code, ...(result.truncated && { truncated: true as const }) };
  if (utility?.toolId === "hostname") {
    const value = result.stdout.replace(/\r?\n$/, "");
    const addresses = utility.args.some((arg) => typeof arg === "string" && /^-I+$/.test(arg));
    const valid = addresses
      ? value
          .trimEnd()
          .split(/ +/)
          .every((address) => isIP(address) !== 0) && /^[0-9A-Fa-f:. ]+(?![\s\S])/.test(value)
      : /^[A-Za-z0-9_.-]{1,253}(?![\s\S])/.test(value);
    if (result.code !== 0 || result.truncated || !valid) return { status: "error", ...exit };
  }
  let remaining = limits?.maxBytes ?? Infinity;
  let truncated = result.truncated;
  const streams = {
    stdout: result.stdout,
    stderr: frame ? result.stderr.slice(0, frame.index + frame[1]!.length) : result.stderr,
  };
  function stream(name: "stdout" | "stderr") {
    if (limits && (!limits.streams.includes(name) || (!ok && name === "stdout"))) return;
    const clipped = truncateValue(streams[name], remaining);
    remaining -= utf8Size(clipped.value);
    truncated ||= clipped.truncated;
    return { value: clipped.value, sources: ["private"] as const };
  }
  const stdout = stream("stdout");
  const stderr = stream("stderr");
  return {
    status: ok ? "ok" : "error",
    code: result.code,
    ...(truncated && { truncated: true }),
    ...(stdout && { stdout }),
    ...(stderr && { stderr }),
  };
}

function remoteCommand(target: PinnedTarget, plan: Plan) {
  const { action } = plan;
  if (
    action.kind !== "ssh" ||
    action.targetIds.length !== 1 ||
    action.targetIds[0] !== target.id ||
    (plan.routeFingerprint !== undefined && plan.routeFingerprint !== target.fingerprint) ||
    action.containerId !== undefined
  ) {
    return undefined;
  }

  const { command } = action;
  if (command.kind === "checked") return undefined;
  if (action.redirect !== undefined) return undefined;
  if (command.kind === "text") {
    return command.text.trim() && !command.text.includes("\0")
      ? { text: command.text, hostname: false, stdin: command.stdin }
      : undefined;
  }

  const { template, parameters } = command;
  if (template.effect !== "read" || plan.effect !== "read") return undefined;
  if (isHostnameTemplate(template)) {
    return Reflect.ownKeys(parameters).length === 0 && action.resources.length === 0
      ? { text: template.executable, hostname: true }
      : undefined;
  }

  if (template.utilityId === "cat" && isCatTemplate(template)) {
    const { path } = parameters;
    const [resource] = action.resources;
    return sshReadPath(path) &&
      Reflect.ownKeys(parameters).length === 1 &&
      action.resources.length === 1 &&
      resource?.kind === "file" &&
      resource.targetId === target.id &&
      resource.path === path &&
      resource.access === "read"
      ? { text: catCommand(path), hostname: false }
      : undefined;
  }

  if (readUtilitySpec(template.utilityId) && template.utilityId !== "ls") {
    const read = readUtilityAction(action);
    if (!read) return undefined;
    const { flags, operands } = read;
    return {
      text: ["exec", template.executable, ...flags, ...operands.map(quoteWord)].join(" "),
      hostname: false,
    };
  }

  const [flag, count, separator, path] = template.args;
  // shortcut: the remaining template is bounded tail, extend alongside policy.
  if (
    template.executable !== "/usr/bin/tail" ||
    template.args.length !== 4 ||
    flag !== "-n" ||
    typeof count !== "object" ||
    count.type !== "integer" ||
    separator !== "--" ||
    typeof path !== "object" ||
    path.type !== "path" ||
    !count.parameter ||
    !path.parameter ||
    !Object.hasOwn(parameters, count.parameter) ||
    !Object.hasOwn(parameters, path.parameter) ||
    Reflect.ownKeys(parameters).length !== 2
  ) {
    return undefined;
  }
  const lines = parameters[count.parameter];
  const file = parameters[path.parameter];
  if (
    typeof lines !== "number" ||
    !Number.isSafeInteger(lines) ||
    !Number.isSafeInteger(count.min) ||
    !Number.isSafeInteger(count.max) ||
    count.min < 1 ||
    lines < count.min ||
    lines > count.max ||
    typeof file !== "string" ||
    !file.startsWith("/") ||
    file.includes("\0") ||
    !action.resources.every((resource) => resource.kind === "file" && resource.access === "read") ||
    !action.resources.some(
      (resource) =>
        resource.kind === "file" && resource.targetId === target.id && resource.path === file,
    )
  ) {
    return undefined;
  }
  const quoted = "'" + file.replaceAll("'", "'\\''") + "'";
  return { text: `/usr/bin/tail -n ${lines} -- ${quoted}`, hostname: false };
}

/** Run the final approved plan on a POSIX-shell target. Takes ownership of diagnostics only. */
export async function startCommand(
  target: PinnedTarget,
  plan: Plan,
  { diagnostics, spawn, reportRefusal, classifyOutput, classifyExit }: CommandOptions = {},
): Promise<Outcome> {
  const { signal } = plan.scope;
  try {
    const command = remoteCommand(target, plan);
    if (!command) return { status: "notSent" };
    const request = Object.freeze({
      target,
      command: command.text,
      ...(command.stdin !== undefined && { stdin: command.stdin }),
    });
    if (signal.revoked) return { status: "notSent", reason: "CANCELLED" };
    diagnostics ??= await prepareSshDiagnostics(target);

    const channel = diagnostics;
    diagnostics = undefined;
    const result = await openSsh(request, channel, spawn, signal);
    if (result.status !== "exited") return commandFailure(result, reportRefusal);
    const source = plan.delivery === "agent" ? "public" : "private";
    const reason = result.code === 0 ? undefined : classifyExit?.(plan, result.code);
    const exit = {
      ...(reason !== undefined && { reason }),
      code: result.code,
      ...(result.truncated && { truncated: true as const }),
    };
    if (command.hostname) {
      return !result.truncated &&
        result.code === 0 &&
        /^[A-Za-z0-9_.-]{1,253}\r?\n?$/.test(result.stdout)
        ? { status: "ok", ...exit, stdout: { value: result.stdout, sources: [source] } }
        : { status: "error", ...exit };
    }
    const action = plan.action.kind === "ssh" ? plan.action.command : undefined;
    const utilityId = action?.kind === "template" ? action.template.utilityId : undefined;
    const grep = utilityId === "grep";
    const fallback = action?.kind === "text" || utilityId === "cat" || grep ? "private" : source;
    function sources(stream: "stdout" | "stderr"): readonly DataClass[] {
      if (source === "private") return ["private"];
      return classifyOutput?.(plan, stream) ?? [fallback];
    }

    return {
      status: result.code === 0 || (grep && result.code === 1) ? "ok" : "error",
      ...exit,
      stdout: { value: result.stdout, sources: sources("stdout") },
      stderr: { value: result.stderr, sources: sources("stderr") },
    };
  } finally {
    await diagnostics?.close();
  }
}
