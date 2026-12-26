import type { Outcome } from "../../application/audit-types";
import {
  readUtilityAction,
  readUtilitySpec,
  isCatTemplate,
  isHostnameTemplate,
  type Plan,
} from "../../domain/action";
import { sshReadPath } from "../../domain/pipeline";
import { classify, truncateValue, utf8Size } from "../../domain/disclosure";
import type { DataClass } from "../../domain/disclosure";
import { quoteWord } from "./resource";
import { openSsh, prepareSshDiagnostics, type SshSpawn } from "./client";
import type { PinnedTarget } from "./target";

interface CommandOptions {
  readonly pipeline?: {
    readonly commands: readonly string[];
    readonly names: readonly string[];
    readonly allowPrivateStdout?: boolean;
  };
  readonly diagnostics?: Awaited<ReturnType<typeof prepareSshDiagnostics>>;
  readonly spawn?: SshSpawn;
  readonly classifyOutput?: (plan: Plan, stream: "stdout" | "stderr") => readonly DataClass[];
  readonly classifyExit?: (plan: Plan, code: number) => "PERMISSION" | undefined;
  readonly reportRefusal?: (code: "HOST_KEY" | "AUTH") => void;
}

export function catCommand(path: string): string {
  return `exec /usr/bin/cat -- ${quoteWord(path)}`;
}

function pipelineExitCodes(names: readonly string[]) {
  const lastHead = names.lastIndexOf("head");
  // Upstream utilities can receive SIGPIPE after head has collected all requested lines.
  return names.map((name, index) => [
    0,
    ...(name === "grep" ? [1] : []),
    ...(index < lastHead ? [141] : []),
  ]);
}

function remoteCommand(target: PinnedTarget, plan: Plan, pipeline: CommandOptions["pipeline"]) {
  const { action } = plan;
  if (
    action.kind !== "ssh" ||
    action.targetIds.length !== 1 ||
    action.targetIds[0] !== target.id ||
    (plan.routeFingerprint !== undefined &&
      plan.routeFingerprint !==
        (pipeline
          ? JSON.stringify([target.fingerprint, pipeline.commands])
          : target.fingerprint)) ||
    action.containerId !== undefined
  ) {
    return undefined;
  }

  const { command } = action;
  if (command.kind === "pipeline") {
    if (!pipeline || action.redirect !== undefined || plan.effect !== "read") return undefined;
    const program = `
${pipeline.commands.map((stage) => `( ${stage} ) 2>/dev/null`).join(" | ")}
statuses=("\${PIPESTATUS[@]}")
failed=0
`;
    const checks = pipelineExitCodes(pipeline.names)
      .map((accepted, index) => {
        const status = `\${statuses[${index}]}`;
        return `case ${status} in ${accepted.join("|")}) ;; *) failed=1 ;; esac`;
      })
      .join("\n");
    const finish = `
printf '%s\\n' "\${statuses[*]}" >&2
exit "$failed"
`;
    return {
      text: `exec /usr/bin/env -i LC_ALL=C /usr/bin/bash -c ${quoteWord(program + checks + finish)}`,
      hostname: false,
    };
  }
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
  {
    diagnostics,
    spawn,
    reportRefusal,
    classifyOutput,
    classifyExit,
    pipeline,
  }: CommandOptions = {},
): Promise<Outcome> {
  const { signal } = plan.scope;
  try {
    const command = remoteCommand(target, plan, pipeline);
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
    const pipelineLimits =
      plan.action.kind === "ssh" && plan.action.command.kind === "pipeline"
        ? plan.action.command.limits
        : undefined;
    // Keep the status frame available even when the last stage exceeds the stdout budget.
    const result = await openSsh(
      request,
      channel,
      spawn,
      signal,
      pipelineLimits?.maxBytes,
      pipelineLimits && 64,
    );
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
    if (pipeline && plan.action.kind === "ssh" && plan.action.command.kind === "pipeline") {
      const classification = classify([
        source,
        classify(classifyOutput?.(plan, "stdout") ?? ["private"]),
        classify(classifyOutput?.(plan, "stderr") ?? ["private"]),
      ]);
      if (classification === "secret") return { status: "withheld" };
      const frame = /^([0-9]{1,3}(?: [0-9]{1,3})*)\n(?![\s\S])/.exec(result.stderr);
      const codes = frame?.[1]?.split(" ").map(Number);
      const accepted = pipelineExitCodes(pipeline.names);
      const failed = codes?.some((code, index) => !accepted[index]?.includes(code));
      const complete =
        codes &&
        codes.length === pipeline.names.length &&
        codes.every((code) => code <= 255) &&
        result.code === (failed ? 1 : 0);
      const status = !complete ? "partial" : result.code === 0 ? "ok" : "error";
      const stageStatus =
        complete && pipeline.names.map((name, index) => `${name}=${codes[index]}`).join(" ");
      const limits = plan.action.command.limits;
      let remaining = limits.maxBytes;
      let truncated = !complete || (limits.streams.includes("stdout") && result.truncated);
      function stream(name: "stdout" | "stderr", value: string | undefined) {
        if (value === undefined || !limits.streams.includes(name)) return;
        const clipped = truncateValue(value, remaining);
        truncated ||= clipped.truncated;
        remaining -= utf8Size(clipped.value);
        return { value: clipped.value, sources: [classification] };
      }

      const stdout = stream("stdout", status === "ok" ? result.stdout : undefined);
      const stderr = stream("stderr", stageStatus || undefined);
      if (classification === "public" || (pipeline.allowPrivateStdout && stdout)) {
        return {
          status,
          code: result.code,
          ...(reason !== undefined && { reason }),
          ...(stdout && { stdout }),
          ...(stderr && { stderr }),
          ...(truncated && { truncated: true as const }),
        };
      }
      const fields: [string, string][] = [
        ["status", status],
        ["code", String(result.code)],
        ["truncated", String(truncated)],
      ];
      if (stdout) fields.push(["stdout", stdout.value]);
      if (stderr) fields.push(["stderr", stderr.value]);
      const operatorTable = {
        columns: fields.map(([heading], id) => ({ id, heading })),
        rows: [
          { id: 0, cells: fields.map(([, value]) => ({ value, sources: ["private"] as const })) },
        ],
      };
      return { status: "withheld", operatorTable };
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
