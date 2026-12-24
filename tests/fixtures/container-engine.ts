import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import type { ContainerInstance } from "../../src/domain/container";
import { createContainerEngine as remoteEngine } from "../../src/host/ssh/container-command";
import type { PinnedTarget } from "../../src/host/ssh/target";

export const nginx: ContainerInstance = {
  id: "1".repeat(64),
  name: "nginx",
  project: "shop",
  service: "nginx",
};

export function privateContainerLog(serverId: string, read = 1): string {
  return `fixture private logs ${serverId} #${read}
<img src="https://fixture.invalid/${serverId}" onerror="window.fixtureExecuted=true">`;
}

export function createContainerEngine() {
  const commands: { serverId: string; text: string }[] = [];
  const instances = new Map<string, ContainerInstance>(
    ["stage", "prod"].map((id) => [JSON.stringify([id, nginx.name]), nginx]),
  );
  const fingerprints = new Map<string, string>();
  const restarts: string[] = [];
  const reads: string[] = [];
  const readsByServer = new Map<string, number>();
  const bad = new Set<string>();
  const executable = "/usr/bin/docker --host=unix:///var/run/docker.sock container";
  const engine = remoteEngine(
    (_scope, id) => {
      const target: PinnedTarget = {
        id,
        alias: id,
        hostname: `${id}.invalid`,
        user: "tester",
        port: 22,
        hostKeyAlias: id,
        identityFiles: [],
        knownHostsFile: "/dev/null",
        sshPath: "/never-spawn-ssh",
        args: ["-T"],
        env: {},
        fingerprint: fingerprints.get(id) ?? `fixture:${id}`,
        release: () => Promise.resolve(),
      };
      return Promise.resolve(target);
    },
    (_file, args) => {
      const serverId = args.at(-2) ?? "";
      const text = args.at(-1) ?? "";
      commands.push({ serverId, text });
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = Object.assign(new ChildProcess(), { stdout, stderr, pid: 1 });
      child.kill = () => true;
      let code = 127;
      let output = "";
      const operand = text.split(" -- ").at(-1);
      if (text.startsWith(`${executable} inspect --format '`)) {
        const instance = instances.get(JSON.stringify([serverId, operand]));
        if (instance) {
          const { id, name, project, service } = instance;
          output = bad.has(serverId)
            ? "invalid metadata"
            : [id, `/${name}`, project, service].map((value) => JSON.stringify(value)).join("\t");
          code = 0;
        }
      } else if (
        [...instances].some(
          ([key, instance]) =>
            key === JSON.stringify([serverId, instance.name]) && instance.id === operand,
        ) &&
        operand
      ) {
        if (text === `${executable} logs --since=2m --tail=50 -- ${operand}`) {
          reads.push(operand);
          const read = (readsByServer.get(serverId) ?? 0) + 1;
          readsByServer.set(serverId, read);
          output = privateContainerLog(serverId, read);
          code = 0;
        } else if (text === `${executable} restart -- ${operand}`) {
          restarts.push(operand);
          output = operand;
          code = 0;
        }
      }
      queueMicrotask(() => {
        stdout.end(output);
        stderr.end();
        child.emit("exit", code, null);
        child.emit("close", code, null);
      });
      return child;
    },
  );
  return {
    engine,
    commands,
    reads,
    restarts,
    bad,
    fingerprints,
    put(this: void, serverId: string, instance: ContainerInstance) {
      instances.set(JSON.stringify([serverId, instance.name]), instance);
    },
  };
}
