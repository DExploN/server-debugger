import type { Outcome } from "../../application/audit-types";
import { isHostnameTemplate, type Plan } from "../../domain/action";
import { classify, truncateValue, utf8Size } from "../../domain/disclosure";
import type { DataClass } from "../../domain/disclosure";
import { quoteWord } from "./resource";
import { openSsh, prepareSshDiagnostics, type SshSpawn } from "./client";
import type { PinnedTarget } from "./target";

interface CommandOptions {
  readonly pipeline?: { readonly commands: readonly string[]; readonly names: readonly string[] };
  readonly diagnostics?: Awaited<ReturnType<typeof prepareSshDiagnostics>>;
  readonly spawn?: SshSpawn;
  readonly classifyOutput?: (plan: Plan, stream: "stdout" | "stderr") => readonly DataClass[];
  readonly classifyExit?: (plan: Plan, code: number) => "PERMISSION" | undefined;
  readonly reportRefusal?: (code: "HOST_KEY" | "AUTH") => void;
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
    if (!pipeline) return undefined;
    const writing = action.redirect !== undefined;
    const stages = writing
      ? [...pipeline.commands.slice(0, -1), "ulimit -f 16384 && exec /usr/bin/cat"]
      : pipeline.commands;
    const names = writing ? [...pipeline.names.slice(0, -1), "buffer"] : pipeline.names;
    const setup = writing
      ? `
spool=$(/usr/bin/mktemp /tmp/server-debugger-pipeline.XXXXXXXX) || exit 1
trap '/usr/bin/rm -f -- "$spool"' EXIT
exec 3>"$spool" 4<"$spool" || exit 1
/usr/bin/rm -- "$spool" || exit 1
trap - EXIT
`
      : "";
    const program = `${setup}
${stages.map((stage) => `( ${stage} ) 2>/dev/null`).join(" | ")}${writing ? " >&3" : ""}
statuses=("\${PIPESTATUS[@]}")
failed=0
unmatched=0
`;
    const checks = names
      .map((name, index) => {
        const status = `\${statuses[${index}]}`;
        return name === "grep"
          ? `case ${status} in 0) ;; 1) unmatched=1 ;; *) failed=1 ;; esac`
          : `(( ${status} == 0 )) || failed=1`;
      })
      .join("\n");
    const write = writing
      ? `
write=skipped
if (( !failed && !unmatched )); then
  ( ${pipeline.commands.at(-1)} ) <&4 2>/dev/null
  write=$?
  (( write == 0 )) || failed=1
fi
`
      : "";
    const finish = `
printf '%s|%s\\n' "\${statuses[*]}" "\${write-none}" >&2
exit "$failed"
`;
    return {
      text: `exec /usr/bin/env -i LC_ALL=C /usr/bin/bash -c ${quoteWord(program + checks + write + finish)}`,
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
    diagnostics ??= await prepareSshDiagnostics();

    const channel = diagnostics;
    diagnostics = undefined;
    const result = await openSsh(request, channel, spawn, signal);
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
        classify(classifyOutput?.(plan, "stdout") ?? []),
        classify(classifyOutput?.(plan, "stderr") ?? []),
      ]);
      if (classification === "secret") return { status: "withheld" };
      const frame = /^([0-9]{1,3}(?: [0-9]{1,3})*)\|([0-9]{1,3}|none|skipped)\n(?![\s\S])/.exec(
        result.stderr,
      );
      const codes = frame?.[1]?.split(" ").map(Number);
      const write = frame?.[2];
      const writing = plan.action.redirect !== undefined;
      const count = pipeline.names.length;
      const catFailed = codes?.[0] === 1 || codes?.[0] === 40;
      const failed = codes?.some(
        (code, index) => code !== 0 && !(code === 1 && pipeline.names[index] === "grep"),
      );
      const unmatched = codes?.some(
        (code, index) => code === 1 && pipeline.names[index] === "grep",
      );
      const writeIsCode = write !== undefined && /^\d+$/.test(write) && Number(write) <= 255;
      const validWrite = writing
        ? failed || unmatched
          ? write === "skipped"
          : writeIsCode
        : write === "none";
      const complete =
        codes &&
        codes.length === count &&
        codes.every((code) => code <= 255) &&
        validWrite &&
        result.code === (failed || (writeIsCode && write !== "0") ? 1 : 0);
      const status = !complete ? "partial" : result.code === 0 ? "ok" : "error";
      const stageStatus =
        complete &&
        [
          ...pipeline.names
            .slice(0, writing ? -1 : count)
            .map((name, index) => `${name}=${codes[index]}`),
          ...(writing ? [`buffer=${codes.at(-1)}`, `write=${write}`] : []),
        ].join(" ");
      const writeStatus =
        complete && write === "skipped"
          ? catFailed
            ? "Ошибка чтения. Запись не выполнена."
            : failed
              ? "Ошибка этапа. Запись не выполнена."
              : "Совпадений нет. Запись не выполнена."
          : undefined;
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
      const fields: [string, string][] = [
        ["status", status],
        ["code", String(result.code)],
        ["truncated", String(truncated)],
      ];
      if (writeStatus) fields.push(["write", writeStatus]);
      if (stdout) fields.push(["stdout", stdout.value]);
      if (stderr) fields.push(["stderr", stderr.value]);
      const operatorTable = {
        columns: fields.map(([heading], id) => ({ id, heading })),
        rows: [
          { id: 0, cells: fields.map(([, value]) => ({ value, sources: ["private"] as const })) },
        ],
      };
      if (classification === "public") {
        return {
          status,
          code: result.code,
          ...(reason !== undefined && { reason }),
          ...(stdout && { stdout }),
          ...(stderr && { stderr }),
          ...(truncated && { truncated: true as const }),
          ...(writeStatus && { operatorTable }),
        };
      }
      return { status: "withheld", operatorTable };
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
