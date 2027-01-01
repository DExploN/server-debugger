import { McpUnavailable } from "./project-mcp.js";
import { projectPolicy, type ProjectPolicy } from "./project-policy.js";
import { watch } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { projectLaunch, type ProjectSettings } from "./project.js";
import { codexFrameBytes, createTransport } from "./transport.js";
import type { Transport } from "./transport.js";
import { CodexVersionError, discoverCodex } from "./version.js";

export type PreparedCodex = {
  cwd: string;
  codexHome: string;
  version: string;
  policy: ProjectPolicy;
  start(): { transport: Transport; close(): Promise<void> };
  close(): Promise<void>;
};

export type AgentContext = {
  prepare(current?: () => boolean): Promise<PreparedCodex | undefined>;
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
      names: ProjectPolicy["mcp"]["names"] = new Map(),
    ) {
      const { cwd, args } = projectLaunch(cli, settings);
      if (cwd !== workspace) throw new CodexVersionError("Codex workspace changed.");
      return withBinary(async (file) => {
        if (!current()) throw new Error("Codex launch lease unavailable");
        args.splice(2, 0, ...overrides.flatMap((value) => ["-c", value]));
        const secrets: Record<string, string> = {};
        for (const [name, usage] of names) {
          const value = env[name];
          if (
            !value ||
            /^(LD_|DYLD_|CODEX_|HOME$|PATH$|SHELL$|BASH_ENV$|ENV$|NODE_OPTIONS$)/.test(name)
          ) {
            if (usage === "bearer") throw new McpUnavailable();
            continue;
          }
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

export function projectContext(
  workspace: { cwd: string; id: string },
  installation: Awaited<ReturnType<typeof projectInstallation>>,
  node = process.execPath,
): AgentContext {
  const { version, codexHome } = installation;
  return {
    async prepare(current = () => true) {
      const policy = await projectPolicy(workspace, codexHome, node);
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
          maxFrameBytes: codexFrameBytes,
          maxIncomingFrames: 8,
          maxOutgoingFrames: 8,
          requestTimeoutMs: 10000,
          toolTimeoutMs: 180000,
        },
        policy.config,
        node,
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
