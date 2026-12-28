import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isIP } from "node:net";
import type { Scope, Session, SudoEndpoint, Target, TargetImport } from "../../application/session";
import type { BeginTerminal } from "../../application/terminal";
import { hasSelectedTarget } from "../../application/targets";
import { closeSshInputs, pinSshInput } from "./anonymous";
import type { observeSshAliases } from "./import";

export interface SshEndpoint {
  readonly hostname: string;
  readonly user: string;
  readonly hostKeyAlias: string;
  readonly knownHostsFile: string;
}

export interface PinnedTarget extends Target, SshEndpoint {
  readonly scope?: Scope;
  readonly terminal?: BeginTerminal;
  readonly proxyCommand?: string;
  readonly proxyHops?: readonly SshEndpoint[];
  readonly identityFiles?: readonly string[];
  readonly port: number;
  readonly sshPath: string;
  readonly args: readonly string[];
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly fingerprint: string;
  readonly nodeFingerprint?: string;
  current?(): boolean;
  refresh?(): Promise<boolean>;
  release(): Promise<void>;
}

export type ReadConfig = (
  file: string,
  args: readonly string[],
  env: Readonly<NodeJS.ProcessEnv>,
) => Promise<string>;

export interface SystemSsh {
  readonly aliases: Pick<
    ReturnType<typeof observeSshAliases>,
    "snapshot" | "refresh" | "configuration"
  >;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  verifySudoRoute?(id: string, endpoint: SudoEndpoint): boolean;
}

const safeHost = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,253}$/;
const safeUser = /^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,127}$/;
const fixed = [
  "-T",
  "-a",
  "-x",
  "-S",
  "none",
  "-o",
  "BatchMode=yes",
  "-o",
  "PreferredAuthentications=publickey",
  "-o",
  "ClearAllForwardings=yes",
  "-o",
  "ControlMaster=no",
  "-o",
  "PermitLocalCommand=no",
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  "NoHostAuthenticationForLocalhost=no",
  "-o",
  "ForkAfterAuthentication=no",
  "-o",
  "UpdateHostKeys=no",
  "-o",
  "CanonicalizeHostname=no",
  "-o",
  "VerifyHostKeyDNS=no",
  "-o",
  "LogVerbose=none",
  "-o",
  "LogLevel=ERROR",
];
const copiedOptions = new Set(
  `
  addressfamily bindaddress bindinterface checkhostip compression connecttimeout connectionattempts
  fingerprinthash hashknownhosts hostbasedacceptedalgorithms
  gssapiauthentication gssapikexalgorithms gssapidelegatecredentials gssapitrustdns
  gssapirenewalforcesrekey gssapiserveridentity gssapiclientidentity
  identitiesonly kbdinteractiveauthentication kbdinteractivedevices passwordauthentication
  preferredauthentications pubkeyauthentication tcpkeepalive serveralivecountmax serveraliveinterval
  requiredrsasize ciphers hostkeyalgorithms kexalgorithms casignaturealgorithms macs
  pubkeyacceptedalgorithms sendenv setenv ipqos rekeylimit
`
    .trim()
    .split(/\s+/),
);
const agentOption = "identityagent";
const inputOptions = [
  "identityfile",
  "certificatefile",
  "userknownhostsfile",
  "globalknownhostsfile",
  "revokedhostkeys",
];
const routeOptions = new Set([
  "host",
  "hostname",
  "port",
  "user",
  "hostkeyalias",
  "proxyjump",
  "proxycommand",
  agentOption,
  ...inputOptions,
]);

function effective(output: string) {
  const fields = new Map<string, string[]>();
  for (const line of output.trimEnd().split("\n")) {
    const item = /^([a-z][a-z0-9]*) ([^\r\n]+)$/i.exec(line);
    if (!item) throw new Error("Invalid effective SSH configuration");
    const key = item[1]!.toLowerCase();
    const values = fields.get(key) ?? [];
    values.push(item[2]!);
    fields.set(key, values);
  }
  return fields;
}

function optionPath(value: string): string {
  const path = value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
  if (!isAbsolute(path) || !/^\/[a-z0-9_./+-]+$/i.test(path))
    throw new Error("Unsupported SSH input path");
  return path;
}

async function readInput(path: string, privateKey: boolean): Promise<Buffer | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
  if (!file) return;
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > 128n * 1024n || (before.mode & 0o022n) !== 0n)
      throw new Error("SSH input cannot be pinned");
    const buffer = Buffer.alloc(Number(before.size) + 1);
    const { bytesRead } = await file.read({ buffer });
    const after = await file.stat({ bigint: true });
    if (
      BigInt(bytesRead) !== before.size ||
      before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs
    )
      throw new Error("SSH input changed during preparation");
    const bytes = buffer.subarray(0, bytesRead);
    if (
      privateKey &&
      before.uid === BigInt(process.getuid!()) &&
      (before.mode & 0o077n) !== 0n &&
      !/^(?:ssh|sk|ecdsa)-[a-z0-9@._-]+ [a-z0-9+/]+=*(?: [^\r\n]*)?\r?\n?$/i.test(
        bytes.toString("utf8"),
      )
    )
      throw new Error("Unsafe SSH identity file permissions");
    return bytes;
  } finally {
    await file.close();
  }
}

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''").replaceAll("%", "%%") + "'";

function endpoint(alias: string, fields: ReadonlyMap<string, string>): SudoEndpoint {
  const hostname = fields.get("hostname") ?? "";
  const user = fields.get("user") ?? "";
  const port = Number(fields.get("port"));
  if (
    fields.get("host") !== alias ||
    !(safeHost.test(hostname) || isIP(hostname)) ||
    !safeUser.test(user) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new Error("Unsupported effective SSH endpoint");
  return { hostname, user, port };
}

export function systemTargetResolver(
  settings: SystemSsh,
  session: Pick<Session, "current" | "snapshot" | "terminal">,
  sshPath: string,
  readConfig: ReadConfig,
  checkBinary: () => Promise<void>,
) {
  const { aliases } = settings;
  const env: Readonly<NodeJS.ProcessEnv> = Object.freeze({
    ...(settings.env ?? process.env),
    LANG: "C",
    LC_ALL: "C",
  });

  async function route(
    alias: string,
    current: () => boolean,
    chain: readonly string[],
    remaining: readonly string[],
    configInput: string,
    snapshots: Map<string, { path: string; bytes: Buffer } | undefined>,
    handles: number[],
    override: readonly string[] = [],
  ): Promise<{
    args: string[];
    hostname: string;
    user: string;
    port: number;
    hostKeyAlias: string;
    knownHostsFile: string;
    proxyCommand?: string;
    proxyHops?: readonly SshEndpoint[];
    key: string;
  }> {
    if (!safeHost.test(alias) || chain.includes(alias) || chain.length >= 8 || !current())
      throw new Error("SSH route is unavailable");
    const args = [...fixed, ...override];
    const output = await readConfig(sshPath, ["-G", "-F", configInput, ...args, "--", alias], env);
    const values = effective(output);
    const baseline = effective(
      await readConfig(sshPath, ["-G", "-F", "/dev/null", ...args, "--", alias], env),
    );
    const fields = new Map([...values].map(([key, entries]) => [key, entries[0]!]));
    for (const [key, entries] of values) {
      if (
        !routeOptions.has(key) &&
        !copiedOptions.has(key) &&
        JSON.stringify(entries) !== JSON.stringify(baseline.get(key))
      )
        throw new Error(`Unsupported SSH setting: ${key}`);
    }
    for (const key of routeOptions) {
      if (key !== "identityfile" && key !== "certificatefile" && (values.get(key)?.length ?? 0) > 1)
        throw new Error(`Ambiguous SSH setting: ${key}`);
    }
    const { hostname, user, port } = endpoint(alias, fields);
    const keyAlias = fields.get("hostkeyalias");
    if (
      (keyAlias !== undefined && !safeHost.test(keyAlias)) ||
      ![undefined, "none"].includes(fields.get("remotecommand")) ||
      ![undefined, "default"].includes(fields.get("sessiontype")) ||
      ![undefined, "no"].includes(fields.get("stdinnull"))
    )
      throw new Error("Unsupported effective SSH route");

    const configuredJumps = fields.get("proxyjump");
    const proxy = fields.get("proxycommand");
    const jumps = remaining.length
      ? remaining
      : configuredJumps && configuredJumps !== "none"
        ? configuredJumps.split(",")
        : [];
    let jumpKey: string | undefined;
    let proxyCommand: string | undefined;
    let proxyHops: readonly SshEndpoint[] | undefined;
    if ((proxy && proxy !== "none") || fields.get("proxyusefdpass") !== "no")
      throw new Error("Cannot pin a custom SSH proxy");
    const configuration: string[] = [
      `Hostname ${hostname}`,
      `User ${user}`,
      `Port ${port}`,
      ...(keyAlias === undefined ? [] : [`HostKeyAlias ${keyAlias}`]),
    ];
    for (const [key, entries] of values) {
      if (!copiedOptions.has(key) || JSON.stringify(entries) === JSON.stringify(baseline.get(key)))
        continue;
      for (const value of entries) {
        if (!/^[a-z0-9_@.,:*/+-]+(?: [a-z0-9_@.,:*/+-]+)*$/i.test(value))
          throw new Error(`Unsupported SSH value: ${key}`);
        if (key === "connecttimeout" && value === "none") continue;
        if (key === "rekeylimit" && value === "0 0") continue;
        configuration.push(`${key} ${value}`);
      }
    }

    const resources = createHash("sha256");
    async function snapshot(value: string, privateKey = false) {
      if (value === "none" || value === "/dev/null") return undefined;
      const path = optionPath(value);
      const id = JSON.stringify([path, privateKey]);
      if (!snapshots.has(id)) {
        if (snapshots.size === 64) throw new Error("Too many SSH inputs");
        const bytes = await readInput(path, privateKey);
        snapshots.set(id, bytes && { bytes, path: pinSshInput(bytes, handles) });
      }
      const pinned = snapshots.get(id);
      resources.update(JSON.stringify([id, pinned?.bytes.length])).update(pinned?.bytes ?? "");
      return pinned?.path;
    }
    const explicitCertificates = values.get("certificatefile");
    const certificates: string[] = [];
    let identityCount = 0;
    for (const value of values.get("identityfile") ?? []) {
      const path = await snapshot(value, true);
      if (path) {
        configuration.push(`IdentityFile ${path}`);
        identityCount++;
      }
      if (value !== "none" && value !== "/dev/null") {
        const publicKey = await snapshot(`${value}.pub`, true);
        if (!path && publicKey) {
          configuration.push(`IdentityFile ${publicKey}`);
          identityCount++;
        }
        if (!explicitCertificates) {
          const certificate = await snapshot(`${value}-cert.pub`);
          if (certificate) certificates.push(certificate);
        }
      }
    }
    if (!identityCount) configuration.push("IdentityFile none");
    for (const value of explicitCertificates ?? []) {
      const certificate = await snapshot(value);
      if (certificate) certificates.push(certificate);
    }
    if (explicitCertificates && !certificates.length) certificates.push("none");
    for (const certificate of certificates) configuration.push(`CertificateFile ${certificate}`);
    let knownHostsFile = "none";
    for (const key of ["userknownhostsfile", "globalknownhostsfile"]) {
      const paths: string[] = [];
      for (const value of fields.get(key)?.split(" ") ?? []) {
        const path = await snapshot(value);
        if (path) paths.push(path);
      }
      configuration.push(`${key} ${paths.length ? paths.join(" ") : "none"}`);
      if (key === "userknownhostsfile" && paths.length) knownHostsFile = paths[0]!;
    }
    const revoked = fields.get("revokedhostkeys");
    if (revoked && revoked !== "none") {
      const path = await snapshot(revoked);
      if (!path) throw new Error("SSH revoked host keys are unavailable");
      configuration.push(`RevokedHostKeys ${path}`);
    }
    const agent = fields.get(agentOption);
    if (agent !== undefined && agent !== "none" && (agent !== "SSH_AUTH_SOCK" || env.SSH_AUTH_SOCK))
      throw new Error("Cannot pin the SSH agent endpoint");
    configuration.push("IdentityAgent none");

    const config = pinSshInput(Buffer.from(configuration.join("\n") + "\n"), handles);
    const pinned = [
      "-F",
      config,
      ...args,
      "-o",
      "RemoteCommand=none",
      "-o",
      "SessionType=default",
      "-o",
      "StdinNull=no",
    ];
    if (jumps.length) {
      // shortcut: named IPv4/DNS jump endpoints, extend parsing for IPv6 jump literals when needed.
      const jump = /^(?:([A-Za-z0-9_.-]+)@)?([A-Za-z0-9][A-Za-z0-9_.-]*)(?::([0-9]{1,5}))?$/.exec(
        jumps.at(-1)!,
      );
      if (!jump || (jump[3] && (Number(jump[3]) < 1 || Number(jump[3]) > 65535)))
        throw new Error("Unsupported SSH jump endpoint");
      const upstream = await route(
        jump[2]!,
        current,
        [...chain, alias],
        jumps.slice(0, -1),
        configInput,
        snapshots,
        handles,
        [...(jump[1] ? ["-l", jump[1]] : []), ...(jump[3] ? ["-p", jump[3]] : [])],
      );
      const endpoint = isIP(hostname) === 6 ? `[${hostname}]` : hostname;
      const forward = [sshPath, ...upstream.args, "-W", `${endpoint}:${port}`, "--", jump[2]!];
      proxyCommand = forward.map(quote).join(" ");
      pinned.push("-o", `ProxyCommand=${proxyCommand}`, "-o", "ProxyUseFdpass=no");
      proxyHops = Object.freeze([
        Object.freeze({
          hostname: upstream.hostname,
          user: upstream.user,
          hostKeyAlias: upstream.hostKeyAlias,
          knownHostsFile: upstream.knownHostsFile,
        }),
        ...(upstream.proxyHops ?? []),
      ]);
      jumpKey = upstream.key;
    } else {
      pinned.push("-o", "ProxyCommand=none");
    }
    const key = createHash("sha256")
      .update(JSON.stringify([output, override, jumpKey, resources.digest("hex")]))
      .digest("hex");
    return {
      args: pinned,
      hostname,
      user,
      port,
      hostKeyAlias: keyAlias ?? hostname,
      knownHostsFile,
      ...(proxyCommand && proxyHops && { proxyCommand, proxyHops }),
      key,
    };
  }

  async function resolveEndpoint(target: Target, snapshot: TargetImport) {
    if (snapshot.status !== "ready" || !snapshot.targets.includes(target))
      throw new Error("SSH target is unavailable");
    await checkBinary();
    const handles: number[] = [];
    try {
      const input = await aliases.configuration((bytes) => pinSshInput(bytes, handles), snapshot);
      const values = effective(
        await readConfig(sshPath, ["-G", "-F", input, ...fixed, "--", target.alias], env),
      );
      await aliases.refresh();
      if (aliases.snapshot() !== snapshot) throw new Error("SSH configuration changed");
      return endpoint(
        target.alias,
        new Map([...values].map(([key, entries]) => [key, entries[0]!])),
      );
    } finally {
      closeSshInputs(handles);
    }
  }

  async function resolve(scope: Scope, id: string): Promise<PinnedTarget> {
    const selected = () => hasSelectedTarget(session, scope, id);
    if (!selected()) throw new Error("SSH target is not granted");
    const snapshot = await aliases.refresh();
    const target: Target | undefined =
      snapshot.status === "ready" ? snapshot.targets.find((entry) => entry.id === id) : undefined;
    const current = () => selected() && aliases.snapshot() === snapshot;
    if (!target || !current()) throw new Error("SSH target is not available");

    await checkBinary();
    const handles: number[] = [];
    try {
      const input = await aliases.configuration((bytes) => pinSshInput(bytes, handles), snapshot);
      const { args, key, ...resolved } = await route(
        target.alias,
        current,
        [],
        [],
        input,
        new Map(),
        handles,
      );
      await aliases.refresh();
      if (!current()) throw new Error("SSH configuration changed during preparation");
      if (settings.verifySudoRoute?.(id, resolved) === false)
        throw new Error("Server sudo permissions changed with the SSH endpoint");
      const nodeFingerprint = createHash("sha256")
        .update(JSON.stringify([sshPath, key]))
        .digest("hex");
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify([
            scope.sessionId,
            scope.chatId,
            scope.generation,
            target,
            nodeFingerprint,
          ]),
        )
        .digest("hex");
      Object.freeze(args);
      let released = false;
      const terminal: BeginTerminal = (kind, startedAt) =>
        session.terminal.begin(scope, id, kind, startedAt);
      return Object.freeze({
        ...target,
        ...resolved,
        sshPath,
        env,
        fingerprint,
        nodeFingerprint,
        scope,
        terminal,
        current: () => !released && current(),
        async refresh() {
          await aliases.refresh();
          return !released && current() && settings.verifySudoRoute?.(id, resolved) !== false;
        },
        release() {
          released = true;
          closeSshInputs(handles);
          return Promise.resolve();
        },
        get args() {
          if (released || !current()) throw new Error("SSH route is no longer available");
          return args;
        },
      });
    } catch (error) {
      closeSshInputs(handles);
      throw error;
    }
  }
  return { resolve, resolveEndpoint };
}
