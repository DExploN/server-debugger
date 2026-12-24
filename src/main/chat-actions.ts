import type { AuditEntry } from "../contracts/audit";
import type { ChatAction, SessionView } from "../contracts/session";

export function chatActions(
  entries: readonly AuditEntry[],
  chats: SessionView["chats"],
  hasLog?: (chatId: string, seq: number) => boolean,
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
        ...(hasLog?.(chatId, seq) && { containerLog: true as const }),
      }),
    );
}
