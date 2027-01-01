import { utf8Size } from "./disclosure";
import { isContainerName } from "./container";
import { sshReadPath } from "./pipeline";

const grepPatternBytes = 1024;
const grepMatches = 1000;
const grepContext = 100;
const duDepth = 5;
const psFields = new Set(
  "pid ppid pgid sid tid user uid group gid comm stat state nlwp pcpu %cpu time pmem %mem rss vsz etime etimes start lstart pri ni psr".split(
    " ",
  ),
);
const dfFields = new Set(
  "source fstype size used avail pcent itotal iused iavail ipcent target".split(" "),
);

const dockerSubcommands = {
  "docker-ps": ["ps"],
  "docker-inspect": ["container", "inspect"],
  "docker-logs": ["logs"],
  "docker-exec": ["exec"],
  "docker-stats": ["stats", "--no-stream"],
  "docker-network-inspect": ["network", "inspect"],
} as const;

const systemSnapshots = {
  journalctl: {
    prefix: ["--no-pager", "-n"],
    description:
      'Read recent journal entries. Pass ["N"] with 1–1000 lines, optionally followed by "-u" and one literal .service name.',
    flags: "",
    values: "-u",
  },
  dmesg: {
    prefix: ["--color=never"],
    description: "Read the kernel message buffer. Pass no arguments.",
    flags: "",
    values: "",
  },
  "systemctl-status": {
    executable: "systemctl",
    prefix: ["--no-pager", "status"],
    description: "Check the state and recent messages of one literal .service unit.",
    flags: "",
    values: "",
  },
  "systemctl-show": {
    executable: "systemctl",
    prefix: ["--no-pager", "show"],
    description: "Read the properties of one literal .service unit.",
    flags: "",
    values: "",
  },
  ss: {
    prefix: [],
    description:
      'Inspect TCP/UDP sockets and associated processes. Pass ["-lntup"] for listeners or ["-antup"] for all.',
    flags: "-l -a -n -t -u -p",
    values: "",
  },
  lsof: {
    prefix: ["-nP"],
    description:
      'Pass ["-p","PID"] for open files of one process or ["+L1"] for open unlinked files.',
    flags: "",
    values: "-p",
  },
  lsblk: {
    prefix: [],
    description:
      'List block devices. Pass ["-f"] for filesystem information or [] for the device list.',
    flags: "-f",
    values: "",
  },
  findmnt: {
    prefix: [],
    description: "List current mounts. Pass no arguments.",
    flags: "",
    values: "",
  },
  stat: {
    prefix: ["--"],
    description:
      "Read metadata for one absolute path. Omit a trailing slash to inspect a final symlink itself.",
    flags: "",
    values: "",
  },
  getfacl: {
    prefix: ["--"],
    description: "Read permissions and ACLs for one absolute path.",
    flags: "",
    values: "",
  },
} as const;

export function isSystemSnapshotId(id: string): id is keyof typeof systemSnapshots {
  return Object.hasOwn(systemSnapshots, id);
}

export const dockerExecUtilities = [
  "ls",
  "cat",
  "head",
  "tail",
  "grep",
  "printenv",
  "ps",
  "df",
  "du",
  "hostname",
] as const;

export function readSudoGroup(id: string, stdin: boolean, container: boolean) {
  if (container) return;
  if (isDockerReadId(id)) return "docker";
  if (
    !stdin &&
    (isSystemSnapshotId(id) || ["ps", "ls", "du", "df", "cat", "head", "tail", "grep"].includes(id))
  )
    return "system";
}

export function isDockerReadId(id: string): id is keyof typeof dockerSubcommands {
  return Object.hasOwn(dockerSubcommands, id);
}

const rules = {
  ...systemSnapshots,
  "docker-ps": {
    description: "List running containers. Use -a to include stopped containers.",
    flags: "-a",
    values: "",
  },
  "docker-inspect": {
    description:
      "Read metadata for one literal container name or ID. Use the full Id from its JSON.",
    flags: "",
    values: "",
  },
  "docker-logs": {
    description:
      "Read a finite log snapshot for one literal container name or ID. Use --since=24h or a timestamp and --tail=500 to narrow it.",
    flags: "",
    values: "--since --tail",
  },
  "docker-exec": {
    description:
      'Run one checked utility directly inside a running container. Example args: ["nginx",{"toolId":"cat","revision":"CURRENT","args":["/var/log/nginx/access.log"]}]. Use alone or as the first stage of an outer pipeline.',
    flags: "",
    values: "",
  },
  "docker-stats": {
    description:
      "Read one resource usage snapshot. Pass [] for all running containers or one literal container name or ID.",
    flags: "",
    values: "",
  },
  "docker-network-inspect": {
    description:
      "Read the configuration and connected containers of one literal network name or ID.",
    flags: "",
    values: "",
  },
  ls: {
    description: "List files or directories by absolute path. Hidden names depend on flags.",
    flags: "-a -A -l -h -d -t -S -r -i -n -1",
    values: "",
  },
  cat: {
    description: "Read one or more files by absolute path.",
    flags: "-n -b -s -E -T -v",
    values: "",
  },
  grep: {
    description: `Match a single-line pattern of up to ${grepPatternBytes} UTF-8 bytes. Use -- before a pattern starting with a dash. File paths are required outside a pipeline. -m: 1–${grepMatches}. -A, -B, -C: 0–${grepContext}.`,
    flags: "-E -F -i -v -w -x -o -n -c -l -H -h",
    values: "-m -A -B -C",
  },
  head: {
    description: "Keep up to 1000 lines or 131072 bytes. Supply paths outside a pipeline.",
    flags: "-q",
    values: "-n -c",
  },
  tail: {
    description:
      "Keep up to 1000 lines or 131072 bytes. Counts are unsigned. Supply paths outside a pipeline.",
    flags: "-q",
    values: "-n -c",
  },
  sort: {
    description: "Unavailable: sorting can write temporary files on the server.",
    flags: "-r -u -n -h -f",
    values: "-k -t",
  },
  hostname: {
    description:
      "Read the hostname or addresses. No operands. Use -I only as a standalone command.",
    flags: "-s -f -I",
    values: "",
  },
  ps: {
    description: `Inspect processes. Use -o and --sort with these fields: ${[...psFields].join(", ")}. No full command lines, environments or -- separator.`,
    flags: "-e --no-headers",
    values: "-p -u -C -o --sort",
  },
  df: {
    description: `Report filesystem usage. Paths are optional. Use unique --output columns: ${[...dfFields].join(", ")}.`,
    flags: "-h -i -T -l",
    values: "-B --output",
  },
  du: {
    description: `Report directory sizes for absolute paths with -x and either -s or -d (0–${duDepth}).`,
    flags: "-h -s -x --apparent-size",
    values: "-d -B",
  },
  printenv: { description: "Read one exported variable by literal name.", flags: "", values: "" },
};

type Utility = keyof typeof rules;

export function isReadCommandId(id: string): id is Utility {
  return Object.hasOwn(rules, id);
}
type Part = string | { readonly _raw: string } | { readonly _substitution: unknown };
export type ReadCommandWord = Part | { readonly _concat: readonly Part[] };
type Position = "path" | "pattern" | "pid";

// Bump when the semantic checks change, including limits and permitted positions.
export const readCommandRevision = "10";
export const rawPathPattern = "^[A-Za-z0-9_./+-]+(?![\\s\\S])";
const rawPathPart = new RegExp(rawPathPattern);

export function readCommandRules(
  toolId: string,
  executable: string | undefined,
  allowedArgs: readonly string[] | undefined,
  templateArgs?: readonly unknown[],
) {
  if (!isReadCommandId(toolId) || !allowedArgs || executable === undefined) return;
  const id = toolId;
  const rule = rules[id];
  const prefix = isDockerReadId(id)
    ? dockerSubcommands[id]
    : "prefix" in rule
      ? rule.prefix
      : undefined;
  const expectedExecutable = isDockerReadId(id)
    ? "docker"
    : "executable" in rule
      ? rule.executable
      : id;
  if (
    executable !== expectedExecutable ||
    (prefix &&
      (templateArgs?.length !== prefix.length ||
        !prefix.every((word, index) => templateArgs[index] === word)))
  )
    return;
  const flags = new Set(rule.flags.split(" ").filter(Boolean));
  const values = new Set(rule.values.split(" ").filter(Boolean));
  const options = [...flags, ...values].sort();
  if (
    allowedArgs.length !== options.length ||
    !options.every((option) => allowedArgs.includes(option))
  )
    return;
  return {
    id,
    executable,
    prefix,
    values,
    flags,
    description: `${id} — ${rule.description} ${options.length ? `Options: ${options.join(" ")}.` : "No options."}`,
    key: JSON.stringify([
      readCommandRevision,
      id,
      executable,
      options,
      ...(prefix ? [prefix] : []),
    ]),
  };
}

function decimal(value: string, min: number, max: number) {
  return /^[0-9]+$/.test(value) && Number(value) >= min && Number(value) <= max;
}

function serviceUnit(value: ReadCommandWord | undefined) {
  return (
    typeof value === "string" &&
    value.length <= 255 &&
    /^(?!-)(?:[A-Za-z0-9_.:-]|\\x[0-9a-fA-F]{2})+(?:@(?:[A-Za-z0-9_.:-]|\\x[0-9a-fA-F]{2})*)?\.service$/.test(
      value,
    )
  );
}

function validSnapshotArgs(id: keyof typeof systemSnapshots, args: readonly ReadCommandWord[]) {
  const [first, second, third] = args;
  switch (id) {
    case "journalctl":
      return (
        typeof first === "string" &&
        /^[1-9][0-9]{0,3}$/.test(first) &&
        Number(first) <= 1000 &&
        (args.length === 1 || (args.length === 3 && second === "-u" && serviceUnit(third)))
      );
    case "systemctl-status":
    case "systemctl-show":
      return args.length === 1 && serviceUnit(first);
    case "dmesg":
    case "findmnt":
      return args.length === 0;
    case "ss":
      return args.length === 1 && (first === "-lntup" || first === "-antup");
    case "lsof":
      return (
        (args.length === 1 && first === "+L1") ||
        (args.length === 2 &&
          first === "-p" &&
          typeof second === "string" &&
          decimal(second, 1, 2_147_483_647))
      );
    case "lsblk":
      return args.length === 0 || (args.length === 1 && first === "-f");
    case "stat":
      return args.length === 1 && sshReadPath(first) && (first === "/" || !first.endsWith("/"));
    case "getfacl":
      return args.length === 1 && sshReadPath(first);
  }
}

function staticValue(position: Position, value: string) {
  switch (position) {
    case "path":
      return sshReadPath(value);
    case "pattern":
      return utf8Size(value) <= grepPatternBytes && !value.includes("\n");
    case "pid":
      return decimal(value, 1, 2_147_483_647);
  }
}

function partsOf(word: ReadCommandWord) {
  return typeof word !== "string" && "_concat" in word ? word._concat : [word];
}

function validWord(position: Position, word: ReadCommandWord) {
  const parts = partsOf(word);
  const literals: string[] = [];
  let dynamic = false;
  for (const part of parts) {
    if (typeof part === "string") literals.push(part);
    else if ("_raw" in part) {
      if (position !== "path" || !rawPathPart.test(part._raw)) return false;
      literals.push(part._raw);
    } else {
      dynamic = true;
    }
  }
  const value = literals.join("");
  if (!dynamic || position === "pattern") return staticValue(position, value);
  if (position === "pid") return false;
  const prefix = parts.find((part) => part !== "");
  return (
    prefix !== undefined &&
    (typeof prefix === "string"
      ? prefix.startsWith("/")
      : "_raw" in prefix && prefix._raw.startsWith("/")) &&
    sshReadPath(value)
  );
}

function blockSize(value: string) {
  const size = /^([0-9]+)([KMGTPE]?)(iB|B)?$/.exec(value);
  if (!size?.[1] || size[2] === undefined || (size[3] && !size[2])) return false;
  const power = " KMGTPE".indexOf(size[2] || " ");
  const bytes = BigInt(size[1]) * BigInt(size[3] === "B" ? 1000 : 1024) ** BigInt(power);
  return bytes > 0n && bytes <= 9_223_372_036_854_775_807n;
}

function optionValue(id: Utility, option: string, value: ReadCommandWord) {
  if (id === "ps" && option === "-p") return validWord("pid", value);
  if (typeof value !== "string") return false;
  switch (option) {
    case "--tail":
      return decimal(value, 0, Number.MAX_SAFE_INTEGER);
    case "--since":
      return (
        /^[0-9]+(?:\.[0-9]{1,9})?$/.test(value) ||
        /^(?:[0-9]+(?:\.[0-9]+)?(?:ns|us|µs|μs|ms|s|m|h))+$/.test(value) ||
        (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
          Number.isFinite(Date.parse(value)))
      );
    case "-n":
      return decimal(value, 1, 1000);
    case "-m":
      return decimal(value, 1, grepMatches);
    case "-c":
      return decimal(value, 1, 131_072);
    case "-A":
    case "-C":
      if (id === "grep") return decimal(value, 0, grepContext);
      return value.split(",").every((name) => /^[A-Za-z0-9_.][A-Za-z0-9_.+-]{0,127}$/.test(name));
    case "-B":
      return id === "grep" ? decimal(value, 0, grepContext) : blockSize(value);
    case "-d":
      return decimal(value, 0, duDepth);
    case "-u":
      return value.split(",").every((name) => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(name));
    case "-o":
      return value.split(",").every((field) => psFields.has(field));
    case "--sort":
      return value.split(",").every((field) => psFields.has(field.replace(/^[+-]/, "")));
    case "--output":
      return value.split(",").every((field) => dfFields.has(field));
    default:
      return false;
  }
}

export function validateReadArgs<Args extends readonly ReadCommandWord[]>(
  rule: NonNullable<ReturnType<typeof readCommandRules>>,
  args: Args,
  stdin: boolean,
) {
  const { id, executable, key, prefix } = rule;
  const refuse = (reason: string) => ({ ok: false, reason: `${id}: ${reason}` }) as const;
  if (id === "sort") return refuse("cannot guarantee sorting without temporary files");
  const validText = (part: Part) => {
    const text = typeof part === "string" ? part : "_raw" in part ? part._raw : undefined;
    return (
      text === undefined || (text.isWellFormed() && !text.includes("\0") && utf8Size(text) <= 4096)
    );
  };
  if (
    !args.every((word) =>
      typeof word !== "string" && "_concat" in word
        ? word._concat.length > 0 && word._concat.every(validText)
        : validText(word),
    )
  )
    return refuse("invalid argument text");
  if (isSystemSnapshotId(id)) {
    if (stdin) return refuse("incompatible stdin mode");
    if (!validSnapshotArgs(id, args)) return refuse("expected the documented snapshot arguments");
    return {
      ok: true,
      id,
      executable,
      prefix,
      args,
      key,
      operandIndex: args.length,
      separator: false,
    } as const;
  }
  const used = new Set<string>();
  const outputFields = new Set<string>();
  let index = 0;
  let separator = false;

  for (; index < args.length; index++) {
    const arg = args[index];
    if (typeof arg !== "string" || !arg.startsWith("-")) break;
    if (arg === "--") {
      index++;
      separator = true;
      break;
    }
    const [long, suffix] = arg.split(/=(.*)/s);
    if (id === "docker-ps" && (arg !== "-a" || used.has("-a")))
      return refuse("expected at most one -a option");
    const options = arg.startsWith("--")
      ? [long ?? arg]
      : arg
          .slice(1)
          .split("")
          .map((name) => `-${name}`);
    if (!options.length) break;

    for (const [offset, option] of options.entries()) {
      const takesValue = rule.values.has(option);
      if (
        !takesValue &&
        (!rule.flags.has(option) || (option.startsWith("--") && suffix !== undefined))
      ) {
        return refuse("option is outside the allowed list");
      }
      used.add(option);
      if (!takesValue) continue;
      if (offset !== options.length - 1)
        return refuse("value-taking short option must end its group");
      const value = option.startsWith("--") ? suffix : args[++index];
      if (value === undefined || !optionValue(id, option, value)) {
        return refuse(`missing or invalid value for ${option}`);
      }
      if (option === "--output" && typeof value === "string") {
        for (const field of value.split(",")) {
          if (outputFields.has(field)) return refuse("duplicate df output field");
          outputFields.add(field);
        }
      }
    }
  }

  const count = (...options: string[]) => options.filter((option) => used.has(option)).length;
  if (
    (id === "grep" && count("-E", "-F") > 1) ||
    ((id === "head" || id === "tail") && count("-n", "-c") > 1) ||
    (id === "hostname" && count("-s", "-f", "-I") > 1) ||
    (id === "df" && used.has("--output") && count("-i", "-T") > 0) ||
    ((id === "df" || id === "du") && count("-h", "-B") > 1) ||
    (id === "du" && count("-s", "-d") > 1)
  )
    return refuse("incompatible options");

  const streams = id === "grep" || id === "head" || id === "tail";
  if (stdin && !streams) return refuse("incompatible stdin mode");
  const operandIndex = index;
  if (id === "docker-ps") {
    if (separator || index !== args.length) return refuse("positional arguments are forbidden");
  } else if (id === "docker-stats") {
    if (
      (separator || args.length > 0) &&
      (args.length !== index + 1 || !isContainerName(args[index]))
    )
      return refuse("expected no arguments or one literal container name or ID");
  } else if (id === "docker-network-inspect") {
    const network = args[index];
    // Docker inserts the name into a single API path segment.
    if (
      args.length !== index + 1 ||
      typeof network !== "string" ||
      !network ||
      network.startsWith("-") ||
      network === "." ||
      network === ".." ||
      /[\s\p{Cc}*?[\]{}\\/%#]/u.test(network)
    )
      return refuse("expected one literal network name or ID");
  } else if (isDockerReadId(id)) {
    const container = args[index];
    if (args.length !== index + 1 || !isContainerName(container))
      return refuse("expected one literal container name or ID");
  } else if (id === "hostname" || id === "ps") {
    if (index !== args.length) return refuse("positional arguments are forbidden");
    if (id === "ps" && separator) return refuse("ps does not accept '--'");
  } else if (id === "printenv") {
    const name = args[index];
    if (
      args.length !== index + 1 ||
      typeof name !== "string" ||
      !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)
    )
      return refuse("expected exactly one static variable name");
  } else {
    if (id === "grep") {
      const pattern = args[index];
      if (pattern === undefined || !validWord("pattern", pattern))
        return refuse(`expected one pattern of at most ${grepPatternBytes} bytes`);
      const prefix = partsOf(pattern).find((part) => part !== "");
      if (!separator && typeof prefix === "string" && prefix.startsWith("-"))
        return refuse("a pattern starting with '-' requires '--'");
      index++;
    }
    if (stdin && index !== args.length) return refuse("paths are forbidden with stdin");
    if (!stdin && id !== "df" && index === args.length) return refuse("expected an absolute path");
    if (id === "du" && (!used.has("-x") || count("-s", "-d") !== 1))
      return refuse("requires -x and either -s or -d");
    for (; index < args.length; index++) {
      const path = args[index];
      if (path === undefined || !validWord("path", path))
        return refuse("expected a path with an absolute literal prefix and no shell masks");
    }
  }
  return { ok: true, id, executable, prefix, args, key, operandIndex, separator } as const;
}
