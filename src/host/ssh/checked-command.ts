import type { PreparedCommand } from "../../application/ports";
import { commandParts } from "../../application/command-input";
import type { CommandCall, UtilityCall } from "../../contracts/command";
import { quoteWord } from "./resource";

const shell = (program: string) =>
  `exec /usr/bin/env -i LC_ALL=C /usr/bin/bash -c ${quoteWord(program)}`;
const quoteArgument = (value: string) => (value === "--" ? value : quoteWord(value));

const capture = `capture() {
  local -a statuses
  value=
  ( trap - EXIT; "$2" ) </dev/null | IFS= read -r -d "" -n "$(($1 + 1))" value
  statuses=("\${PIPESTATUS[@]}")
  if (( \${#value} > $1 )); then
    printf '%s\\n' "Substitution source output exceeded its limit; consumer skipped" >&2
    return 65
  fi
  if (( statuses[1] != 1 )); then
    printf '%s\\n' "Substitution source contains an invalid byte; consumer skipped" >&2
    return 66
  fi
  if [[ \${statuses[0]} != 0 && ! ( \${statuses[0]} == 1 && $3 == grep ) ]]; then
    printf 'Substitution source failed (%d); consumer skipped\\n' "\${statuses[0]}" >&2
    return 67
  fi
  if ! printf %s "$value" | /usr/bin/iconv -f UTF-8 -t UTF-8 >/dev/null 2>&1; then
    printf '%s\\n' "Substitution source is not UTF-8; consumer skipped" >&2
    return 66
  fi
  if [[ $3 == hostname-name ]]; then
    local name=$value
    if [[ $name == *$'\\n' ]]; then name=\${name%$'\\n'}; name=\${name%$'\\r'}; fi
    [[ $name =~ ^[A-Za-z0-9_.-]{1,253}$ ]] || invalid_value
  else
    while [[ $value == *$'\\n' ]]; do value=\${value%$'\\n'}; done
    if [[ $3 == hostname ]]; then value=\${value%$'\\r'}; fi
  fi
}
invalid_value() {
  printf '%s\\n' "Invalid argument after substitution; consumer skipped" >&2
  exit 66
}`;

const runStage = `finish_pipeline() {
  printf 'pipeline %s end %d %s\\n' "$1" "$2" "\${stage_codes[*]}" >&2
  if [[ -n $work ]]; then /usr/bin/rm -rf -- "$work"; fi
}
stage() {
  local status size
  local -a statuses
  if (( $# == 5 )); then
    ( trap - EXIT; "$1" ) < "$3" | /usr/bin/head -c "$(($5 + 1))" > "$4"
    statuses=("\${PIPESTATUS[@]}")
    status=\${statuses[0]}
    stage_codes+=("$2=$status")
    size=$(/usr/bin/wc -c < "$4") || return 65
    if (( statuses[1] != 0 || size > $5 )); then
      printf '%s\\n' "Pipeline stage output exceeded its limit or could not be captured; consumer skipped" >&2
      return 65
    fi
  else
    ( trap - EXIT; "$1" ) < "$3"
    status=$?
    stage_codes+=("$2=$status")
  fi
  [[ $status == 0 || ( $status == 1 && $2 == grep ) ]]
}`;

export function checkedCommand({ input, composition }: PreparedCommand) {
  let nextCall = 0;
  let nextValue = 0;
  let validatesHostname = false;
  const pipelines = new Map<string, readonly { name: string; toolId: string }[]>();
  const consumers = new Map<string, { toolId: string; sources: readonly string[] }>();
  const functions: string[] = [];

  function define(call: CommandCall): string {
    const name = `call${++nextCall}`;
    const body = call.kind === "utility" ? utility(call, name) : pipeline(name, call.args);
    if (call.toolId === "hostname") {
      validatesHostname = true;
      functions.push(`${name}_raw() {\n${body.join("\n")}\n}`);
      functions.push(
        `${name}() {\nlocal value\ncapture 255 ${name}_raw hostname-name || return $?\nprintf %s "$value"\n}`,
      );
    } else {
      functions.push(`${name}() {\n${body.join("\n")}\n}`);
    }
    return name;
  }

  function pipeline(name: string, stages: readonly UtilityCall[]) {
    const planned = stages.map((stage) => ({ name: define(stage), toolId: stage.toolId }));
    const invocations = planned.map(({ name, toolId }, index) => {
      const args = [name, toolId, index ? `"$work/${index}"` : "/dev/null"];
      if (index < stages.length - 1)
        args.push(`"$work/${index + 1}"`, String(composition.limits(stages[index]!).maxBytes));
      return `stage ${args.join(" ")} || exit $?`;
    });
    pipelines.set(name, planned);
    return [
      "stage_codes=()",
      "work=",
      `printf '%s\\n' 'pipeline ${name} start' >&2`,
      `trap 'finish_pipeline ${name} "$?"' EXIT`,
      "work=$(/usr/bin/mktemp -d /tmp/server-debugger-pipeline.XXXXXXXX) || exit 65",
      ...invocations,
    ];
  }

  function utility(call: UtilityCall, name = "") {
    const command = composition.command(call);
    const words: { argument: string; mask: boolean }[] = [];
    const setup: string[] = [];
    const sources: string[] = [];
    for (const [index, word] of command.args.entries()) {
      if (!command.separator && index === command.operandIndex)
        words.push({ argument: "--", mask: false });
      let literal = "";
      let expression = "";
      let mask = false;
      let dynamic = false;
      for (const part of commandParts(word)) {
        if (typeof part === "string") {
          literal += part;
          expression += quoteWord(part);
        } else if ("_raw" in part) {
          literal += part._raw;
          expression += part._raw;
          mask ||= /[*?[]/.test(part._raw);
        } else {
          const source = part._substitution;
          const variable = `value${++nextValue}`;
          const limit = Math.min(4095, composition.limits(source).maxBytes);
          const entry = define(source);
          setup.push(`capture ${limit} ${entry} ${source.toolId} || exit $?`);
          if (source.kind === "pipeline") sources.push(entry);
          else sources.push(...(consumers.get(entry)?.sources ?? []));
          setup.push(`${variable}=$value`);
          expression += `"$${variable}"`;
          dynamic = true;
        }
      }
      if (dynamic) {
        const position = command.positions.find((entry) => entry.index === index)?.kind;
        setup.push(`word=${expression}`);
        if (position === "path") {
          setup.push("[[ $word == /* && ${#word} -le 4095 ]] || invalid_value");
        } else if (position === "pattern") {
          setup.push("[[ $word != *$'\\n'* && ${#word} -le 1024 ]] || invalid_value");
        } else if (position === "pid") {
          setup.push(
            'pid=${word#"${word%%[!0]*}"}',
            "[[ $word =~ ^[0-9]+$ && ${#word} -le 4095 && ${#pid} -le 10 && -n $pid ]] && (( 10#$pid <= 2147483647 )) || invalid_value",
          );
        } else {
          throw new Error("Unchecked substitution position");
        }
      }
      words.push({ argument: mask || dynamic ? expression : quoteArgument(literal), mask });
    }

    const executable = `exec ${command.executable}`;
    const stderr = composition.composed ? " 2>/dev/null" : "";
    const hasMask = words.some(({ mask }) => mask);
    if (!hasMask && setup.length === 0)
      return [[executable, ...words.map(({ argument }) => argument)].join(" ") + stderr];

    if (sources.length) consumers.set(name, { toolId: command.id, sources });
    const marker = sources.length ? `${command.id} ${name}` : command.id;
    return [
      ...setup,
      ...(hasMask
        ? [
            "shopt -s nullglob globskipdots || exit 65",
            "args=()",
            "overflow=0",
            "append_mask() {",
            '  if (( $# == 0 )); then printf "%s\\n" "Path mask did not match any files" >&2; exit 64; fi',
            "  if (( overflow || ${#args[@]} + $# > 256 )); then overflow=1; return; fi",
            '  args+=("$@")',
            "}",
          ]
        : ["args=()", "overflow=0"]),
      'limit() { printf "%s\\n" "Expanded command exceeds argument limits" >&2; exit 65; }',
      ...words.map(({ argument, mask }) =>
        mask ? `append_mask ${argument}` : `args+=(${argument})`,
      ),
      "if (( overflow || ${#args[@]} > 256 )); then limit; fi",
      "bytes=0",
      'for arg in "${args[@]}"; do',
      "  (( bytes += ${#arg} + 1 ))",
      "  if (( ${#arg} > 4095 || bytes > 65536 )); then limit; fi",
      "done",
      ...(setup.length ? [`printf '%s\\n' 'Starting ${marker}' >&2`] : []),
      `${executable} "\${args[@]}"${stderr}`,
    ];
  }

  const root = input.command;
  if (!composition.composed && root.kind === "utility") {
    const body = utility(root);
    return { text: body.length === 1 ? body[0]! : shell(body.join("\n")), pipelines, consumers };
  }
  const entry = define(root);
  const text = shell(
    [
      ...(nextValue || validatesHostname ? ["shopt -s lastpipe", capture] : []),
      ...(pipelines.size ? [runStage] : []),
      ...functions,
      `( ${entry} )`,
      "status=$?",
      'printf "checked exit=%d\\n" "$status" >&2',
      'exit "$status"',
    ].join("\n"),
  );
  return {
    text,
    pipelines,
    consumers,
    entry,
    rootPipeline: root.kind === "pipeline" ? entry : undefined,
  };
}

export function completePipelines(
  { pipelines, consumers, entry, rootPipeline }: ReturnType<typeof checkedCommand>,
  stderr: string,
  exitCode: number,
  ok: boolean,
) {
  const plannedOrder = [...pipelines.keys()];
  const active: string[] = [];
  const finished = new Set<string>();
  const successful = new Set<string>();
  const started = new Set<string>();
  const missingStart = (name: string, code: number) =>
    consumers.has(name) && !started.has(name) && (code < 64 || code > 67);
  let lastStage = -1;
  for (const line of stderr.split("\n")) {
    const consumer = /^Starting ([a-z]+) (call[0-9]+)$/.exec(line);
    if (consumer) {
      const name = consumer[2]!;
      const expected = consumers.get(name);
      if (
        !expected ||
        consumer[1] !== expected.toolId ||
        started.has(name) ||
        !expected.sources.every((source) => successful.has(source))
      )
        return false;
      started.add(name);
      continue;
    }
    if (!line.startsWith("pipeline ")) continue;
    const start = /^pipeline (call[0-9]+) start$/.exec(line);
    if (start) {
      const name = start[1]!;
      if (!pipelines.has(name) || active.includes(name) || finished.has(name)) return false;
      active.push(name);
      continue;
    }
    const end = /^pipeline (call[0-9]+) end ([0-9]{1,3}) (.*)$/.exec(line);
    if (!end || end[1] !== active.pop()) return false;
    const name = end[1]!;
    const status = Number(end[2]);
    const expected = pipelines.get(name)!;
    const reported = end[3] ? end[3].split(" ") : [];
    const index = plannedOrder.indexOf(name);
    if (index <= lastStage || (name === rootPipeline && status !== exitCode)) return false;
    lastStage = index;
    let failure = -1;
    for (const [position, entry] of reported.entries()) {
      const part = /^([a-z]+)=([0-9]{1,3})$/.exec(entry);
      const stage = expected[position];
      if (
        !part ||
        !stage ||
        part[1] !== stage.toolId ||
        Number(part[2]) > 255 ||
        failure !== -1 ||
        missingStart(stage.name, Number(part[2]))
      )
        return false;
      if (part[2] !== "0" && !(part[1] === "grep" && part[2] === "1")) failure = position;
    }
    if (status === 0) {
      if (reported.length !== expected.length || failure !== -1) return false;
      successful.add(name);
    } else if (ok || (status !== 1 && status !== 65)) {
      return false;
    } else if (status === 1 ? failure === -1 : reported.length >= expected.length) {
      return false;
    }
    finished.add(name);
  }
  return (
    active.length === 0 &&
    (!rootPipeline || finished.has(rootPipeline)) &&
    (!entry || !missingStart(entry, exitCode)) &&
    (!ok || finished.size === pipelines.size)
  );
}
