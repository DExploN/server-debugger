import type { ContainerEngine, ContainerRef } from "../../application/containers";
import type { Scope } from "../../application/session";
import {
  containerCommandText,
  dockerExecutable,
  isContainerId,
  isContainerName,
} from "../../domain/container";
import type { ContainerInstance, ContainerOp } from "../../domain/container";
import { openSsh, prepareSshDiagnostics } from "./client";
import type { SshResult, SshSpawn } from "./client";
import type { PinnedTarget } from "./target";

const docker = `${dockerExecutable} --host=unix:///var/run/docker.sock container`;
const fields = [
  "{{json .Id}}",
  "{{json .Name}}",
  '{{json (index .Config.Labels "com.docker.compose.project")}}',
  '{{json (index .Config.Labels "com.docker.compose.service")}}',
];

export function containerCommand(ref: ContainerRef, op: ContainerOp): string {
  if (op.kind === "logs" && (ref.project !== "shop" || ref.service !== "nginx")) {
    throw new Error("Container is outside the requested Compose service");
  }
  return containerCommandText(ref.id, op);
}

function parseMetadata(result: SshResult, name: string): ContainerInstance {
  if (result.status !== "exited" || result.code !== 0 || result.truncated) {
    throw new Error("Container metadata is unavailable");
  }
  const columns = result.stdout.trimEnd().split("\t");
  if (columns.length !== fields.length) throw new Error("Invalid container metadata");
  const [id, reportedName, project, service] = columns.map((value): unknown => JSON.parse(value));
  if (
    !isContainerId(id) ||
    reportedName !== `/${name}` ||
    !(project === null || typeof project === "string") ||
    !(service === null || typeof service === "string")
  )
    throw new Error("Invalid container metadata");
  return { id, name, project, service };
}

type ResolveTarget = (scope: Scope, serverId: string) => Promise<PinnedTarget>;

/** The injected transport must guarantee exact-ID dispatch for effect commands. */
export function createContainerEngine(
  resolveTarget: ResolveTarget,
  spawn: SshSpawn,
): ContainerEngine {
  if (typeof spawn !== "function") throw new Error("Exact-ID container transport is required");
  return async (scope, serverId, terminal) => {
    const target = await resolveTarget(scope, serverId);
    const observation = terminal ? { terminal } : {};
    return {
      fingerprint: target.nodeFingerprint ?? target.fingerprint,
      release: () => target.release(),
      async inspect(name) {
        if (!isContainerName(name)) throw new Error("Invalid container name");
        const request = Object.freeze({
          target,
          ...observation,
          command: `${docker} inspect --format '${fields.join("\t")}' -- ${name}`,
        });
        const diagnostics = await prepareSshDiagnostics(target);
        const result = await openSsh(request, diagnostics, spawn, scope.signal);
        return parseMetadata(result, name);
      },
      async prepare(ref, op) {
        if (ref.serverId !== target.id)
          throw new Error("Container server does not match the route");
        const request = Object.freeze({
          target,
          ...observation,
          command: containerCommand(ref, op),
        });
        let diagnostics: Awaited<ReturnType<typeof prepareSshDiagnostics>> | undefined =
          await prepareSshDiagnostics(target);
        return {
          async start() {
            const channel = diagnostics;
            if (!channel || scope.signal.revoked) return { status: "notSent" };
            diagnostics = undefined;
            const result = await openSsh(request, channel, spawn, scope.signal);
            switch (result.status) {
              case "refused":
                return { status: "notSent" };
              case "notStarted":
                return { status: "notSent", reason: result.code };
              case "unknown":
                return { status: "unknown", reason: result.reason };
              case "exited":
                return {
                  status: result.code === 0 ? "ok" : "error",
                  code: result.code,
                  ...(result.truncated && { truncated: true }),
                  stdout: { value: result.stdout, sources: ["private"] },
                  stderr: { value: result.stderr, sources: ["private"] },
                };
            }
          },
          async release() {
            const channel = diagnostics;
            diagnostics = undefined;
            await channel?.close();
          },
        };
      },
    };
  };
}
