import type { Outcome } from "../../application/audit-types";
import { createToolPreparation } from "../../application/plugins/invoke";
import type { ExecutionPorts } from "../../application/ports";
import type { Scope, Session } from "../../application/session";
import { parseTargets } from "../../application/targets";
import { isHostnameTemplate } from "../../domain/action";
import { openSsh, prepareSshDiagnostics, type SshResult } from "./client";
import { createTargetResolver } from "./target";

type HostnamePorts = Parameters<typeof createTargetResolver>[0] & {
  readonly session: Pick<Session, "current" | "snapshot" | "own">;
  readonly catalog: Parameters<typeof createToolPreparation>[0];
  readonly facts: Parameters<typeof createToolPreparation>[1]["facts"];
  readonly spawn?: Parameters<typeof openSsh>[3];
  reportRefusal?(refusal: { callId: string; code: "HOST_KEY" | "AUTH" }): void;
};

export function createSshHostname(
  ports: HostnamePorts,
): Pick<ExecutionPorts, "prepareAction" | "executor"> {
  const targets = parseTargets(ports.profile.targets);
  const resolve = createTargetResolver(ports);
  const running = new WeakMap<Scope, Set<Promise<SshResult>>>();
  const prepare = createToolPreparation(ports.catalog, {
    resolveTarget: (alias) => targets.find((target) => target.alias === alias),
    facts: ports.facts,
  });

  return {
    async prepareAction(scope, request, final) {
      const prepared = await prepare(scope, request);
      const { action } = prepared.plan;
      if (
        action.kind !== "ssh" ||
        action.command.kind !== "template" ||
        !isHostnameTemplate(action.command.template)
      ) {
        throw new Error("Invalid hostname action");
      }
      const [id] = action.targetIds;
      if (!id) return prepared;

      const target = await resolve(scope, id);
      let releaseDiagnostics: (() => Promise<void>) | undefined;
      let retained = false;
      async function release() {
        const close = releaseDiagnostics;
        releaseDiagnostics = undefined;
        try {
          await close?.();
        } finally {
          await target.release();
        }
      }

      const executable = action.command.template.executable;
      try {
        const plan = { ...prepared.plan, routeFingerprint: target.fingerprint };
        if (!final) return { plan, facts: ports.facts(scope) };

        const diagnostics = await prepareSshDiagnostics();
        releaseDiagnostics = () => diagnostics.close();
        const facts = ports.facts(scope);

        retained = true;
        return {
          plan,
          facts,
          local: {
            start(): Promise<Outcome> {
              if (!releaseDiagnostics) throw new Error("Hostname executor is no longer available");
              releaseDiagnostics = undefined;
              let active = running.get(scope);
              if (!active) {
                const processes = new Set<Promise<SshResult>>();
                running.set(scope, processes);
                ports.session.own(scope, async () => {
                  await Promise.allSettled(processes);
                });
                active = processes;
              }
              const processes = active;
              const process = openSsh(target, executable, diagnostics, ports.spawn, scope.signal)
                .finally(release)
                .finally(() => {
                  processes.delete(process);
                });
              processes.add(process);
              return process.then((result) => {
                switch (result.status) {
                  case "refused":
                    try {
                      ports.reportRefusal?.({ callId: plan.callId, code: result.code });
                    } catch {
                      // Reporting cannot change the proven refusal.
                    }
                    return { status: "notSent" };
                  case "notStarted":
                    return { status: "notSent" };
                  case "unknown":
                    return { status: "unknown" };
                  case "exited":
                    return result.code === 0 && /^[A-Za-z0-9_.-]{1,253}\r?\n?$/.test(result.stdout)
                      ? {
                          status: "ok",
                          code: result.code,
                          stdout: { value: result.stdout, sources: ["public"] },
                        }
                      : { status: "error", code: result.code };
                }
              });
            },
            release,
          },
        };
      } finally {
        if (!retained) await release();
      }
    },
    executor: {
      start() {
        throw new Error("Hostname requires a pinned route");
      },
    },
  };
}
