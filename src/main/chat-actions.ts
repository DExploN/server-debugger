import type { AuditEntry } from "../contracts/audit";
import type { ChatAction, ContainerLogView, SessionView } from "../contracts/session";

export function chatActions(
  entries: readonly AuditEntry[],
  chats: SessionView["chats"],
  readLog?: (chatId: string, seq: number) => ContainerLogView | undefined,
): readonly ChatAction[] {
  const selected = new Map(chats.map(({ id, serverIds }) => [id, serverIds]));
  return entries
    .filter(({ chatId, target }) => selected.get(chatId)?.includes(target))
    .slice(-64)
    .map(
      ({ seq, chatId, target, type, status, completedAt, stdout, stderr, error, truncated }) => ({
        seq,
        chatId,
        serverId: target,
        kind: type,
        status,
        at: completedAt,
        stdout: stdout ?? "",
        stderr: stderr ?? "",
        error: error ?? "",
        truncated,
        ...(readLog?.(chatId, seq) && { containerLog: true as const }),
      }),
    );
}
