import { utf8Size } from "./disclosure";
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

const rules = {
  ls: {
    description:
      "List files or directories by absolute path. Hidden names depend on flags and masks.",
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
    description: "Sort the previous stage output. Use numeric field keys and a one-byte delimiter.",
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
const rulesVersion = 3;

export function readCommandRules(
  toolId: string,
  executable: string | undefined,
  allowedArgs: readonly string[] | undefined,
) {
  if (!isReadCommandId(toolId) || executable !== `/usr/bin/${toolId}` || !allowedArgs) return;
  const id = toolId;
  const rule = rules[id];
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
    values,
    flags,
    description: `${id} — ${rule.description} ${options.length ? `Options: ${options.join(" ")}.` : "No options."}`,
    key: JSON.stringify([rulesVersion, id, executable, options]),
  };
}

function decimal(value: string, min: number, max: number) {
  return /^[0-9]+$/.test(value) && Number(value) >= min && Number(value) <= max;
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

function rawPathPart(value: string) {
  if (!/^(?:[A-Za-z0-9_./+*?-]|\[(?:[A-Za-z0-9](?:-[A-Za-z0-9])?)+\])+(?![\s\S])/.test(value))
    return false;
  for (const [range] of value.matchAll(/\[[^\]]+\]/g)) {
    for (const [, from, to] of range.matchAll(/([A-Za-z0-9])-([A-Za-z0-9])/g)) {
      if (from !== undefined && to !== undefined && from > to) return false;
    }
  }
  return true;
}

function validWord(position: Position, word: ReadCommandWord) {
  if (typeof word === "string") return staticValue(position, word);
  const parts = partsOf(word);
  if (position !== "path" && parts.some((part) => typeof part !== "string" && "_raw" in part)) {
    return false;
  }
  if (parts.every((part) => typeof part === "string")) return staticValue(position, parts.join(""));
  if (position !== "path") {
    const literals = parts.filter((part) => typeof part === "string").join("");
    return position === "pid"
      ? literals === "" || decimal(literals, 0, 2_147_483_647)
      : staticValue(position, literals);
  }
  if (parts.some((part) => typeof part !== "string" && "_raw" in part && !rawPathPart(part._raw)))
    return false;
  if (parts.every((part) => typeof part === "string" || "_raw" in part)) {
    return sshReadPath(parts.map((part) => (typeof part === "string" ? part : part._raw)).join(""));
  }
  const prefix = parts.find((part) => part !== "");
  return typeof prefix === "string"
    ? prefix.startsWith("/")
    : prefix !== undefined && ("_substitution" in prefix || prefix._raw.startsWith("/"));
}

function sortKey(value: string) {
  if (!/^[0-9]+(?:\.[0-9]+)?(?:,[0-9]+(?:\.[0-9]+)?)?$/.test(value)) return false;
  return value.split(",").every((part, index) => {
    const [field, offset] = part.split(".");
    return (
      field !== undefined &&
      decimal(field, 1, 2_147_483_647) &&
      (offset === undefined || decimal(offset, index === 0 ? 1 : 0, 2_147_483_647))
    );
  });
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
    case "-k":
      return sortKey(value);
    case "-t":
      return utf8Size(value) === 1 && value !== "\n";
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
  const { id, executable, key } = rule;
  const refuse = (reason: string) => ({ ok: false, reason: `${id}: ${reason}` }) as const;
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
  const used = new Set<string>();
  const outputFields = new Set<string>();
  const positions: { index: number; kind: Position }[] = [];
  let index = 0;
  let separator = false;
  let sortSeparator: ReadCommandWord | undefined;

  for (; index < args.length; index++) {
    const arg = args[index];
    if (typeof arg !== "string" || !arg.startsWith("-")) break;
    if (arg === "--") {
      index++;
      separator = true;
      break;
    }
    const [long, suffix] = arg.split(/=(.*)/s);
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
      if (option === "-t") {
        if (sortSeparator !== undefined && sortSeparator !== value)
          return refuse("conflicting sort separators");
        sortSeparator = value;
      }
      if (option === "--output" && typeof value === "string") {
        for (const field of value.split(",")) {
          if (outputFields.has(field)) return refuse("duplicate df output field");
          outputFields.add(field);
        }
      }
      if (option === "-p") positions.push({ index, kind: "pid" });
    }
  }

  const count = (...options: string[]) => options.filter((option) => used.has(option)).length;
  if (
    (id === "grep" && count("-E", "-F") > 1) ||
    ((id === "head" || id === "tail") && count("-n", "-c") > 1) ||
    (id === "hostname" && count("-s", "-f", "-I") > 1) ||
    (id === "df" && used.has("--output") && count("-i", "-T") > 0) ||
    ((id === "df" || id === "du") && count("-h", "-B") > 1) ||
    (id === "du" && count("-s", "-d") > 1) ||
    (id === "sort" && count("-n", "-h") > 1)
  )
    return refuse("incompatible options");

  const streams = id === "grep" || id === "head" || id === "tail" || id === "sort";
  if ((stdin && !streams) || (!stdin && id === "sort")) return refuse("incompatible stdin mode");
  const operandIndex = index;
  if (id === "hostname" || id === "ps") {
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
      positions.push({ index: index++, kind: "pattern" });
    }
    if (stdin && index !== args.length) return refuse("paths are forbidden with stdin");
    if (!stdin && id !== "df" && index === args.length) return refuse("expected an absolute path");
    if (id === "du" && (!used.has("-x") || count("-s", "-d") !== 1))
      return refuse("requires -x and either -s or -d");
    for (; index < args.length; index++) {
      const path = args[index];
      if (path === undefined || !validWord("path", path))
        return refuse("expected an absolute path");
      positions.push({ index, kind: "path" });
    }
  }
  return { ok: true, id, executable, args, key, operandIndex, separator, positions } as const;
}
