import { samePlan, snapshotPlan } from "../../application/approval";
import type { Outcome } from "../../application/audit-types";
import { createContainers, type ContainerEngine } from "../../application/containers";
import { createToolPreparation } from "../../application/plugins/invoke";
import type { ExecutionPorts } from "../../application/ports";
import type { Scope, Session } from "../../application/session";
import { parseTargets } from "../../application/targets";
import { containerRestartId } from "../../domain/container";
import { isHostnameTemplate } from "../../domain/action";
import { commandMatches } from "../../domain/command-filter";
import { classify } from "../../domain/disclosure";
import { agentSshWarning, evaluate, explicitSudoGroups } from "../../domain/policy";
import { prepareSshDiagnostics, type SshSpawn } from "./client";
import { checkedCommand } from "./checked-command";
import { remoteCommand, startCommand, startReadCommand } from "./command";
import { createTargetResolver } from "./target";

type SshPorts = Parameters<typeof createTargetResolver>[0] & {
  readonly session: Pick<
    Session,
    | "current"
    | "snapshot"
    | "own"
    | "containerDecisions"
    | "terminal"
    | "sudoEnabled"
    | "sudoRevision"
  >;
  readonly catalog: Parameters<typeof createToolPreparation>[0];
  readonly facts: Parameters<typeof createToolPreparation>[1]["facts"];

  readonly spawn?: SshSpawn;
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
const literalEcho = /^[ \t]*echo(?:[ \t]+[\w./+-]+)+[ \t]*(?![\s\S])/;

export function createSshCommands(
  ports: SshPorts &
    CommandClassifiers & {
      readonly session: Session;
      readonly containerEngine?: ContainerEngine;
    },
) {
  const containers =
    ports.profile &&
    ports.containerEngine &&
    createContainers({
      session: ports.session,
      targets: ports.profile.targets,
      engine: ports.containerEngine,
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
  const walks = new Set<string>();
  const prepare = createToolPreparation(ports.catalog, {
    resolveTarget(alias) {
      if (targets) return targets.find((target) => target.alias === alias);
      const imported = ports.system?.aliases.snapshot();
      return imported?.status === "ready"
        ? imported.targets.find((target) => target.alias === alias)
        : undefined;
    },
    facts: ports.facts,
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
          throw new Error("SSH text cat requires a file boundary the transport cannot prove");
        }
      } else if (!isHostnameTemplate(command.template)) {
        throw new Error("Unsupported SSH action");
      }

      if (!id) return prepared;

      if (
        scope.signal.revoked ||
        !ports.session.current(scope) ||
        !prepared.facts.targetIds.has(id) ||
        !prepared.facts.grants.serverIds.has(id)
      )
        throw new Error("SSH target is not granted");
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
        if (final) {
          if (command.kind !== "checked") diagnostics = await prepareSshDiagnostics();
          if (target.refresh && !(await target.refresh())) throw new Error("SSH route changed");
        }
        if (!ports.session.current(scope)) throw new Error("SSH scope was revoked");
        const facts = routeFacts();
        const warning = agentSshWarning(prepared.plan, facts);
        const text = request.preparedCommand
          ? checkedCommand(request.preparedCommand)
          : remoteCommand(target, prepared.plan)?.text;
        if (text === undefined) throw new Error("Unsupported SSH command");
        const sudo = prepared.plan.agentSshExec
          ? explicitSudoGroups(text).map((group) => ({
              group,
              enabled: ports.session.sudoEnabled(id, group),
              revision: ports.session.sudoRevision(id, group),
            }))
          : [];
        const sudoCurrent = () =>
          sudo.every(({ group, revision }) => ports.session.sudoRevision(id, group) === revision);
        const plan = snapshotPlan({
          ...prepared.plan,
          sshCommand: { text, matches: commandMatches(text) },
          routeFingerprint: target.fingerprint,
          ...(prepared.plan.agentSshExec && {
            agentSshExec: {
              ...(warning !== undefined && { warning }),
              ...(sudo.length && { sudo }),
            },
          }),
          ...(command.kind === "text" && {
            delivery: ports.classifyOutput ? "agent" : "private",
          }),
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
              if (evaluate(plan, currentFacts) === "deny") {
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
                approvedText: text,
                current: () =>
                  ports.session.current(scope) &&
                  sudoCurrent() &&
                  (request.guard?.current() ?? true) &&
                  evaluate(plan, routeFacts()) !== "deny",
                ...(channel && { diagnostics: channel }),
                ...(ports.spawn && { spawn: ports.spawn }),
                ...(ports.classifyOutput && { classifyOutput: ports.classifyOutput }),
                ...(ports.classifyExit && { classifyExit: ports.classifyExit }),
                reserveWalk() {
                  const endpoint = JSON.stringify([target.hostname, target.port]);
                  if (walks.has(endpoint)) return;
                  walks.add(endpoint);
                  return () => {
                    walks.delete(endpoint);
                  };
                },
                reportRefusal: (code: "HOST_KEY" | "AUTH") =>
                  ports.reportRefusal?.({ callId: plan.callId, code }),
              };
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
                        if (classification === "secret" && !request.diagnostic)
                          return { status: "withheld" };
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
