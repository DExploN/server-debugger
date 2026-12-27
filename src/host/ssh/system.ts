import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { Scope, Session, Target } from "../../application/session";
import type { BeginTerminal } from "../../application/terminal";
import { hasSelectedTarget } from "../../application/targets";
import type { observeSshAliases } from "./import";

export interface PinnedTarget extends Target {
  readonly scope?: Scope;
  readonly terminal?: BeginTerminal;
  readonly proxyCommand?: string;
  readonly identityFiles?: readonly string[];
  readonly hostname: string;
  readonly user: string;
  readonly port: number;
  readonly hostKeyAlias: string;
  readonly knownHostsFile: string;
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
  readonly aliases: Pick<ReturnType<typeof observeSshAliases>, "snapshot" | "refresh">;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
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
];
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''").replaceAll("%", "%%") + "'";

export function systemTargetResolver(
  settings: SystemSsh,
  session: Pick<Session, "current" | "snapshot" | "terminal">,
  sshPath: string,
  readConfig: ReadConfig,
  checkBinary: () => Promise<void>,
): (scope: Scope, id: string) => Promise<PinnedTarget> {
  const { aliases } = settings;
  const env: Readonly<NodeJS.ProcessEnv> = Object.freeze({
    ...(settings.env ?? process.env),
    LANG: "C",
    LC_ALL: "C",
  });

  async function route(
    alias: string,
    current: () => boolean,
    chain: readonly string[] = [],
    remaining: readonly string[] = [],
    override: readonly string[] = [],
  ): Promise<{
    args: string[];
    hostname: string;
    user: string;
    port: number;
    hostKeyAlias: string;
    knownHostsFile: string;
    proxyCommand?: string;
    key: string;
  }> {
    if (!safeHost.test(alias) || chain.includes(alias) || chain.length >= 8 || !current())
      throw new Error("SSH route is unavailable");
    const args = [...fixed, ...override];
    const output = await readConfig(sshPath, ["-G", ...args, "--", alias], env);
    const fields = new Map(
      output
        .trimEnd()
        .split("\n")
        .map((line) => {
          const space = line.indexOf(" ");
          return [line.slice(0, space), line.slice(space + 1)] as const;
        }),
    );
    const hostname = fields.get("hostname") ?? "";
    const user = fields.get("user") ?? "";
    const port = Number(fields.get("port"));
    const keyAlias = fields.get("hostkeyalias");
    if (
      fields.get("host") !== alias ||
      !(safeHost.test(hostname) || isIP(hostname)) ||
      !safeUser.test(user) ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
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
    let proxyCommand = proxy;
    const pinned = [
      ...args,
      "-o",
      `Hostname=${hostname}`,
      "-l",
      user,
      "-p",
      String(port),
      ...(keyAlias === undefined ? [] : ["-o", `HostKeyAlias=${keyAlias}`]),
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
      const upstream = await route(jump[2]!, current, [...chain, alias], jumps.slice(0, -1), [
        ...(jump[1] ? ["-l", jump[1]] : []),
        ...(jump[3] ? ["-p", jump[3]] : []),
      ]);
      const endpoint = isIP(hostname) === 6 ? `[${hostname}]` : hostname;
      const forward = [sshPath, ...upstream.args, "-W", `${endpoint}:${port}`, "--", jump[2]!];
      proxyCommand = forward.map(quote).join(" ");
      pinned.push("-o", `ProxyCommand=${proxyCommand}`, "-o", "ProxyUseFdpass=no");
      jumpKey = upstream.key;
    } else {
      pinned.push("-o", `ProxyCommand=${proxy ?? "none"}`);
    }
    const key = createHash("sha256")
      .update(JSON.stringify([output, override, jumpKey]))
      .digest("hex");
    return {
      args: pinned,
      hostname,
      user,
      port,
      hostKeyAlias: keyAlias ?? hostname,
      knownHostsFile: fields.get("userknownhostsfile")?.split(" ")[0] ?? "",
      ...(proxyCommand && proxyCommand !== "none" && { proxyCommand }),
      key,
    };
  }

  return async (scope, id) => {
    const selected = () => hasSelectedTarget(session, scope, id);
    if (!selected()) throw new Error("SSH target is not granted");
    const snapshot = await aliases.refresh();
    const target: Target | undefined =
      snapshot.status === "ready" ? snapshot.targets.find((entry) => entry.id === id) : undefined;
    const current = () => selected() && aliases.snapshot() === snapshot;
    if (!target || !current()) throw new Error("SSH target is not available");

    await checkBinary();
    const { args, key, ...resolved } = await route(target.alias, current);
    await aliases.refresh();
    if (!current()) throw new Error("SSH configuration changed during preparation");
    const nodeFingerprint = createHash("sha256")
      .update(JSON.stringify([sshPath, env.SSH_AUTH_SOCK, key]))
      .digest("hex");
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([scope.sessionId, scope.chatId, scope.generation, target, nodeFingerprint]),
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
        return !released && current();
      },
      release() {
        released = true;
        return Promise.resolve();
      },
      get args() {
        if (released || !current()) throw new Error("SSH route is no longer available");
        return args;
      },
    });
  };
}
