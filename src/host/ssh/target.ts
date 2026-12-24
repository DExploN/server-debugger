import { execFile } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { isIP } from "node:net";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { Scope, Session, Target } from "../../application/session";
import { hasSelectedTarget, parseTargets } from "../../application/targets";
import type { DbTarget } from "../../application/db/connections";
import { isDbDestination, isDbService } from "../../contracts/database";
import { hasFields } from "../../contracts/shape";

export interface SshProfile {
  readonly directory: string;
  readonly configFile: string;
  readonly targets: readonly Target[];
}

export interface PinnedTarget extends Target {
  readonly hostname: string;
  readonly user: string;
  readonly port: number;
  readonly hostKeyAlias: string;
  readonly identityFiles: readonly string[];
  readonly knownHostsFile: string;
  readonly sshPath: string;
  readonly args: readonly string[];
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly fingerprint: string;
  readonly nodeFingerprint?: string;
  release(): Promise<void>;
}

type ReadConfig = (
  file: string,
  args: readonly string[],
  env: Readonly<NodeJS.ProcessEnv>,
) => Promise<string>;

const maxFile = 128 * 1024;
const maxResources = 64;
const name = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,253}$/;
const pathToken = /^[A-Za-z0-9_./-]+$/;
const openDirectory = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const openInput = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const env = Object.freeze({ PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" });
const exec = promisify(execFile);

function fdPath(fd: FileHandle): string {
  return `/proc/${process.pid}/fd/${fd.fd}`;
}

function profilePath(directory: string, path: string): string {
  if (typeof path !== "string" || !pathToken.test(path) || path.split("/").includes("..")) {
    throw new Error("Invalid SSH profile path");
  }
  const local = isAbsolute(path) ? relative(directory, path) : normalize(path);
  if (local === "." || local === "" || local === ".." || local.startsWith(`..${sep}`)) {
    throw new Error("SSH path is outside the profile");
  }
  return local;
}

async function directoryHandle(path: string, privateProfile: boolean): Promise<FileHandle> {
  const uid = process.getuid?.();
  if (
    uid === undefined ||
    process.platform !== "linux" ||
    !isAbsolute(path) ||
    path !== normalize(path)
  ) {
    throw new Error("Expected a canonical Linux SSH path");
  }
  let directory = await open("/", openDirectory);
  try {
    for (const part of path.split("/").filter(Boolean)) {
      const next = await open(join(fdPath(directory), part), openDirectory);
      await directory.close();
      directory = next;
      const { uid: owner, mode } = await directory.stat();
      const stickyRoot = privateProfile && owner === 0 && (mode & 0o1000) !== 0;
      if (
        (owner !== 0 && (!privateProfile || owner !== uid)) ||
        ((mode & 0o022) !== 0 && !stickyRoot)
      ) {
        throw new Error("Unsafe SSH directory ownership or permissions");
      }
    }
    const stat = await directory.stat();
    if (privateProfile && (path === "/" || stat.uid !== uid || (stat.mode & 0o777) !== 0o700)) {
      throw new Error("Expected a private SSH profile directory");
    }
    return directory;
  } catch (error) {
    await directory.close();
    throw error;
  }
}

async function readProfileFile(root: FileHandle, path: string): Promise<Buffer> {
  const directories: FileHandle[] = [];
  const parts = path.split(sep);
  const file = parts.pop()!;
  try {
    let parent = root;
    for (const part of parts) {
      parent = await open(join(fdPath(parent), part), openDirectory);
      directories.push(parent);
      const { uid, mode } = await parent.stat();
      if (uid !== process.getuid?.() || (mode & 0o077) !== 0) {
        throw new Error("Unsafe SSH profile subdirectory");
      }
    }
    const handle = await open(join(fdPath(parent), file), openInput);
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        stat.nlink !== 1 ||
        (stat.mode & 0o077) !== 0 ||
        stat.size > maxFile
      ) {
        throw new Error("Unsafe SSH profile file");
      }
      const bytes = Buffer.alloc(maxFile + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      const after = await handle.stat();
      if (
        length !== stat.size ||
        after.ctimeMs !== stat.ctimeMs ||
        after.mtimeMs !== stat.mtimeMs
      ) {
        throw new Error("SSH profile file changed during snapshot");
      }
      return bytes.subarray(0, length);
    } finally {
      await handle.close();
    }
  } finally {
    await Promise.all(directories.map((directory) => directory.close()));
  }
}

export async function loadSshProfile(directory: string): Promise<SshProfile> {
  const root = await directoryHandle(directory, true);
  try {
    const bytes = await readProfileFile(root, "targets.json");
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const targets = parseTargets(raw);
    if (targets.length) await readProfileFile(root, "config");
    return Object.freeze({ directory, configFile: "config", targets });
  } finally {
    await root.close();
  }
}

export async function loadDbTargets(profile: SshProfile): Promise<readonly DbTarget[]> {
  const root = await directoryHandle(profile.directory, true);
  try {
    const bytes = await readProfileFile(root, "databases.json");
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!Array.isArray(raw) || raw.length > 256) throw new Error("Invalid database target list");
    const matches = new Set<string>();
    return (raw as unknown[]).map((entry) => {
      const fields = ["serverId", "engine", "database", "service", "port"] as const;
      if (!hasFields(entry, ...fields) && !hasFields(entry, ...fields, "mysqlServerPublicKey"))
        throw new Error("Invalid database target");
      const { serverId, engine, database, service, port } = entry;
      const destination = { engine, database, service, port };
      const publicKey = "mysqlServerPublicKey" in entry ? entry.mysqlServerPublicKey : undefined;
      if (
        publicKey !== undefined &&
        (engine !== "mysql" ||
          typeof publicKey !== "string" ||
          publicKey.length > 8192 ||
          !publicKey.startsWith("-----BEGIN PUBLIC KEY-----") ||
          createPublicKey(publicKey).asymmetricKeyType !== "rsa")
      )
        throw new Error("Invalid MySQL public key");
      const target = profile.targets.find(({ id }) => id === serverId);
      if (!target || !isDbDestination(destination) || !isDbService(destination.service))
        throw new Error("Invalid database target");
      const key = JSON.stringify([target.id, destination.engine, destination.database]);
      if (matches.has(key)) throw new Error("Duplicate database target");
      matches.add(key);
      return {
        ...destination,
        serverId: target.id,
        ...(typeof publicKey === "string" && { mysqlServerPublicKey: publicKey }),
      };
    });
  } finally {
    await root.close();
  }
}

const requiredOptions: Readonly<Record<string, string>> = Object.freeze({
  BatchMode: "yes",
  StrictHostKeyChecking: "yes",
  IdentitiesOnly: "yes",
  IdentityAgent: "none",
  GlobalKnownHostsFile: "/dev/null",
  UpdateHostKeys: "no",
  ForwardAgent: "no",
  ForwardX11: "no",
  PermitLocalCommand: "no",
  NoHostAuthenticationForLocalhost: "no",
  ForkAfterAuthentication: "no",
  CanonicalizeHostname: "no",
  ControlMaster: "no",
  VerifyHostKeyDNS: "no",
  PreferredAuthentications: "publickey",
});

const fixedDirectives = new Map(
  Object.entries(requiredOptions).map(([key, value]) => [key.toLowerCase(), value]),
);

function validNumber(value: string, max: number): boolean {
  return /^[1-9][0-9]{0,4}$/.test(value) && Number(value) <= max;
}

function hostMatches(pattern: string, alias: string): boolean {
  const expression = pattern.replaceAll(".", "\\.").replaceAll("*", ".*").replaceAll("?", ".");
  return new RegExp(`^${expression}$`).test(alias);
}

async function snapshotConfig(
  profile: SshProfile,
  alias: string,
  read: (path: string) => Promise<Buffer>,
  pin: (bytes: Buffer) => Promise<string>,
) {
  const inputs = new Map<string, string>();
  let enrolled = false;
  let explicitUser = false;
  let visits = 0;

  async function visit(path: string, enabled: boolean, chain: readonly string[]): Promise<string> {
    if (chain.includes(path) || chain.length >= 16 || ++visits > maxResources) {
      throw new Error("SSH Include depth or count exceeds its limit");
    }
    const bytes = await read(path);
    // shortcut: literal Include paths only, add trusted glob snapshots when needed.
    const config = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const output: string[] = [];
    let active = enabled;
    for (const raw of config.split("\n")) {
      const line = raw.replace(/(?:^|[ \t])#.*$/, "").trim();
      if (!line) continue;
      const directive =
        /^([A-Za-z][A-Za-z0-9]*)(?:[ \t]*=[ \t]*|[ \t]+)([\x21-\x7e]+(?:[ \t]+[\x21-\x7e]+)*)$/.exec(
          line,
        );
      if (!directive || /[^\t\x20-\x7e]/.test(raw.replace(/\r$/, ""))) {
        throw new Error("Invalid SSH directive syntax");
      }
      const key = directive[1]!.toLowerCase();
      const values = directive[2]!.split(/[ \t]+/);
      const value = values[0]!;
      if (
        key === "host" &&
        values.every((pattern) =>
          /^!?[A-Za-z0-9_.?-]{0,127}\*?[A-Za-z0-9_.?-]{0,127}$/.test(pattern),
        )
      ) {
        const included = values.some(
          (pattern) => !pattern.startsWith("!") && hostMatches(pattern, alias),
        );
        const excluded = values.some(
          (pattern) => pattern.startsWith("!") && hostMatches(pattern.slice(1), alias),
        );
        active = enabled && included && !excluded;
        enrolled ||= active && values.includes(alias);
        output.push(`Host ${values.join(" ")}`);
        continue;
      }
      if (key === "include") {
        for (const child of values) {
          output.push(
            `Include ${await visit(profilePath(profile.directory, child), active, [...chain, path])}`,
          );
        }
        continue;
      }
      if (values.length !== 1) throw new Error("Unexpected SSH directive arguments");
      if (key === "identityfile" || key === "userknownhostsfile") {
        const local = profilePath(profile.directory, value);
        let pinned = inputs.get(local);
        if (pinned === undefined) {
          pinned = await pin(await read(local));
          inputs.set(local, pinned);
        }
        output.push(`${key} ${pinned}`);
      } else if (
        ((key === "hostname" || key === "user" || key === "hostkeyalias") &&
          (name.test(value) || (key === "hostname" && isIP(value) !== 0))) ||
        (key === "port" && validNumber(value, 65535)) ||
        (key === "connecttimeout" && validNumber(value, 60)) ||
        fixedDirectives.get(key) === value.toLowerCase()
      ) {
        if (active && key === "user") explicitUser = true;
        output.push(`${key} ${value}`);
      } else {
        throw new Error("Unsupported SSH profile directive");
      }
    }
    return pin(Buffer.from(`${output.join("\n")}\n`));
  }

  const config = await visit(profilePath(profile.directory, profile.configFile), true, []);
  if (!enrolled) throw new Error("SSH alias has no explicit Host entry");
  if (!explicitUser) throw new Error("SSH profile must name the login user");
  return { config, inputs };
}

async function readWithSsh(
  file: string,
  args: readonly string[],
  environment: Readonly<NodeJS.ProcessEnv>,
) {
  try {
    const { stdout } = await exec(file, args, {
      env: environment,
      timeout: 5_000,
      killSignal: "SIGKILL",
      maxBuffer: maxFile,
    });
    return stdout;
  } catch {
    throw new Error("SSH could not resolve the pinned profile");
  }
}

function effectiveConfig(
  output: string,
  alias: string,
  directory: string,
  inputs: ReadonlyMap<string, string>,
) {
  if (Buffer.byteLength(output) > maxFile) throw new Error("SSH config output exceeds its limit");
  const fields = new Map<string, string[]>();
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const field = /^([a-z0-9]+) (.+)$/i.exec(line);
    if (!field) throw new Error("Invalid effective SSH config");
    const key = field[1]!.toLowerCase();
    const values = fields.get(key) ?? [];
    values.push(field[2]!);
    fields.set(key, values);
  }
  function single(key: string): string | undefined {
    const values = fields.get(key);
    if (values && values.length !== 1) throw new Error("Ambiguous SSH config field");
    return values?.[0];
  }
  function pinned(path: string): string {
    for (const [local, snapshot] of inputs) {
      if (path === snapshot || path === join(directory, local)) return snapshot;
    }
    throw new Error("SSH resource was not pinned");
  }
  const host = single("host");
  const hostname = single("hostname");
  const user = single("user");
  const port = single("port");
  const hostKeyAlias = single("hostkeyalias") ?? hostname;
  const identityFiles = Object.freeze((fields.get("identityfile") ?? []).map(pinned));
  const knownHosts = single("userknownhostsfile");
  if (
    host !== alias ||
    !hostname ||
    !(name.test(hostname) || isIP(hostname)) ||
    !user ||
    !name.test(user) ||
    !port ||
    !validNumber(port, 65535) ||
    !hostKeyAlias ||
    !(name.test(hostKeyAlias) || isIP(hostKeyAlias)) ||
    !identityFiles.length ||
    !knownHosts
  ) {
    throw new Error("Incomplete effective SSH route");
  }
  return {
    hostname,
    user,
    port: Number(port),
    hostKeyAlias,
    identityFiles,
    knownHostsFile: pinned(knownHosts),
  };
}

export function createTargetResolver({
  profile,
  sshPath,
  session,
  readConfig = readWithSsh,
}: {
  profile: SshProfile;
  sshPath: string;
  session: Pick<Session, "current" | "snapshot">;
  readConfig?: ReadConfig;
}): (scope: Scope, id: string) => Promise<PinnedTarget> {
  const settings = Object.freeze({ ...profile, targets: parseTargets(profile.targets) });

  return async (scope, id) => {
    const target = settings.targets.find((entry) => entry.id === id);
    const current = () => hasSelectedTarget(session, scope, id);
    if (!target || !current()) throw new Error("SSH target is not granted");
    const root = await directoryHandle(settings.directory, true);
    const handles: FileHandle[] = [];
    let released: Promise<void> | undefined;
    const release = () =>
      (released ??= Promise.all(handles.map((handle) => handle.close())).then(() => {}));
    try {
      const temporary = await mkdtemp("/tmp/server-debugger-ssh-");
      // OpenSSH reopens these paths, so keep read-only descriptors without directory entries.
      async function pin(bytes: Buffer): Promise<string> {
        const path = join(temporary, "input");
        const writer = await open(path, "wx", 0o600);
        try {
          await writer.writeFile(bytes);
          await writer.chmod(0o400);
          handles.push(await open(path, openInput));
        } finally {
          try {
            await writer.close();
          } finally {
            await unlink(path);
          }
        }
        return fdPath(handles.at(-1)!);
      }

      const sources = new Map<string, Buffer>();
      const snapshot = await (async () => {
        try {
          return await snapshotConfig(
            settings,
            target.alias,
            async (path) => {
              let bytes = sources.get(path);
              if (!bytes) {
                if (sources.size === maxResources)
                  throw new Error("SSH profile has too many resources");
                bytes = await readProfileFile(root, path);
                sources.set(path, bytes);
              }
              return bytes;
            },
            pin,
          );
        } finally {
          await rmdir(temporary);
        }
      })();

      const binaryDir = await directoryHandle(join(sshPath, ".."), false);
      try {
        const binary = await lstat(join(fdPath(binaryDir), sshPath.split("/").at(-1)!));
        if (
          !isAbsolute(sshPath) ||
          normalize(sshPath) !== sshPath ||
          !binary.isFile() ||
          binary.uid !== 0 ||
          (binary.mode & 0o022) !== 0 ||
          (binary.mode & 0o111) === 0
        ) {
          throw new Error("Untrusted SSH binary");
        }
      } finally {
        await binaryDir.close();
      }

      const args = Object.freeze([
        "-F",
        snapshot.config,
        "-T",
        "-a",
        "-x",
        "-S",
        "none",
        ...Object.entries(requiredOptions).flatMap(([key, value]) => ["-o", `${key}=${value}`]),
      ]);
      if (!current()) throw new Error("SSH target grant was revoked");
      const output = await readConfig(sshPath, ["-G", ...args, "--", target.alias], env);
      const route = effectiveConfig(output, target.alias, settings.directory, snapshot.inputs);
      if (!current()) throw new Error("SSH target grant was revoked");
      const node = createHash("sha256");
      node.update(
        JSON.stringify([
          target,
          sshPath,
          route.hostname,
          route.user,
          route.port,
          route.hostKeyAlias,
        ]),
      );
      const sourcePaths = new Map([...snapshot.inputs].map(([path, pinned]) => [pinned, path]));
      for (const pinned of [...route.identityFiles, route.knownHostsFile]) {
        const relative = sourcePaths.get(pinned);
        const bytes = relative === undefined ? undefined : sources.get(relative);
        if (!bytes) throw new Error("SSH route source was not pinned");
        node.update(JSON.stringify([relative, bytes.length])).update(bytes);
      }
      const fingerprint = createHash("sha256");
      fingerprint.update(
        JSON.stringify([
          scope.sessionId,
          scope.chatId,
          scope.generation,
          target,
          sshPath,
          route.hostname,
          route.user,
          route.port,
          route.hostKeyAlias,
        ]),
      );
      for (const [path, bytes] of sources) {
        fingerprint.update(JSON.stringify([path, bytes.length]));
        fingerprint.update(bytes);
      }
      return Object.freeze({
        ...target,
        ...route,
        sshPath,
        env,
        fingerprint: fingerprint.digest("hex"),
        nodeFingerprint: node.digest("hex"),
        release,
        get args() {
          if (released) throw new Error("SSH route was released");
          if (!current()) throw new Error("SSH target grant was revoked");
          return args;
        },
      });
    } catch (error) {
      await release();
      throw error;
    } finally {
      await root.close();
    }
  };
}
