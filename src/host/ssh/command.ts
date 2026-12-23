import type { Outcome } from "../../application/audit-types";
import { isHostnameTemplate, type Plan } from "../../domain/action";
import type { DataClass } from "../../domain/disclosure";
import { openSsh, prepareSshDiagnostics } from "./client";
import type { PinnedTarget } from "./target";

interface CommandOptions {
  readonly diagnostics?: Awaited<ReturnType<typeof prepareSshDiagnostics>>;
  readonly spawn?: Parameters<typeof openSsh>[3];
  readonly classifyOutput?: (plan: Plan, stream: "stdout" | "stderr") => readonly DataClass[];
  readonly classifyExit?: (plan: Plan, code: number) => "PERMISSION" | undefined;
  readonly reportRefusal?: (code: "HOST_KEY" | "AUTH") => void;
}

function remoteCommand(target: PinnedTarget, plan: Plan) {
  const { action } = plan;
  if (
    action.kind !== "ssh" ||
    action.targetIds.length !== 1 ||
    action.targetIds[0] !== target.id ||
    (plan.routeFingerprint !== undefined && plan.routeFingerprint !== target.fingerprint) ||
    action.containerId !== undefined ||
    action.redirect !== undefined
  ) {
    return undefined;
  }

  const { command } = action;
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

  const [flag, count, separator, path] = template.args;
  // shortcut: hostname and bounded tail are the verified templates, extend alongside policy.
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
    if (signal.revoked) return { status: "notSent", reason: "CANCELLED" };
    diagnostics ??= await prepareSshDiagnostics();
    if (signal.revoked) return { status: "notSent", reason: "CANCELLED" };

    const channel = diagnostics;
    diagnostics = undefined;
    const result = await openSsh(target, command.text, channel, spawn, signal, command.stdin);
    if (result.status === "refused") {
      try {
        reportRefusal?.(result.code);
      } catch {
        // Reporting cannot change the proven refusal.
      }
      return { status: "notSent" };
    }
    if (result.status === "notStarted") return { status: "notSent", reason: result.code };
    if (result.status === "unknown") {
      return { status: "unknown", reason: result.reason };
    }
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
    const fallback =
      plan.action.kind === "ssh" && plan.action.command.kind === "text" ? "private" : source;
    function sources(stream: "stdout" | "stderr"): readonly DataClass[] {
      if (source === "private") return ["private"];
      return classifyOutput?.(plan, stream) ?? [fallback];
    }

    return {
      status: result.code === 0 ? "ok" : "error",
      ...exit,
      stdout: { value: result.stdout, sources: sources("stdout") },
      stderr: { value: result.stderr, sources: sources("stderr") },
    };
  } finally {
    await diagnostics?.close();
  }
}
