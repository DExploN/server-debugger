import { projectWorkspace, readProjectSettings } from "./settings.js";
import type { ProjectCli } from "./project.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { Writable } from "node:stream";
import { codexContext, projectInstallation, projectContext, type AgentContext } from "./process.js";
import type { LocalCodex, ReserveCodexRuntime } from "./process.js";
import { CodexError, openAgent, readModelCatalog, verifyDiagnostic } from "./isolation.js";
import { CodexVersionError } from "./version.js";
import type { AgentPort, DiagnosticContext } from "./isolation.js";
import type { DiagnosticCatalog } from "../../application/agent/tools.js";
import type { Scope } from "../../application/session.js";

async function trustedExecutable(file: string) {
  if (!isAbsolute(file) || (await realpath(file)) !== file) return false;
  const metadata = await lstat(file);
  if (
    !metadata.isFile() ||
    metadata.uid !== 0 ||
    metadata.mode & 0o6022 ||
    !(metadata.mode & 0o111)
  )
    return false;
  for (let directory = dirname(file); directory !== "/"; directory = dirname(directory)) {
    const metadata = await lstat(directory);
    if (!metadata.isDirectory() || metadata.uid !== 0 || metadata.mode & 0o022) return false;
  }
  return true;
}

export const CODEX_BINARY = "/usr/lib/server-debugger/codex";
export const BWRAP_BINARY = "/usr/bin/bwrap";

type ProbeStatus = "available" | "namespace-denied" | "failed";

export function reserveDiagnosticRuntime(
  launcher = BWRAP_BINARY,
  onProbe?: (status: ProbeStatus, args: readonly string[], diagnostic: string) => void,
): ReserveCodexRuntime {
  return async (launch, current = () => true) => {
    if (
      !launch.profile ||
      process.getuid?.() === 0 ||
      !(await trustedExecutable(launcher)) ||
      !(await trustedExecutable(launch.binary))
    )
      return;
    try {
      // Hiding a host-managed layer inside a new mount namespace would discard its restrictions.
      await lstat("/etc/codex");
      return;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") return;
    }

    const { profile, cwd, env } = launch;
    const configPath = join(env.CODEX_HOME ?? "", "config.toml");
    const namespace = [
      "--unshare-all",
      "--unshare-user",
      "--disable-userns",
      "--die-with-parent",
      "--new-session",
      "--cap-drop",
      "ALL",
      "--clearenv",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      env.HOME ?? "",
      "--tmpfs",
      env.CODEX_HOME ?? "",
      "--tmpfs",
      env.TMPDIR ?? "",
      "--ro-bind-data",
      "3",
      configPath,
      "--dir",
      cwd,
      "--chdir",
      cwd,
    ];
    for (const [key, value] of Object.entries(env)) namespace.push("--setenv", key, value);
    function command(args: readonly string[]) {
      const binary = launch.binary;
      return [
        ...namespace,
        "--ro-bind",
        binary,
        binary,
        "--remount-ro",
        "/",
        "--",
        binary,
        ...args,
      ];
    }
    function start(args: readonly string[]) {
      const child = spawn(launcher, args, {
        cwd: "/",
        env: {},
        shell: false,
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      });
      const config = child.stdio[3];
      if (!(config instanceof Writable)) {
        child.on("error", () => {});
        child.kill("SIGKILL");
        throw new Error("Codex configuration pipe is unavailable");
      }
      config.on("error", () => child.kill("SIGKILL"));
      config.end(profile);
      return child;
    }

    // Run the same namespace setup before starting any App Server.
    const args = command(["--version"]);
    if (!current()) return;
    const probe = start(args);
    let stdout = "";
    let stderr = "";
    probe.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(0, 4096);
    });
    probe.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(0, 4096);
    });
    const timer = setTimeout(() => probe.kill("SIGKILL"), 3000);
    let status: ProbeStatus = "failed";
    let versionMismatch = false;
    try {
      const [code] = await once(probe, "close");
      if (code === 0 && stdout.trim() === `codex-cli ${launch.version}`) status = "available";
      else if (code === 0) versionMismatch = true;
      if (
        code !== 0 &&
        /^bwrap: (No permissions to create a new namespace|Creating new namespace failed: Operation not permitted)/m.test(
          stderr,
        )
      )
        status = "namespace-denied";
    } catch {
      // A failed or timed-out probe cannot authorize an App Server.
    } finally {
      clearTimeout(timer);
    }
    onProbe?.(status, args, stderr);
    if (versionMismatch)
      throw new CodexVersionError(
        `Trusted Codex executable version differs. Install release ${launch.version}.`,
      );
    if (status !== "available" || !current()) return;

    let stop: (() => Promise<void>) | undefined;
    let closed = false;
    return {
      start() {
        if (closed || stop || !current()) throw new Error("Codex lease is no longer available");
        const child = start(command(launch.args));
        const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
        stop = async () => {
          child.kill("SIGKILL");
          await exited;
        };
        return child;
      },
      async close() {
        closed = true;
        await stop?.();
      },
    };
  };
}

export function createCodexHost(
  userData: string,
  reserve = reserveDiagnosticRuntime(),
  tools?: DiagnosticCatalog,
  local?: LocalCodex,
) {
  const directory = join(userData, "codex-sessions");
  const context = codexContext({
    directory,
    binary: CODEX_BINARY,
    reserve,
    ...(local && { local }),
  });
  return diagnosticHost(
    {
      async prepare(authorized) {
        await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST")
            throw error;
        });
        return context.prepare(authorized);
      },
    },
    tools,
  );
}

export async function prepareProject(
  packaged: boolean,
  admission: NonNullable<ProjectCli["admission"]>,
  env = process.env,
) {
  const workspace = await projectWorkspace(packaged, process.cwd(), env);
  const installation = await projectInstallation(workspace.cwd, admission, env);
  const { settings } = await readProjectSettings(workspace, installation.codexHome);
  return { settings, workspace, context: projectContext(workspace, installation) };
}

export function diagnosticHost(context: AgentContext, tools?: DiagnosticCatalog) {
  const host = trackCodexPorts((scope, current, signal) => {
    const diagnostic: DiagnosticContext | undefined =
      tools && scope ? { profileId: "local-diagnostic", scope, tools } : undefined;
    if (tools && !signal && (!scope || scope.signal.revoked)) {
      return Promise.reject(new CodexError("DENIED"));
    }
    return openAgent(
      context,
      diagnostic,
      () => !signal?.aborted && !scope?.signal.revoked && current?.() !== false,
      signal,
    );
  });
  return {
    ...host,
    async listModels(this: void, signal: AbortSignal) {
      return readModelCatalog(await host.openAgent(undefined, undefined, signal));
    },
    async openDiagnosticThread(
      this: void,
      scope: Scope,
      savedThread?: string,
      model?: string,
      current?: () => boolean,
    ) {
      // The private mount is per process, and resume cannot supply isolatedDynamicTools.
      if (savedThread !== undefined) throw new CodexError("DENIED");
      const port = await host.openAgent(scope, current);
      return verifyDiagnostic(port, model);
    },
  };
}

export function trackCodexPorts(
  open: (scope?: Scope, current?: () => boolean, signal?: AbortSignal) => Promise<AgentPort>,
) {
  const ports = new Set<AgentPort>();
  const opening = new Set<Promise<AgentPort>>();
  let shuttingDown = false;
  let shutdown: Promise<void> | undefined;
  let cleanupFailed = false;
  return {
    openAgent(scope?: Scope, current?: () => boolean, signal?: AbortSignal) {
      if (shuttingDown) return Promise.reject(new Error("Codex host is closed"));
      const pending = open(scope, current, signal).then((port) => {
        ports.add(port);
        port.closed.then(
          () => ports.delete(port),
          () => {
            cleanupFailed = true;
            ports.delete(port);
          },
        );
        return port;
      });
      opening.add(pending);
      pending.then(
        () => opening.delete(pending),
        (error: unknown) => {
          if (error instanceof CodexError && error.cleanupFailed) cleanupFailed = true;
          opening.delete(pending);
        },
      );
      return pending;
    },
    close() {
      shuttingDown = true;
      shutdown ??= (async () => {
        await Promise.allSettled(opening);
        const settled = await Promise.allSettled([...ports].map((port) => port.close()));
        ports.clear();
        if (cleanupFailed || settled.some(({ status }) => status === "rejected")) {
          throw new CodexError("ISOLATION_UNVERIFIED");
        }
      })();
      return shutdown;
    },
  };
}
