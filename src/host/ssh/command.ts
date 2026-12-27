import { isIP } from "node:net";
import type { PreparedCommand } from "../../application/agent/command-turn";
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
import { openSsh, prepareSshDiagnostics, type SshResult, type SshSpawn } from "./client";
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

function checkedCommand(prepared: PreparedCommand) {
  const [command] = prepared.commands;
  if (!command || prepared.input.command.kind !== "utility" || prepared.commands.length !== 1)
    return;

  const words: { literal: string; mask?: string }[] = [];
  for (const [index, word] of command.args.entries()) {
    if (!command.separator && index === command.operandIndex) words.push({ literal: "--" });
    const parts = typeof word !== "string" && "_concat" in word ? word._concat : [word];
    let literal = "";
    let pattern = "";
    let glob = false;
    for (const part of parts) {
      if (typeof part === "string") {
        literal += part;
        pattern += quoteWord(part);
      } else if ("_raw" in part) {
        literal += part._raw;
        pattern += part._raw;
        glob ||= /[*?[]/.test(part._raw);
      } else {
        return;
      }
    }
    words.push({ literal, ...(glob && { mask: pattern }) });
  }

  const quoteArgument = (value: string) => (value === "--" ? value : quoteWord(value));
  if (!words.some(({ mask }) => mask !== undefined)) {
    return ["exec", command.executable, ...words.map(({ literal }) => quoteArgument(literal))].join(
      " ",
    );
  }

  // shortcut: Bash collects each mask before counting matches, use streaming traversal if expansion itself needs a strict memory budget.
  const program = [
    "shopt -s nullglob globskipdots || exit 65",
    "args=()",
    "overflow=0",
    "append_mask() {",
    '  if (( $# == 0 )); then printf "%s\\n" "Path mask did not match any files" >&2; exit 64; fi',
    "  if (( overflow || ${#args[@]} + $# > 256 )); then overflow=1; return; fi",
    '  args+=("$@")',
    "}",
    'limit() { printf "%s\\n" "Expanded command exceeds argument limits" >&2; exit 65; }',
    ...words.map(({ literal, mask }) =>
      mask === undefined ? `args+=(${quoteArgument(literal)})` : `append_mask ${mask}`,
    ),
    "if (( overflow || ${#args[@]} > 256 )); then limit; fi",
    "bytes=0",
    'for arg in "${args[@]}"; do',
    "  (( bytes += ${#arg} + 1 ))",
    "  if (( ${#arg} > 4095 || bytes > 65536 )); then limit; fi",
    "done",
    `exec ${command.executable} "\${args[@]}"`,
  ].join("\n");
  return `exec /usr/bin/env -i LC_ALL=C /usr/bin/bash -c ${quoteWord(program)}`;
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

/** Internal route for a standalone checked command. The caller owns the pinned target. */
export async function startReadCommand(
  target: PinnedTarget,
  prepared: PreparedCommand,
  { spawn, reportRefusal }: Pick<CommandOptions, "spawn" | "reportRefusal"> = {},
): Promise<Outcome> {
  const { guard, input, commands } = prepared;
  const [utility] = commands;
  if (!utility || input.targetId !== target.id) return { status: "notSent" };
  if (!guard.current()) return { status: "notSent", reason: "CANCELLED" };
  const command = checkedCommand(prepared);
  if (!command) return { status: "notSent" };
  const signal = {
    get revoked() {
      return !guard.current();
    },
    subscribe: guard.subscribe,
  };
  let diagnostics: CommandOptions["diagnostics"] = await prepareSshDiagnostics(target);
  let result: SshResult;
  try {
    if (target.refresh && !(await target.refresh()))
      return { status: "notSent", reason: "PERMISSION" };
    const channel = diagnostics;
    diagnostics = undefined;
    result = await openSsh({ target, command }, channel, spawn, signal);
  } finally {
    await diagnostics?.close();
  }
  if (result.status !== "exited") return commandFailure(result, reportRefusal);
  const exit = { code: result.code, ...(result.truncated && { truncated: true as const }) };
  if (utility.id === "hostname") {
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
  return {
    status: result.code === 0 || (utility.id === "grep" && result.code === 1) ? "ok" : "error",
    ...exit,
    stdout: { value: result.stdout, sources: ["private"] },
    stderr: { value: result.stderr, sources: ["private"] },
  };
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
