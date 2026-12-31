import { projectPolicy, type ProjectPolicy } from "./project-policy.js";
import { watch } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { projectLaunch, type ProjectSettings } from "./project.js";
import { createTransport } from "./transport.js";
import type { Transport } from "./transport.js";
import {
  CodexVersionError,
  discoverCodex,
  readCodexVersion,
  selectCodexVersion,
} from "./version.js";

export const diagnosticSettings = {
  approval_policy: "never",
  sandbox_mode: "read-only",
  web_search: "disabled",
  allow_login_shell: false,
  features: {
    shell_tool: false,
    unified_exec: false,
    codex_hooks: false,
    remote_plugin: false,
    apps: false,
  },
} as const;

export type CodexLaunch = Readonly<{
  binary: string;
  version: string;
  args: readonly ["app-server"];
  cwd: string;
  env: Readonly<Record<string, string>>;
  stdio: readonly ["pipe", "pipe", "pipe"];
  sessionDirectory: string;
  profile?: string;
}>;

export type LocalCodex = Readonly<{ binary: string; home: string; codexHome: string }>;

// Implemented by the trusted host deployment. Reserve must check the policy for
// this exact launch before returning a lease and hold it until close completes.
// The runtime owns containment and termination of the entire process tree.
export type ReserveCodexRuntime = (
  launch: CodexLaunch,
  current?: () => boolean,
) => Promise<
  | {
      start(): ChildProcessWithoutNullStreams;
      close(): Promise<void>;
    }
  | undefined
>;

export type PreparedCodex = {
  cwd: string;
  codexHome: string;
  version: string;
  local?: true;
  project?: true;
  policy?: ProjectPolicy;
  start(): { transport: Transport; close(): Promise<void> };
  close(): Promise<void>;
};

export type AgentContext = {
  prepare(current?: () => boolean): Promise<PreparedCodex | undefined>;
};

export class CodexPreparationCleanupError extends Error {
  constructor() {
    super("Codex preparation cleanup failed");
  }
}

let warnedVersion: string | undefined;

const reserveLocalRuntime: ReserveCodexRuntime = (launch, current = () => true) => {
  const { features, ...settings } = diagnosticSettings;
  const args = [
    ...launch.args,
    "--stdio",
    "--strict-config",
    "--log-dir",
    launch.sessionDirectory,
    "-c",
    'model_provider="openai"',
    "-c",
    "analytics.enabled=false",
    "-c",
    "check_for_update_on_startup=false",
    ...Object.entries(settings).flatMap(([key, value]) => [
      "-c",
      key + "=" + JSON.stringify(value),
    ]),
    ...Object.keys(features).flatMap((key) => ["--disable", key]),
    "--disable",
    "hooks",
    "--disable",
    "remote_control",
  ];
  let child: ChildProcessWithoutNullStreams | undefined;
  let closed = false;
  let exited: Promise<void> | undefined;
  return Promise.resolve({
    start() {
      if (closed || child || !current()) throw new Error("Codex launch lease unavailable");
      child = spawn(launch.binary, args, {
        cwd: launch.cwd,
        env: launch.env,
        stdio: [...launch.stdio],
        shell: false,
      });
      const running = child;
      exited = new Promise<void>((resolve) => running.once("close", () => resolve()));
      return child;
    },
    async close() {
      closed = true;
      if (child) child.kill("SIGKILL");
      await exited;
    },
  });
};

export async function projectInstallation(workspace: string, env: NodeJS.ProcessEnv = process.env) {
  const { binary, version, home, codexHome, withBinary } = await discoverCodex(workspace, env);
  const cli = { binary, version };
  return {
    binary,
    version,
    codexHome,
    start(
      settings: ProjectSettings,
      current: () => boolean,
      overrides: readonly string[] = [],
      names = new Set<string>(),
    ) {
      const { cwd, args } = projectLaunch(cli, settings);
      if (cwd !== workspace) throw new CodexVersionError("Codex workspace changed.");
      return withBinary(async (file) => {
        if (!current()) throw new Error("Codex launch lease unavailable");
        args.splice(2, 0, ...overrides.flatMap((value) => ["-c", value]));
        const secrets: Record<string, string> = {};
        for (const name of names) {
          const value = env[name];
          if (
            !value ||
            /^(LD_|DYLD_|CODEX_|HOME$|PATH$|SHELL$|BASH_ENV$|ENV$|NODE_OPTIONS$)/.test(name)
          )
            throw new Error("Invalid MCP environment reference");
          secrets[name] = value;
        }
        const child = spawn(file, args, {
          argv0: binary,
          cwd,
          env: {
            ...secrets,
            HOME: home,
            CODEX_HOME: codexHome,
            PATH: "/usr/bin:/bin",
            SHELL: "/bin/sh",
          },
          stdio: "pipe",
        });
        await once(child, "spawn").catch(() => {
          throw new CodexVersionError("Cannot start the installed Codex executable.");
        });
        return child;
      });
    },
  };
}

export function codexContext(options: {
  directory: string;
  binary: string;
  reserve: ReserveCodexRuntime;
  local?: LocalCodex;
}): AgentContext {
  const { directory, binary, reserve } = options;
  return {
    async prepare(current = () => true) {
      const local = options.local;
      if (local && (!isAbsolute(local.home) || !isAbsolute(local.codexHome))) return;
      const executablePath = local?.binary ?? binary;
      if (process.platform !== "linux" || !isAbsolute(directory) || !isAbsolute(executablePath))
        return;
      const root = await lstat(directory);
      if (
        !root.isDirectory() ||
        (root.mode & 0o777) !== 0o700 ||
        root.uid !== process.getuid?.() ||
        (await realpath(directory)) !== directory ||
        !current()
      )
        return;
      const version = await selectCodexVersion();
      if (version !== process.env.SD_CODEX_VERIFIED_VERSION && version !== warnedVersion) {
        console.warn(
          `Codex ${version} compatibility is unconfirmed. Run pnpm verify full to confirm it.`,
        );
        warnedVersion = version;
      }
      if (!current()) return;
      const executable = await lstat(executablePath).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT")
          throw new CodexVersionError(
            `Codex executable is missing. Install the selected release ${version}.`,
          );
        throw error;
      });
      if (
        !executable.isFile() ||
        (executable.uid !== 0 && (!local || executable.uid !== process.getuid?.())) ||
        !(executable.mode & 0o111) ||
        (!local && (executable.mode & 0o022) !== 0) ||
        (await realpath(executablePath)) !== executablePath
      )
        return;

      if (!current()) return;
      if (local && (await readCodexVersion(executablePath).catch(() => undefined)) !== version)
        throw new CodexVersionError(
          `Cannot confirm the local Codex executable version. Install release ${version}.`,
        );
      if (!current()) return;
      const sessionDirectory = await mkdtemp(join(directory, "diagnostic-"));
      let runtime: Awaited<ReturnType<ReserveCodexRuntime>>;
      let transport: Transport | undefined;
      let cleanup: Promise<void> | undefined;
      function close() {
        cleanup ??= (async () => {
          transport?.close();
          await runtime?.close();
          await rm(sessionDirectory, { recursive: true, force: true });
        })();
        return cleanup;
      }

      async function prepareSession(): Promise<PreparedCodex | undefined> {
        const home = local?.home ?? join(sessionDirectory, "home");
        const codexHome = local?.codexHome ?? join(sessionDirectory, "codex");
        const cwd = join(sessionDirectory, "work");
        const temp = join(sessionDirectory, "tmp");
        for (const dir of local ? [temp, cwd] : [home, codexHome, temp, cwd]) {
          await mkdir(dir, { mode: 0o700 });
        }
        const { features, ...top } = diagnosticSettings;
        const profile =
          [
            ...Object.entries(top).map(([key, value]) => key + " = " + JSON.stringify(value)),
            "[features]",
            ...Object.entries(features).map(([key, value]) => key + " = " + String(value)),
          ].join("\n") + "\n";
        if (!local)
          await writeFile(join(codexHome, "config.toml"), profile, { flag: "wx", mode: 0o400 });

        const launch: CodexLaunch = Object.freeze({
          binary: executablePath,
          version,
          cwd,
          sessionDirectory,
          profile,
          args: Object.freeze(["app-server"] as const),
          stdio: Object.freeze(["pipe", "pipe", "pipe"] as const),
          env: Object.freeze({
            PATH: "/usr/bin:/bin",
            HOME: home,
            CODEX_HOME: codexHome,
            TMPDIR: temp,
            XDG_CONFIG_HOME: join(local ? sessionDirectory : home, ".config"),
            XDG_DATA_HOME: join(local ? sessionDirectory : home, ".local/share"),
            XDG_CACHE_HOME: join(local ? sessionDirectory : home, ".cache"),
          }),
        });
        if (!current()) return;
        const lease = await (local ? reserveLocalRuntime : reserve)(launch, current);
        runtime = lease;
        if (!lease || !current()) return;
        return {
          cwd,
          codexHome,
          version,
          ...(local && { local: true }),
          start() {
            if (cleanup || transport || !current())
              throw new Error("Codex launch lease unavailable");
            const child = lease.start();
            function closeAfterExit() {
              close().catch(() => {});
            }
            child.on("error", closeAfterExit);
            child.once("close", closeAfterExit);
            transport = createTransport(child, {
              maxFrameBytes: 1024 * 1024,
              maxIncomingFrames: 8,
              maxOutgoingFrames: 8,
              requestTimeoutMs: 10_000,
              toolTimeoutMs: 180_000,
            });
            transport.closed.then(closeAfterExit).catch(() => {});
            return { transport, close };
          },
          close,
        };
      }

      async function releasePreparation() {
        try {
          await close();
        } catch {
          throw new CodexPreparationCleanupError();
        }
      }

      let prepared: PreparedCodex | undefined;
      try {
        prepared = await prepareSession();
      } catch (error) {
        await releasePreparation();
        throw error;
      }
      if (!prepared) await releasePreparation();
      return prepared;
    },
  };
}

export function projectContext(
  workspace: { cwd: string; id: string },
  installation: Awaited<ReturnType<typeof projectInstallation>>,
): AgentContext {
  const { version, codexHome } = installation;
  return {
    async prepare(current = () => true) {
      const policy = await projectPolicy(workspace, codexHome);
      const child = await installation.start(
        policy.settings,
        () => current() && policy.current(),
        policy.overrides,
        policy.mcp.names,
      );
      const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
      const transport = createTransport(
        child,
        {
          maxFrameBytes: 1024 * 1024,
          maxIncomingFrames: 8,
          maxOutgoingFrames: 8,
          requestTimeoutMs: 10000,
          toolTimeoutMs: 180000,
        },
        policy.config,
      );
      const monitors: ReturnType<typeof watch>[] = [];
      function close() {
        for (const monitor of monitors) monitor.close();
        transport.close();
        child.kill("SIGKILL");
        return exited;
      }
      try {
        for (const path of [workspace.cwd, join(workspace.cwd, ".codex"), codexHome]) {
          const monitor = watch(path, () => {
            if (!policy.current()) transport.close();
          });
          monitor.on("error", () => transport.close());
          monitors.push(monitor);
        }
      } catch (error) {
        await close();
        throw error;
      }
      transport.closed.then(close, close);
      child.on("error", () => transport.close());
      return {
        cwd: workspace.cwd,
        codexHome,
        version,
        project: true,
        policy,
        start() {
          if (!current() || !policy.current()) throw new Error("Codex launch lease unavailable");
          return { transport, close };
        },
        close,
      };
    },
  };
}
