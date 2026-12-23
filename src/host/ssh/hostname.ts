import { samePlan, snapshotPlan } from "../../application/approval";
import type { Outcome } from "../../application/audit-types";
import { createToolPreparation } from "../../application/plugins/invoke";
import type { ExecutionPorts } from "../../application/ports";
import type { Scope, Session } from "../../application/session";
import { parseTargets } from "../../application/targets";
import { isHostnameTemplate } from "../../domain/action";
import { prepareSshDiagnostics, type openSsh } from "./client";
import { startCommand } from "./command";
import { createTargetResolver } from "./target";

type SshPorts = Parameters<typeof createTargetResolver>[0] & {
  readonly session: Pick<Session, "current" | "snapshot" | "own">;
  readonly catalog: Parameters<typeof createToolPreparation>[0];
  readonly facts: Parameters<typeof createToolPreparation>[1]["facts"];
  readonly spawn?: Parameters<typeof openSsh>[3];
  reportRefusal?(refusal: { callId: string; code: "HOST_KEY" | "AUTH" }): void;
};

export function createSshHostname(ports: SshPorts) {
  return createSshAdapter(ports, false);
}

type CommandClassifiers = Pick<
  NonNullable<Parameters<typeof startCommand>[2]>,
  "classifyOutput" | "classifyExit"
>;

export function createSshCommands(ports: SshPorts & CommandClassifiers) {
  return createSshAdapter(ports, true);
}

function createSshAdapter(
  ports: SshPorts & CommandClassifiers,
  allowText: boolean,
): Pick<ExecutionPorts, "prepareAction" | "executor"> {
  const targets = parseTargets(ports.profile.targets);
  const resolve = createTargetResolver(ports);
  const running = new WeakMap<Scope, Set<Promise<Outcome>>>();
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
        (action.command.kind === "text" ? !allowText : !isHostnameTemplate(action.command.template))
      ) {
        throw new Error("Unsupported SSH action");
      }
      const [id] = action.targetIds;
      if (!id) return prepared;

      const path =
        action.command.kind === "text"
          ? /^\/usr\/bin\/cat ((?:\/[A-Za-z0-9_-]+)+)(?![\s\S])/.exec(action.command.text)?.[1]
          : undefined;
      const resource = path
        ? { kind: "file" as const, targetId: id, path, access: "read" as const }
        : undefined;
      const target = await resolve(scope, id);
      let diagnostics: Awaited<ReturnType<typeof prepareSshDiagnostics>> | undefined;
      let work: Promise<Outcome> | undefined;
      let retained = false;

      async function release() {
        const channel = diagnostics;
        diagnostics = undefined;
        try {
          await channel?.close();
        } finally {
          await target.release();
        }
      }

      try {
        const plan = snapshotPlan({
          ...prepared.plan,
          routeFingerprint: target.fingerprint,
          ...(action.command.kind === "text" && {
            delivery: ports.classifyOutput ? "agent" : "private",
          }),
          ...(resource && { effect: "read", action: { ...action, resources: [resource] } }),
        });
        if (final) diagnostics = await prepareSshDiagnostics();
        if (!ports.session.current(scope)) throw new Error("SSH scope was revoked");
        const facts = ports.facts(scope);
        if (!final) return { plan, facts };

        retained = true;
        return {
          plan,
          facts,
          local: {
            start(approved): Promise<Outcome> {
              if (!diagnostics || !samePlan(approved, plan)) {
                throw new Error("SSH executor requires the prepared plan");
              }
              if (scope.signal.revoked || !ports.session.current(scope)) {
                return Promise.resolve({ status: "notSent", reason: "CANCELLED" });
              }
              if (resource && ports.facts(scope).resourceAccess(resource) !== "allow") {
                return Promise.resolve({ status: "notSent" });
              }
              let processes = running.get(scope);
              if (!processes) {
                const active = new Set<Promise<Outcome>>();
                running.set(scope, active);
                ports.session.own(scope, async () => {
                  await Promise.allSettled(active);
                });
                processes = active;
              }
              const active = processes;
              const channel = diagnostics;
              diagnostics = undefined;
              const process = startCommand(target, plan, {
                diagnostics: channel,
                ...(ports.spawn && { spawn: ports.spawn }),
                ...(ports.classifyOutput && { classifyOutput: ports.classifyOutput }),
                ...(ports.classifyExit && { classifyExit: ports.classifyExit }),
                reportRefusal: (code) => ports.reportRefusal?.({ callId: plan.callId, code }),
              })
                .then((result) =>
                  !allowText && result.status === "unknown"
                    ? { status: "unknown" as const }
                    : result,
                )
                .finally(release)
                .finally(() => active.delete(process));
              active.add(process);
              work = process;
              return process;
            },
            async release() {
              if (work) await work;
              else await release();
            },
          },
        };
      } finally {
        if (!retained) await release();
      }
    },
    executor: {
      start() {
        throw new Error("SSH execution requires a prepared route");
      },
    },
  };
}
