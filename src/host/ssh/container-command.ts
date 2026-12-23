import type { ContainerEngine, ContainerRef } from "../../application/containers";
import type { Scope } from "../../application/session";
import {
  dockerExecutable,
  isContainerId,
  isContainerName,
  isContainerOp,
  nginxLogArgs,
} from "../../domain/container";
import type { ContainerInstance, ContainerOp } from "../../domain/container";
import { openSsh, prepareSshDiagnostics } from "./client";
import type { SshResult } from "./client";
import type { PinnedTarget } from "./target";

const docker = `${dockerExecutable} --host=unix:///var/run/docker.sock container`;
const fields = [
  "{{json .Id}}",
  "{{json .Name}}",
  '{{json (index .Config.Labels "com.docker.compose.project")}}',
  '{{json (index .Config.Labels "com.docker.compose.service")}}',
];

export function containerCommand(ref: ContainerRef, op: ContainerOp): string {
  if (!isContainerId(ref.id) || !isContainerOp(op)) throw new Error("Invalid container command");
  if (op.kind === "logs") {
    if (ref.project !== "shop" || ref.service !== "nginx") {
      throw new Error("Container is outside the requested Compose service");
    }
    return `${docker} ${nginxLogArgs.join(" ")} -- ${ref.id}`;
  }
  return `${docker} restart -- ${ref.id}`;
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
  spawn: NonNullable<Parameters<typeof openSsh>[3]>,
): ContainerEngine {
  if (typeof spawn !== "function") throw new Error("Exact-ID container transport is required");
  return async (scope, serverId) => {
    const target = await resolveTarget(scope, serverId);
    return {
      fingerprint: target.nodeFingerprint ?? target.fingerprint,
      release: () => target.release(),
      async inspect(name) {
        if (!isContainerName(name)) throw new Error("Invalid container name");
        const text = `${docker} inspect --format '${fields.join("\t")}' -- ${name}`;
        const diagnostics = await prepareSshDiagnostics();
        const result = await openSsh(target, text, diagnostics, spawn, scope.signal);
        return parseMetadata(result, name);
      },
      async prepare(ref, op) {
        if (ref.serverId !== target.id)
          throw new Error("Container server does not match the route");
        const text = containerCommand(ref, op);
        let diagnostics: Awaited<ReturnType<typeof prepareSshDiagnostics>> | undefined =
          await prepareSshDiagnostics();
        return {
          async start() {
            const channel = diagnostics;
            if (!channel || scope.signal.revoked) return { status: "notSent" };
            diagnostics = undefined;
            const result = await openSsh(target, text, channel, spawn, scope.signal);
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
