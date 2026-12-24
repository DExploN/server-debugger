import type { Scope, Session } from "../application/session";
import type { ContainerLogView } from "../contracts/session";

export function createContainerLogs(session: Session) {
  const logs = new Map<
    number,
    {
      scope: Scope;
      output: ContainerLogView;
      unsubscribe(): void;
    }
  >();

  return {
    publish(this: void, scope: Scope, seq: number, output: ContainerLogView) {
      if (!session.current(scope) || logs.has(seq)) return;
      const oldest = logs.keys().next().value;
      if (logs.size === 64 && oldest !== undefined) {
        logs.get(oldest)?.unsubscribe();
        logs.delete(oldest);
      }
      const unsubscribe = scope.signal.subscribe(() => logs.delete(seq));
      logs.set(seq, { scope, output, unsubscribe });
      session.invalidate();
    },
    read(this: void, chatId: string, seq: number): ContainerLogView | undefined {
      const entry = logs.get(seq);
      if (entry?.scope.chatId === chatId && session.current(entry.scope)) return entry.output;
    },
  };
}
