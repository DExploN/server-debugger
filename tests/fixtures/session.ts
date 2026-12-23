import type { ChatId, Session, Target } from "../../src/application/session";

export const prod = { id: "prod", alias: "test-prod" } satisfies Target;
export const stage = { id: "stage", alias: "test-stage" } satisfies Target;
export const targets = [prod, stage] as const;

// Accept either a synchronous rejection or an ignored command. Tests check the resulting state.
export function submitInvalidCommand(command: () => void) {
  try {
    command();
  } catch {
    return;
  }
}

export function pendingRequest(
  session: Session,
  chatId: ChatId,
  serverId: string,
  containerId: string,
) {
  const published = Promise.withResolvers<string>();
  const read = () => {
    const request = session
      .snapshot()
      .chats.find((chat) => chat.id === chatId)
      ?.containerRequests.find(
        (item) => item.serverId === serverId && item.containerId === containerId,
      );
    if (request) published.resolve(request.requestId);
  };
  const unsubscribe = session.onChange(read);
  read();
  return published.promise.finally(unsubscribe);
}
