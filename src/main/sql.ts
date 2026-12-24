import { randomUUID } from "node:crypto";
import type { createConnections } from "../application/db/connections";
import type { createSqlQueries } from "../application/db/query";
import type { Session } from "../application/session";
import type { SqlSubmission } from "../contracts/database";

export function createSqlSubmission(
  session: Session,
  connections: ReturnType<typeof createConnections>,
  queries: ReturnType<typeof createSqlQueries>,
) {
  return async function submitSql(chatId: string, input: SqlSubmission, current: () => boolean) {
    const scope = session.scope(chatId);
    if (!current()) throw new Error("DENIED");
    connections.driver(scope, input.connectionId);
    const callId = randomUUID();
    const published = Promise.withResolvers<void>();
    const execution = queries
      .submitSql(
        scope,
        {
          chatId,
          sessionId: scope.sessionId,
          callId,
          profileId: "desktop",
          dialogId: chatId,
          turnId: callId,
        },
        { ...input, delivery: "private" },
        {
          onPublished: published.resolve,
          guard: {
            current,
            subscribe: (cancel) =>
              session.onChange(() => {
                if (!current()) cancel();
              }),
          },
        },
      )
      .then(() => {
        throw new Error("SQL proposal unavailable");
      });
    await Promise.race([published.promise, execution]);
  };
}
