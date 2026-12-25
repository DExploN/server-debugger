import { samePlan, snapshotPlan } from "../../application/approval";
import type { Outcome } from "../../application/audit-types";
import { createContainers, type ContainerEngine } from "../../application/containers";
import { catId, lsId } from "../../application/plugins/catalog";
import { createToolPreparation } from "../../application/plugins/invoke";
import type { ExecutionPorts } from "../../application/ports";
import type { Scope, Session } from "../../application/session";
import { parseTargets } from "../../application/targets";
import { containerRestartId, nginxLogsId } from "../../domain/container";
import {
  isCatTemplate,
  isHostnameTemplate,
  isListTemplate,
  readPageParameters,
} from "../../domain/action";
import type { Plan } from "../../domain/action";
import { evaluate } from "../../domain/policy";
import { pipelinePath } from "../../domain/pipeline";
import { permits } from "../../domain/resource";
import type { ResourceBoundary, ResourceProof } from "../../domain/resource";
import { prepareSshDiagnostics, type openSsh } from "./client";
import { startCommand } from "./command";
import {
  pipelineReadCommand,
  pipelineWriteCommand,
  quoteWord,
  resolveResource,
  resourceFingerprint,
  startResourcePage,
  startResourceRead,
} from "./resource";
import { createTargetResolver } from "./target";
import { createResourcePages } from "./pages";

type SshPorts = Parameters<typeof createTargetResolver>[0] & {
  readonly session: Pick<Session, "current" | "snapshot" | "own" | "containerDecisions">;
  readonly catalog: Parameters<typeof createToolPreparation>[0];
  readonly facts: Parameters<typeof createToolPreparation>[1]["facts"];

  readonly spawn?: Parameters<typeof openSsh>[3];
  readBoundary?(id: string, path: string): ResourceBoundary | undefined;
  trustedRoot?(id: string): string | undefined;
  pipelineWriteDirectory?(id: string): string | undefined;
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
  const pages = createResourcePages();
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
      let pipeline: NonNullable<Parameters<typeof startCommand>[2]>["pipeline"];
      if (
        action.containerId !== undefined &&
        command.kind === "template" &&
        command.template.utilityId === nginxLogsId
      )
        return prepared;
      let path: string | undefined;
      let page: ReturnType<typeof pages.open> | undefined;
      let directory = false;
      if (command.kind === "pipeline") {
        if (!allowText) throw new Error("Unsupported SSH action");
        if (!id || evaluate(prepared.plan, prepared.facts) === "deny") return prepared;
        const [source, ...filters] = command.stages;
        if (source?.toolId !== "cat") throw new Error("Invalid pipeline source");
        const boundary = ports.readBoundary?.(id, source.path);
        const read = pipelineReadCommand(
          id,
          source.path,
          boundary,
          boundary ? undefined : ports.trustedRoot?.(id),
        );
        if (!read) throw new Error("Pipeline source is outside its boundary");
        const commands = [read];
        const names: string[] = [source.toolId];
        for (const stage of filters) {
          switch (stage.toolId) {
            case "grep":
              commands.push(`exec /usr/bin/grep -aF -- ${quoteWord(stage.pattern)}`);
              break;
            case "tail":
              commands.push(`exec /usr/bin/tail -n ${stage.lines}`);
              break;
            default:
              throw new Error("Invalid pipeline stage");
          }
          names.push(stage.toolId);
        }
        if (action.redirect) {
          const directory = ports.pipelineWriteDirectory?.(id);
          const destination = action.redirect.destination;
          const write =
            pipelinePath(directory) &&
            destination &&
            pipelineWriteCommand(
              directory,
              destination.path,
              action.redirect.mode === ">" ? "replace" : "append",
            );
          if (!write) throw new Error("Pipeline destination is outside its boundary");
          commands.push(write);
          names.push(action.redirect.mode);
        }
        pipeline = { commands, names };
      } else if (command.kind === "text") {
        if (!allowText) throw new Error("Unsupported SSH action");
        if (textCat.test(command.text) && !literalEcho.test(command.text)) {
          path = manualCat.exec(command.text)?.[1];
          if (!path || command.stdin !== undefined) throw new Error("Unsupported cat command");
        }
      } else if (
        allowText &&
        ((command.template.utilityId === catId && isCatTemplate(command.template)) ||
          (command.template.utilityId === lsId && isListTemplate(command.template)))
      ) {
        directory = command.template.utilityId === lsId;
        const selection = readPageParameters(command.parameters, directory);
        if (!selection) throw new Error("Invalid file selection");
        path = selection.path;
        if (request.diagnostic) {
          const revision = ports.catalog.describe(scope, command.template.utilityId)?.revision;
          if (!revision) throw new Error("Unavailable file utility");
          page = pages.open(scope, selection, revision, directory);
        } else if (directory || Object.keys(command.parameters).length > 1) {
          throw new Error("File pages require a diagnostic recipient");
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
        let routeFingerprint = pipeline
          ? JSON.stringify([target.fingerprint, pipeline.commands])
          : target.fingerprint;
        if (resource) {
          if (!permitted(ports.facts(scope))) throw new Error("SSH file read is not granted");
          const trustedRoot = boundary ? undefined : ports.trustedRoot?.(id);
          const operation = directory ? "list" : "read";
          proof = await resolveResource(target, resource.path, operation, {
            ...(ports.spawn && { spawn: ports.spawn }),
            signal: scope.signal,
            ...(boundary && { boundary }),
            ...(trustedRoot !== undefined && { trustedRoot }),
          });
          const identity = resourceFingerprint(proof);
          if (!identity || !permits(proof, operation)) throw new Error("SSH file read is unproven");
          routeFingerprint = JSON.stringify([target.fingerprint, proof.boundary, identity]);
          page?.checkRoute(routeFingerprint);
        }
        const plan = snapshotPlan({
          ...prepared.plan,
          routeFingerprint,
          ...(command.kind === "text" && {
            delivery: ports.classifyOutput ? "agent" : "private",
          }),
          ...(resource && { effect: "read", action: { ...action, resources: [resource] } }),
        });
        if (final) {
          diagnostics = await prepareSshDiagnostics();
          if (target.refresh && !(await target.refresh())) throw new Error("SSH route changed");
        }
        if (!ports.session.current(scope)) throw new Error("SSH scope was revoked");
        const facts = routeFacts();
        if (resource && !permitted(facts)) throw new Error("SSH file read is not granted");
        if (!final) return { plan, facts, ...transport };

        retained = true;
        return {
          plan,
          facts,
          ...transport,
          local: {
            start(approved): Promise<Outcome> {
              if (!diagnostics || !samePlan(approved, plan)) {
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
                diagnostics: channel,
                ...(pipeline && { pipeline }),
                ...(ports.spawn && { spawn: ports.spawn }),
                ...(ports.classifyOutput && { classifyOutput: ports.classifyOutput }),
                ...(ports.classifyExit && { classifyExit: ports.classifyExit }),
                reportRefusal: (code: "HOST_KEY" | "AUTH") =>
                  ports.reportRefusal?.({ callId: plan.callId, code }),
              };
              const readOptions = { ...options, signal: scope.signal };
              const attempt =
                proof && page
                  ? startResourcePage(target, proof, page.args, readOptions).then(
                      (result) =>
                        page.outcome(
                          result,
                          routeFingerprint,
                          options.classifyOutput?.(plan, "stdout") ?? ["private"],
                        ) ?? resourceOutcome(result, plan, options),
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
