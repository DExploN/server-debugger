import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { open, opendir, stat } from "node:fs/promises";
import { basename, isAbsolute, join, matchesGlob } from "node:path";
import { importedTargets, type TargetImport } from "../../application/targets";

const maxBytes = 128 * 1024;
const maxFiles = 64;
const empty = Object.freeze([]);
type Condition = (alias: string) => boolean;

class InvalidConfig extends Error {}

async function inspect(path: string) {
  return stat(path, { bigint: true }).catch((error: unknown) => {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return error.code;
    }
    throw error;
  });
}

function identity(info: BigIntStats): string {
  return [info.dev, info.ino].join(":");
}

function stamp(info: Awaited<ReturnType<typeof inspect>>): string {
  return typeof info === "string"
    ? info
    : [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(":");
}

function words(line: string): string[] {
  const result: string[] = [];
  for (let index = 0; index < line.length; index++) {
    if (line[index] === " " || line[index] === "\t") continue;
    if (line[index] === "#") break;
    let quote: string | undefined;
    let word = "";
    for (; index < line.length; index++) {
      const character = line[index]!;
      const next = line[index + 1];
      if (!quote && (character === " " || character === "\t")) break;
      if (
        character === "\\" &&
        (next === "\\" || next === '"' || next === "'" || (!quote && next === " "))
      ) {
        word += line[++index];
      } else if (character === quote) {
        quote = undefined;
      } else if (!quote && (character === '"' || character === "'")) {
        quote = character;
      } else {
        word += character;
      }
    }
    if (quote) throw new InvalidConfig();
    result.push(word);
  }
  return result;
}

function matchesHost(pattern: string, host: string): boolean {
  let patternIndex = 0;
  let hostIndex = 0;
  let star = -1;
  let starEnd = 0;
  while (hostIndex < host.length) {
    const next = pattern[patternIndex];
    if (next === "*") {
      star = patternIndex++;
      starEnd = hostIndex;
    } else if (next === "?" || next === host[hostIndex]) {
      patternIndex++;
      hostIndex++;
    } else if (star >= 0) {
      patternIndex = star + 1;
      hostIndex = ++starEnd;
    } else {
      return false;
    }
  }
  return /^\**$/.test(pattern.slice(patternIndex));
}

function hostCondition(patterns: readonly string[]): Condition {
  const positives = patterns.filter((pattern) => !pattern.startsWith("!"));
  const negatives = patterns
    .filter((pattern) => pattern.startsWith("!"))
    .map((pattern) => pattern.slice(1));
  return (alias) =>
    positives.some((pattern) => matchesHost(pattern, alias)) &&
    !negatives.some((pattern) => matchesHost(pattern, alias));
}

function matchCondition(args: readonly string[]): Condition {
  if (args.length === 1 && args[0]?.toLowerCase() === "all") return () => true;
  if (args.length === 2 && /^!?(final|canonical) !?all$/i.test(args.join(" "))) return () => false;
  const conditions: Condition[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const equals = arg.indexOf("=");
    const key = (equals < 0 ? arg : arg.slice(0, equals)).toLowerCase();
    const negated = key.startsWith("!");
    const criterion = negated ? key.slice(1) : key;
    if (
      equals < 0 &&
      (criterion === "final" ||
        criterion === "canonical" ||
        (criterion === "all" && args.length === 1))
    ) {
      conditions.push(() => false);
      continue;
    }
    if (
      !/^(originalhost|host|user|localuser|localnetwork|tagged|command|version|sessiontype|exec)$/.test(
        criterion,
      )
    ) {
      throw new InvalidConfig();
    }
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (value === undefined) throw new InvalidConfig();
    const matches = hostCondition(value.toLowerCase().split(","));
    conditions.push(
      (alias) => criterion === "originalhost" && matches(alias.toLowerCase()) !== negated,
    );
  }
  return (alias) => conditions.every((condition) => condition(alias));
}

async function readInput(path: string, before: BigIntStats) {
  if (!before.isFile() || before.size > maxBytes) throw new InvalidConfig();
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (stamp(await file.stat({ bigint: true })) !== stamp(before))
      throw new Error("SSH configuration changed during import");
    const buffer = Buffer.alloc(Number(before.size) + 1);
    const { bytesRead } = await file.read({ buffer });
    if (BigInt(bytesRead) !== before.size) {
      throw new Error("SSH configuration changed during import");
    }
    const bytes = buffer.subarray(0, bytesRead);
    try {
      if (bytes.includes(0)) throw new InvalidConfig();
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new InvalidConfig();
    }
  } finally {
    await file.close();
  }
}

function declarations(text: string) {
  return text.split(/\r?\n/).flatMap((raw) => {
    const line = raw.replace(/^[ \t]+/, "");
    if (!line || line.startsWith("#")) return [];
    const entry = /^([a-z][a-z0-9]*)(?=[ \t=]|$)[ \t]*=?[ \t]*(.*)$/i.exec(line);
    if (!entry) throw new InvalidConfig();
    const key = entry[1]!.toLowerCase();
    const args = words(entry[2]!);
    if (!args.length) throw new InvalidConfig();
    return [{ key, args, raw }];
  });
}

async function readAliases(home: string, pin?: (bytes: Buffer) => string) {
  const directory = join(home, ".ssh");
  const fingerprint = createHash("sha256");
  const aliases = new Set<string>();
  const inputs = new Map<string, string>();
  const keys = new Set<string>();
  const keyPaths = new Set<string>();
  let visits = 0;
  let scanned = 0;

  async function observe(path: string) {
    const info = await inspect(path);
    const observed = stamp(info);
    const previous = inputs.get(path);
    if (previous !== undefined && previous !== observed)
      throw new Error("SSH configuration changed during import");
    inputs.set(path, observed);
    return info;
  }

  async function include(
    base: string,
    parts: readonly string[],
    visitFile: (path: string, optional: boolean) => Promise<string[]>,
  ): Promise<string[]> {
    const [part, ...rest] = parts;
    if (part === undefined) return visitFile(base, true);
    const prefix = base.endsWith("/") ? base : base + "/";
    if (!/[*?[]/.test(part)) return include(prefix + part, rest, visitFile);
    // shortcut: component globs only, extend if OpenSSH needs additional glob syntax.
    if (/[{}()\\]/.test(part)) throw new InvalidConfig();
    const info = await observe(base);
    if (typeof info === "string" || !info.isDirectory()) return [];
    const dir = await opendir(base);
    const names: string[] = [];
    for await (const entry of dir) {
      if (++scanned > 4096) throw new InvalidConfig();
      if (matchesGlob(entry.name, part.replace(/\*+/g, "*"))) names.push(entry.name);
    }
    const files: string[] = [];
    for (const name of names.sort()) {
      const path = prefix + name;
      files.push(
        ...(rest.length ? await include(path, rest, visitFile) : await visitFile(path, false)),
      );
    }
    return files;
  }

  async function visit(
    path: string,
    optional: boolean,
    inherited: Condition,
    chain: readonly string[],
    system = false,
  ): Promise<string[]> {
    if (++visits > maxFiles || chain.length >= 16) throw new InvalidConfig();
    const before = await observe(path);
    if (typeof before === "string") {
      if (optional && (before === "ENOENT" || chain.length > 0)) return [];
      throw new Error("SSH configuration file is unavailable");
    }
    const fileId = identity(before);
    if (
      chain.includes(fileId) ||
      keys.has(fileId) ||
      /^id_(rsa|dsa|ecdsa|ed25519|ecdsa_sk|ed25519_sk|xmss)$/.test(basename(path))
    ) {
      throw new InvalidConfig();
    }
    if (pin) {
      const uid = BigInt(process.getuid!());
      if ((before.uid !== 0n && (system || before.uid !== uid)) || (before.mode & 0o022n) !== 0n)
        throw new Error("Unsafe SSH configuration ownership or permissions");
    }
    const input = await readInput(path, before);
    fingerprint.update(JSON.stringify([path, input]));
    const entries = declarations(input);
    for (const { key, args } of entries) {
      const value = args[0]!;
      if (key !== "identityfile" || value.toLowerCase() === "none" || /%|\$\{|^~(?!\/)/.test(value))
        continue;
      const paths = value.startsWith("~/")
        ? [home + "/" + value.slice(2)]
        : isAbsolute(value)
          ? [value]
          : [directory + "/" + value, home + "/" + value];
      for (const keyPath of paths) {
        if (keyPaths.has(keyPath)) continue;
        keyPaths.add(keyPath);
        if (keyPaths.size > 128) throw new InvalidConfig();
        const keyInfo = await observe(keyPath);
        if (typeof keyInfo !== "string") keys.add(identity(keyInfo));
      }
    }
    let active = inherited;
    const output: string[] = [];
    for (const { key, args, raw } of entries) {
      if (
        pin &&
        key === "match" &&
        (raw.includes("\\") || args.some((arg) => /^!?exec(?:=|$)/i.test(arg)))
      )
        throw new Error("Executable SSH configuration cannot be pinned");
      if (pin && key !== "include") output.push(raw);
      if (key !== "host" && key !== "match" && key !== "include") continue;
      if (args.length > 512) throw new InvalidConfig();
      if (key !== "match" && args.some((arg) => arg === "" || arg === "!"))
        throw new InvalidConfig();
      if (key === "include") {
        for (const arg of args) {
          // shortcut: no token, environment or other-user expansion, add a trusted expansion context if required.
          if (/%|\$\{|^~(?!\/)/.test(arg)) throw new InvalidConfig();
          const base = arg.startsWith("~/")
            ? home
            : isAbsolute(arg)
              ? "/"
              : system
                ? "/etc/ssh"
                : directory;
          const parts = (arg.startsWith("~/") ? arg.slice(2) : arg).split("/").filter(Boolean);
          if (!parts.length || parts.length > 64 || arg.endsWith("/")) throw new InvalidConfig();
          const files = await include(base, parts, (child, optional) =>
            visit(child, optional, active, [...chain, fileId], system),
          );
          for (const file of files) output.push(`Include ${file}`);
        }
      } else {
        const matches = key === "host" ? hostCondition(args) : matchCondition(args);
        active = (alias) => inherited(alias) && matches(alias);
        if (key === "host" && !system) {
          for (const alias of args) {
            if (!/[!*?]/.test(alias) && active(alias)) aliases.add(alias);
          }
        }
      }
    }
    return pin ? [pin(Buffer.from(output.join("\n") + "\n"))] : [];
  }

  const files = await visit(join(directory, "config"), true, () => true, []);
  files.push(...(await visit("/etc/ssh/ssh_config", true, () => true, [], true)));
  for (const [path, previous] of inputs) {
    if (stamp(await inspect(path)) !== previous)
      throw new Error("SSH configuration changed during import");
  }
  try {
    return {
      targets: importedTargets(aliases),
      key: fingerprint.digest("hex"),
      configuration: pin?.(Buffer.from(files.map((file) => `Include ${file}\n`).join(""))),
    };
  } catch {
    throw new InvalidConfig();
  }
}

export function observeSshAliases(home: string, changed: (snapshot: TargetImport) => void) {
  if (!isAbsolute(home)) throw new Error("Expected an absolute SSH home directory");
  let snapshot: TargetImport = Object.freeze({ status: "loading", targets: empty, revision: 0 });
  let key: string | undefined;
  let stopped = false;
  let requested = false;
  let pending: Promise<TargetImport> | undefined;

  async function load(): Promise<TargetImport> {
    try {
      do {
        requested = false;
        const result = await readAliases(home).catch((error: unknown) => ({
          reason:
            error instanceof InvalidConfig ? ("invalid-config" as const) : ("unreadable" as const),
        }));
        if (stopped || requested) continue;
        const nextKey = "key" in result ? result.key : result.reason;
        if (nextKey === key) continue;
        key = nextKey;
        const revision = snapshot.revision + 1;
        snapshot = Object.freeze(
          "targets" in result
            ? { status: "ready", targets: result.targets, revision }
            : { status: "unavailable", targets: snapshot.targets, reason: result.reason, revision },
        );
        changed(snapshot);
      } while (requested && !stopped);
      return snapshot;
    } finally {
      pending = undefined;
    }
  }

  function refresh(): Promise<TargetImport> {
    if (stopped) return Promise.resolve(snapshot);
    requested = true;
    return (pending ??= load());
  }

  // shortcut: poll the bounded input set, switch to filesystem notifications if background I/O becomes material.
  const poll = () => {
    if (!pending) void refresh().catch(() => {});
  };
  const timer = setInterval(poll, 1000).unref();
  poll();
  return {
    snapshot: () => snapshot,
    refresh,
    async configuration(pin: (bytes: Buffer) => string, expected: TargetImport) {
      const input = await readAliases(home, pin);
      if (!input.configuration || expected !== snapshot || input.key !== key)
        throw new Error("SSH configuration changed during preparation");
      return input.configuration;
    },
    close() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      snapshot = Object.freeze({
        status: "unavailable",
        targets: snapshot.targets,
        reason: "closed",
        revision: snapshot.revision + 1,
      });
    },
  };
}
