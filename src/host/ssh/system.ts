import { createHash } from "node:crypto";
import type { Scope, Session, SudoEndpoint, Target, TargetImport } from "../../application/session";
import type { BeginTerminal } from "../../application/terminal";
import { hasSelectedTarget } from "../../application/targets";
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
  readonly localCommand?: boolean;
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
  readonly aliases: Pick<ReturnType<typeof observeSshAliases>, "snapshot" | "refresh">;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  verifySudoRoute?(id: string, endpoint: SudoEndpoint): boolean;
}

export function systemTargetResolver(
  settings: SystemSsh,
  session: Pick<Session, "current" | "snapshot" | "terminal">,
  readConfig: ReadConfig,
  resolveBinary: (env: Readonly<NodeJS.ProcessEnv>) => Promise<string>,
) {
  const { aliases } = settings;
  const env = Object.freeze({ ...(settings.env ?? process.env) });

  async function inspect(target: Target, snapshot: TargetImport) {
    if (snapshot.status !== "ready" || !snapshot.targets.includes(target))
      throw new Error("SSH target is unavailable");
    const sshPath = await resolveBinary(env);
    const output = await readConfig(sshPath, ["-G", "--", target.alias], env);
    await aliases.refresh();
    if (aliases.snapshot() !== snapshot) throw new Error("SSH configuration changed");

    // Only OpenSSH interprets the connection settings. Keep metadata for sudo and diagnostics.
    const hostname = /^hostname (.+)$/m.exec(output)?.[1];
    const user = /^user (.+)$/m.exec(output)?.[1];
    const port = Number(/^port (\d+)$/m.exec(output)?.[1]);
    if (!hostname || !user || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("Missing SSH endpoint");
    return {
      sshPath,
      endpoint: { hostname, user, port },
      localCommand: /^localcommand /m.test(output),
      hostKeyAlias: /^hostkeyalias (.+)$/m.exec(output)?.[1] ?? hostname,
      knownHostsFile: /^userknownhostsfile (\S+)/m.exec(output)?.[1] ?? "none",
      nodeFingerprint: createHash("sha256")
        .update(JSON.stringify([sshPath, snapshot.revision, output]))
        .digest("hex"),
    };
  }

  async function resolveEndpoint(target: Target, snapshot: TargetImport) {
    return (await inspect(target, snapshot)).endpoint;
  }

  async function resolve(scope: Scope, id: string): Promise<PinnedTarget> {
    const selected = () => hasSelectedTarget(session, scope, id);
    if (!selected()) throw new Error("SSH target is not granted");
    const snapshot = await aliases.refresh();
    const target: Target | undefined =
      snapshot.status === "ready" ? snapshot.targets.find((entry) => entry.id === id) : undefined;
    const current = () => selected() && aliases.snapshot() === snapshot;
    if (!target || !current()) throw new Error("SSH target is not available");

    const { endpoint, ...metadata } = await inspect(target, snapshot);
    if (!current() || settings.verifySudoRoute?.(id, endpoint) === false)
      throw new Error("SSH target or sudo permissions changed");
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          scope.sessionId,
          scope.chatId,
          scope.generation,
          target,
          metadata.nodeFingerprint,
        ]),
      )
      .digest("hex");
    let released = false;
    const terminal: BeginTerminal = (kind, startedAt) =>
      session.terminal.begin(scope, id, kind, startedAt);
    return Object.freeze({
      ...target,
      ...endpoint,
      ...metadata,
      args: Object.freeze([]),
      env,
      fingerprint,
      scope,
      terminal,
      current: () => !released && current(),
      async refresh() {
        await aliases.refresh();
        return !released && current() && settings.verifySudoRoute?.(id, endpoint) !== false;
      },
      release() {
        released = true;
        return Promise.resolve();
      },
    });
  }
  return { resolve, resolveEndpoint };
}
