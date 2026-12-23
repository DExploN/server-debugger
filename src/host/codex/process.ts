import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createTransport } from "./transport.js";
import type { Transport } from "./transport.js";

export type AgentMode = "diagnostic" | "development";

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
  mode: AgentMode;
  binary: string;
  args: readonly ["app-server"];
  cwd: string;
  env: Readonly<Record<string, string>>;
  stdio: readonly ["pipe", "pipe", "pipe"];
  sessionDirectory: string;
  profile?: string;
}>;

// Implemented by the trusted host deployment. Reserve must check the policy for
// this exact launch before returning a lease and hold it until close completes.
// The runtime owns containment and termination of the entire process tree.
export type ReserveCodexRuntime = (launch: CodexLaunch) => Promise<
  | {
      start(): ChildProcessWithoutNullStreams;
      close(): Promise<void>;
    }
  | undefined
>;

export type PreparedCodex = {
  cwd: string;
  codexHome: string;
  start(): { transport: Transport; close(): Promise<void> };
  close(): Promise<void>;
};

export type AgentContext = {
  prepare(mode: AgentMode): Promise<PreparedCodex | undefined>;
};

export class CodexPreparationCleanupError extends Error {
  constructor() {
    super("Codex preparation cleanup failed");
  }
}

export function codexContext(options: {
  directory: string;
  binary: string;
  developmentCwd?: string;
  reserve: ReserveCodexRuntime;
}): AgentContext {
  const { directory, binary, developmentCwd, reserve } = options;
  return {
    async prepare(mode) {
      if (process.platform !== "linux" || !isAbsolute(directory) || !isAbsolute(binary)) return;
      const root = await lstat(directory);
      const executable = await lstat(binary);
      if (
        !root.isDirectory() ||
        (root.mode & 0o777) !== 0o700 ||
        root.uid !== process.getuid?.() ||
        !executable.isFile() ||
        executable.uid !== 0 ||
        !(executable.mode & 0o111) ||
        (executable.mode & 0o022) !== 0 ||
        (await realpath(directory)) !== directory ||
        (await realpath(binary)) !== binary
      )
        return;

      if (
        mode === "development" &&
        (!developmentCwd ||
          !isAbsolute(developmentCwd) ||
          (await realpath(developmentCwd)) !== developmentCwd ||
          !(await lstat(developmentCwd)).isDirectory())
      )
        return;

      const sessionDirectory = await mkdtemp(join(directory, mode + "-"));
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
        const home = join(sessionDirectory, "home");
        const codexHome = join(sessionDirectory, "codex");
        const cwd =
          mode === "development" && developmentCwd
            ? developmentCwd
            : join(sessionDirectory, "work");
        const temp = join(sessionDirectory, "tmp");
        for (const dir of [home, codexHome, temp, ...(mode === "diagnostic" ? [cwd] : [])]) {
          await mkdir(dir, { mode: 0o700 });
        }
        let profile: string | undefined;
        if (mode === "diagnostic") {
          const { features, ...top } = diagnosticSettings;
          profile =
            [
              ...Object.entries(top).map(([key, value]) => key + " = " + JSON.stringify(value)),
              "[features]",
              ...Object.entries(features).map(([key, value]) => key + " = " + String(value)),
            ].join("\n") + "\n";
          await writeFile(join(codexHome, "config.toml"), profile, { flag: "wx", mode: 0o400 });
        }

        const launch: CodexLaunch = Object.freeze({
          mode,
          binary,
          cwd,
          sessionDirectory,
          ...(profile !== undefined && { profile }),
          args: Object.freeze(["app-server"] as const),
          stdio: Object.freeze(["pipe", "pipe", "pipe"] as const),
          env: Object.freeze({
            PATH: "/usr/bin:/bin",
            HOME: home,
            CODEX_HOME: codexHome,
            TMPDIR: temp,
            XDG_CONFIG_HOME: join(home, ".config"),
            XDG_DATA_HOME: join(home, ".local/share"),
            XDG_CACHE_HOME: join(home, ".cache"),
          }),
        });
        const lease = await reserve(launch);
        runtime = lease;
        if (!lease) return;
        return {
          cwd,
          codexHome,
          start() {
            if (cleanup || transport) throw new Error("Codex launch lease already used");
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
