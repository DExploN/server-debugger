import { projectWorkspace, readProjectSettings } from "./settings.js";
import { projectInstallation, projectContext, type AgentContext } from "./process.js";
import { CodexError, openAgent, readModelCatalog, verifyDiagnostic } from "./isolation.js";
import type { AgentPort, DiagnosticContext } from "./isolation.js";
import type { DiagnosticCatalog } from "../../application/agent/tools.js";
import type { Scope } from "../../application/session.js";

export async function prepareProject(
  packaged: boolean,
  env = process.env,
  node = process.execPath,
) {
  const workspace = await projectWorkspace(packaged, process.cwd(), env);
  const installation = await projectInstallation(workspace.cwd, env);
  const { settings } = await readProjectSettings(workspace, installation.codexHome);
  return {
    version: installation.version,
    settings,
    workspace,
    context: projectContext(workspace, installation, node),
  };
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
