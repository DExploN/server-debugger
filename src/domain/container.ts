import type { Action, Plan, Template } from "./action";

export const containerRestartId = "container-restart";
export const dockerExecutable = "/usr/bin/docker";

export type ContainerOp = { readonly kind: "restart" };

export function containerCommandText(id: string, op: ContainerOp): string {
  if (!isContainerId(id) || !isContainerOp(op)) throw new Error("Invalid container command");
  return `${dockerExecutable} --host=unix:///var/run/docker.sock container restart -- ${id}`;
}

export interface ContainerInstance {
  readonly id: string;
  readonly name: string;
  readonly project: string | null;
  readonly service: string | null;
}

export function isContainerId(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]+$/.test(value);
}

export const containerNamePattern = "^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}(?![\\s\\S])";
const containerName = new RegExp(containerNamePattern);

export function isContainerName(value: unknown): value is string {
  return typeof value === "string" && containerName.test(value);
}

export function isContainerOp(value: unknown): value is ContainerOp {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.ownKeys(value).length === 1 &&
    Object.hasOwn(value, "kind") &&
    "kind" in value &&
    value.kind === "restart"
  );
}

export const containerRestartTemplate = {
  utilityId: containerRestartId,
  executable: dockerExecutable,
  description: "Перезапустить выбранный экземпляр контейнера",
  args: ["restart"],
  effect: "write",
} as const satisfies Template;

export function containerOperation(
  action: Extract<Action, { kind: "ssh" }>,
  effect: Plan["effect"],
): ContainerOp | undefined {
  const { command } = action;
  if (
    command.kind !== "template" ||
    !isContainerId(action.containerId) ||
    action.targetIds.length !== 1 ||
    action.resources.length !== 0 ||
    action.redirect !== undefined ||
    Reflect.ownKeys(command.parameters).length !== 0 ||
    effect !== command.template.effect
  )
    return undefined;

  const { template } = command;
  if (
    template.utilityId === containerRestartId &&
    effect === "write" &&
    template.executable === dockerExecutable &&
    template.args.length === 1 &&
    template.args[0] === "restart"
  )
    return { kind: "restart" };
}
