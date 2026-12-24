import type { Action, Plan, Template } from "./action";

export const nginxLogsId = "nginx-logs";
export const containerRestartId = "container-restart";
export const dockerExecutable = "/usr/bin/docker";
export const nginxLogArgs = ["logs", "--since=2m", "--tail=50"] as const;

export type ContainerOp = { readonly kind: "logs" } | { readonly kind: "restart" };

export function containerCommandText(id: string, op: ContainerOp): string {
  if (!isContainerId(id) || !isContainerOp(op)) throw new Error("Invalid container command");
  const args = op.kind === "logs" ? nginxLogArgs.join(" ") : "restart";
  return `${dockerExecutable} --host=unix:///var/run/docker.sock container ${args} -- ${id}`;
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

export function isContainerName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}(?![\s\S])/.test(value);
}

export function isContainerOp(value: unknown): value is ContainerOp {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.ownKeys(value).length === 1 &&
    Object.hasOwn(value, "kind") &&
    "kind" in value &&
    (value.kind === "logs" || value.kind === "restart")
  );
}

export function isNginxLogsTemplate(template: Pick<Template, "executable" | "args">): boolean {
  return (
    template.executable === dockerExecutable &&
    template.args.length === nginxLogArgs.length &&
    nginxLogArgs.every((arg, index) => template.args[index] === arg)
  );
}

export function containerTemplate(op: ContainerOp): Template {
  return op.kind === "logs"
    ? {
        utilityId: nginxLogsId,
        executable: dockerExecutable,
        description:
          "Прочитать до 50 строк журнала за последние две минуты у выбранного контейнера shop/nginx",
        args: nginxLogArgs,
        effect: "read",
      }
    : {
        utilityId: containerRestartId,
        executable: dockerExecutable,
        description: "Перезапустить выбранный экземпляр контейнера",
        args: ["restart"],
        effect: "write",
      };
}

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
  if (template.utilityId === nginxLogsId && effect === "read" && isNginxLogsTemplate(template)) {
    return { kind: "logs" };
  }
  if (
    template.utilityId === containerRestartId &&
    effect === "write" &&
    template.executable === dockerExecutable &&
    template.args.length === 1 &&
    template.args[0] === "restart"
  )
    return { kind: "restart" };
}
