import type { AgentMessage } from "../../src/contracts/agent";
import type { Scope } from "../../src/application/session";
import type { desktopStudio } from "./desktop-studio";
import type { desktopApproval } from "./desktop-approval";
import { targets } from "./session";

export const inspectBoth = "Проверь nginx на обоих серверах";
export const restartStage = "Перезапусти nginx на stage-web";
export const editHostname = "Выполни hostname на prod-web";
export const offerComparison = "Сравни конфиги nginx";
export const findNginx = "Найди текущую редакцию Журнала nginx";

export async function operatorTurn(
  approval: Awaited<ReturnType<typeof desktopApproval>>,
  studio: Awaited<ReturnType<typeof desktopStudio>>,
  scope: Scope,
  turnId: string,
  text: string,
): Promise<AgentMessage[]> {
  const user = { id: `${turnId}-user`, role: "user", text, complete: true } as const;
  if (text === findNginx) {
    const tool = studio.controls.search(scope.chatId, "").find(({ id }) => id === "nginx-logs");
    if (!tool) throw new Error("Missing diagnostic catalog entry");
    return [
      user,
      {
        id: `${turnId}-tool`,
        role: "assistant",
        text: `${tool.name} · ${tool.revision}`,
        complete: true,
      },
    ];
  }
  const steps =
    text === inspectBoth
      ? targets
      : text === restartStage
        ? [targets[1]]
        : text === editHostname
          ? [targets[0]]
          : [];
  if (text === offerComparison) {
    await approval.comparison.controls.offer(scope.chatId, turnId);
    return [user];
  }
  const replies: AgentMessage[] = [];
  for (const target of steps) {
    const id = `${text === restartStage ? "restart" : text === editHostname ? "text" : "logs"}-${turnId}-${target.id}`;
    const result = await approval.controls.run(
      scope.chatId,
      id,
      text === editHostname ? "hostname" : undefined,
      undefined,
      target.id,
      turnId,
    );
    replies.push({
      id,
      role: "assistant",
      text: `${target.alias} · ${result === "ok" ? (text === inspectBoth ? "Журнал nginx прочитан" : "Команда выполнена") : result === "denied" ? "Доступ отклонён" : "Операция завершилась с ошибкой"}`,
      complete: true,
    });
  }
  return [user, ...replies];
}
