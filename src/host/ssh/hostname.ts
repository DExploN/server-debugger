import { samePlan, snapshotPlan } from "../../application/approval";
import type { Outcome } from "../../application/audit-types";
import { createContainers, type ContainerEngine } from "../../application/containers";
import { createToolPreparation } from "../../application/plugins/invoke";
import type { ExecutionPorts } from "../../application/ports";
import type { Scope, Session } from "../../application/session";
import { parseTargets } from "../../application/targets";
import { containerRestartId, nginxLogsId } from "../../domain/container";
import { isHostnameTemplate, type Plan } from "../../domain/action";
import { classify } from "../../domain/disclosure";
import { agentSshWarning, evaluate } from "../../domain/policy";
import { permits } from "../../domain/resource";
import type { ResourceBoundary, ResourceProof } from "../../domain/resource";
import { prepareSshDiagnostics, type SshSpawn } from "./client";
import { startCommand, startReadCommand } from "./command";
import { resolveResource, resourceFingerprint, startResourceRead } from "./resource";
import { createTargetResolver } from "./target";

type SshPorts = Parameters<typeof createTargetResolver>[0] & {
  readonly session: Pick<
    Session,
    "current" | "snapshot" | "own" | "containerDecisions" | "terminal"
  >;
  readonly catalog: Parameters<typeof createToolPreparation>[0];
  readonly facts: Parameters<typeof createToolPreparation>[1]["facts"];

  readonly spawn?: SshSpawn;
  readBoundary?(id: string, path: string): ResourceBoundary | undefined;
  trustedRoot?(id: string): string | undefined;
  reportRefusal?(refusal: { callId: string; code: "HOST_KEY" | "AUTH" }): void;
};

export function createSshHostname(ports: SshPorts) {
  return createSshAdapter(ports, false);
}

type CommandClassifiers = Pick<
  NonNullable<Parameters<typeof startCommand>[2]>,
  "classifyOutput" | "classifyExit"
>;

// shortcut: recognize literal cat words in shell text, use structured tools for general file policy.
const textCat = /(?:^|[\s/;&|()'"<>`])cat(?=$|[\s;&|()'"<>`])/;
const manualCat = /^\/usr\/bin\/cat ((?:\/[A-Za-z0-9_-]+)+)(?![\s\S])/;
const literalEcho = /^[ \t]*echo(?:[ \t]+[\w./+-]+)+[ \t]*(?![\s\S])/;

export function createSshCommands(
  ports: SshPorts &
    CommandClassifiers & {
      readonly session: Session;
      readonly containerEngine?: ContainerEngine;
      readonly isContainerTemplateAllowed?: Parameters<
        typeof createContainers
      >[0]["isTemplateAllowed"];
    },
) {
  const containers =
    ports.profile &&
    ports.containerEngine &&
    createContainers({
      session: ports.session,
      targets: ports.profile.targets,
      engine: ports.containerEngine,
      ...(ports.isContainerTemplateAllowed && {
        isTemplateAllowed: ports.isContainerTemplateAllowed,
      }),
    });
  return { ...createSshAdapter(ports, true, containers), containers };
}

function createSshAdapter(
  ports: SshPorts & CommandClassifiers,
  allowText: boolean,
  containers?: ReturnType<typeof createContainers>,
): Pick<ExecutionPorts, "prepareAction" | "executor"> {
  const targets = ports.profile && parseTargets(ports.profile.targets);
  const resolve = createTargetResolver(ports);
  const running = new WeakMap<Scope, Set<Promise<Outcome>>>();
  const prepare = createToolPreparation(ports.catalog, {
    resolveTarget(alias) {
      if (targets) return targets.find((target) => target.alias === alias);
      const imported = ports.system?.aliases.snapshot();
      return imported?.status === "ready"
        ? imported.targets.find((target) => target.alias === alias)
        : undefined;
    },
    facts: ports.facts,
    ...(containers && { prepareLogs: containers.prepareLogs }),
  });

  return {
    async prepareAction(scope, request, final, expectedTransport) {
      if (request.key.actionId === containerRestartId) {
        if (!containers) throw new Error("Container restart is unavailable");
        return containers.prepareRestart(scope, request, final);
      }
      await ports.system?.aliases.refresh();
      const prepared = await prepare(scope, request, final);
      const { action } = prepared.plan;
      if (action.kind !== "ssh") throw new Error("Unsupported SSH action");
      const { command } = action;
      const [id] = action.targetIds;
      if (
        action.containerId !== undefined &&
        command.kind === "template" &&
        command.template.utilityId === nginxLogsId
      )
        return prepared;
      let path: string | undefined;
      if (command.kind === "checked") {
        if (
          (!allowText && command.toolId !== "hostname") ||
          request.preparedCommand?.scope !== scope
        )
          throw new Error("Unavailable checked command");
      } else if (command.kind === "text") {
        if (!allowText) throw new Error("Unsupported SSH action");
        if (
          !prepared.plan.agentSshExec &&
          textCat.test(command.text) &&
          !literalEcho.test(command.text)
        ) {
          path = manualCat.exec(command.text)?.[1];
          if (!path || command.stdin !== undefined) throw new Error("Unsupported cat command");
        }
      } else if (!isHostnameTemplate(command.template)) {
        throw new Error("Unsupported SSH action");
      }

      if (!id) return prepared;

      const resource =
        path === undefined
          ? undefined
          : ({ kind: "file", targetId: id, path, access: "read" } as const);
      const permitted = (facts: typeof prepared.facts) =>
        !scope.signal.revoked &&
        ports.session.current(scope) &&
        facts.targetIds.has(id) &&
        facts.grants.serverIds.has(id) &&
        (!resource || facts.resourceAccess(resource) === "allow");
      if (resource && !permitted(prepared.facts)) throw new Error("SSH file read is not granted");
      const boundary = resource && ports.readBoundary?.(id, resource.path);
      if (resource && command.kind === "text" && !boundary) {
        throw new Error("SSH text cat requires a trusted boundary");
      }

      if (!permitted(prepared.facts)) throw new Error("SSH target is not granted");
      const target = await resolve(scope, id);
      const transportFingerprint = ports.system ? target.fingerprint : undefined;
      function routeFacts() {
        const facts = ports.facts(scope);
        if (command.kind !== "text") return facts;
        const decisions = ports.session.containerDecisions(
          scope,
          target.id,
          target.nodeFingerprint ?? target.fingerprint,
        );
        const serverDecisions = new Map(facts.grants.containerDecisions.get(target.id));
        for (const [containerId, allow] of decisions) {
          if (!allow || !serverDecisions.has(containerId)) serverDecisions.set(containerId, allow);
        }
        const containerDecisions = new Map(facts.grants.containerDecisions);
        containerDecisions.set(target.id, serverDecisions);
        return { ...facts, grants: { ...facts.grants, containerDecisions } };
      }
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
        if (expectedTransport !== undefined && transportFingerprint !== expectedTransport)
          throw new Error("SSH route changed");
        const transport = transportFingerprint === undefined ? {} : { transportFingerprint };
        let proof: ResourceProof | undefined;
        let routeFingerprint = target.fingerprint;
        if (resource) {
          if (!permitted(ports.facts(scope))) throw new Error("SSH file read is not granted");
          const trustedRoot = boundary ? undefined : ports.trustedRoot?.(id);
          const operation = "read";
          proof = await resolveResource(target, resource.path, operation, {
            ...(ports.spawn && { spawn: ports.spawn }),
            signal: scope.signal,
            ...(boundary && { boundary }),
            ...(trustedRoot !== undefined && { trustedRoot }),
          });
          const identity = resourceFingerprint(proof);
          if (!identity || !permits(proof, operation)) throw new Error("SSH file read is unproven");
          routeFingerprint = JSON.stringify([target.fingerprint, proof.boundary, identity]);
        }
        if (final) {
          if (command.kind !== "checked") diagnostics = await prepareSshDiagnostics(target);
          if (target.refresh && !(await target.refresh())) throw new Error("SSH route changed");
        }
        if (!ports.session.current(scope)) throw new Error("SSH scope was revoked");
        const facts = routeFacts();
        if (resource && !permitted(facts)) throw new Error("SSH file read is not granted");
        const warning = agentSshWarning(prepared.plan, facts);
        const plan = snapshotPlan({
          ...prepared.plan,
          routeFingerprint,
          ...(prepared.plan.agentSshExec && {
            agentSshExec: warning === undefined ? {} : { warning },
          }),
          ...(command.kind === "text" && {
            delivery: ports.classifyOutput ? "agent" : "private",
          }),
          ...(resource && { effect: "read", action: { ...action, resources: [resource] } }),
        });
        if (!final) return { plan, facts, ...transport };

        retained = true;
        return {
          plan,
          facts,
          ...transport,
          local: {
            start(approved): Promise<Outcome> {
              if ((!diagnostics && command.kind !== "checked") || !samePlan(approved, plan)) {
                throw new Error("SSH executor requires the prepared plan");
              }
              if (scope.signal.revoked || !ports.session.current(scope)) {
                return Promise.resolve({ status: "notSent", reason: "CANCELLED" });
              }
              const currentFacts = routeFacts();
              if (
                (resource && !permitted(currentFacts)) ||
                evaluate(plan, currentFacts) === "deny"
              ) {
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
              const options = {
                ...(channel && { diagnostics: channel }),
                ...(ports.spawn && { spawn: ports.spawn }),
                ...(ports.classifyOutput && { classifyOutput: ports.classifyOutput }),
                ...(ports.classifyExit && { classifyExit: ports.classifyExit }),
                reportRefusal: (code: "HOST_KEY" | "AUTH") =>
                  ports.reportRefusal?.({ callId: plan.callId, code }),
              };
              const readOptions = { ...options, signal: scope.signal };
              const attempt =
                command.kind === "checked" && request.preparedCommand
                  ? startReadCommand(target, request.preparedCommand, options).then(
                      (result): Outcome => {
                        if (result.status === "notSent" || result.status === "unknown")
                          return result;
                        const reason =
                          result.code !== undefined && result.status === "error"
                            ? options.classifyExit?.(plan, result.code)
                            : undefined;
                        const root = request.preparedCommand!.input.command;
                        const publicMetadata =
                          root.kind === "utility" &&
                          !request.preparedCommand?.composition.composed &&
                          ["hostname", "df", "du", "ps"].includes(root.toolId);
                        const sources =
                          options.classifyOutput?.(plan, "stdout") ??
                          (publicMetadata ? ["public"] : ["private"]);
                        const stdoutClass = classify(sources);
                        const stderrClass = classify(
                          options.classifyOutput?.(plan, "stderr") ?? ["private"],
                        );
                        const classification = classify([stdoutClass, stderrClass]);
                        const stdout = result.stdout && {
                          value: result.stdout.value,
                          sources: request.diagnostic ? ["private" as const] : sources,
                        };
                        if (classification === "secret") return { status: "withheld" };
                        if (
                          root.kind === "pipeline" &&
                          !request.diagnostic &&
                          classification !== "public"
                        ) {
                          return {
                            status: "withheld",
                            operatorTable: {
                              columns: [
                                { id: 0, heading: "status" },
                                { id: 1, heading: "stdout" },
                                { id: 2, heading: "stderr" },
                              ],
                              rows: [
                                {
                                  id: 0,
                                  cells: [
                                    result.status,
                                    result.stdout?.value ?? "",
                                    result.stderr?.value ?? "",
                                  ].map((value) => ({ value, sources: ["private"] as const })),
                                },
                              ],
                            },
                          };
                        }
                        return { ...result, ...(stdout && { stdout }), ...(reason && { reason }) };
                      },
                    )
                  : proof
                    ? startResourceRead(target, proof, readOptions).then((result) =>
                        resourceOutcome(result, plan, options),
                      )
                    : startCommand(target, plan, options);
              const process = attempt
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

function resourceOutcome(
  result: Awaited<ReturnType<typeof startResourceRead>>,
  plan: Plan,
  options: CommandClassifiers & { reportRefusal(code: "HOST_KEY" | "AUTH"): void },
): Outcome {
  if (result.status === "refused") {
    try {
      options.reportRefusal(result.code);
    } catch {
      // Reporting cannot change the proven refusal.
    }
    return { status: "notSent" };
  }
  if (result.status === "notStarted") return { status: "notSent", reason: result.code };
  if (result.status === "unknown") return { status: "unknown", reason: result.reason };
  const reason = result.code === 0 ? undefined : options.classifyExit?.(plan, result.code);
  return {
    status: result.code === 0 ? "ok" : "error",
    code: result.code,
    ...(reason && { reason }),
    ...(result.truncated && { truncated: true }),
    ...(result.code === 0 && {
      stdout: {
        value: result.stdout,
        sources:
          plan.delivery === "agent"
            ? (options.classifyOutput?.(plan, "stdout") ?? ["private"])
            : ["private"],
      },
    }),
  };
}
