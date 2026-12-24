import type { createConnections, DbConnection, DbTarget } from "../../application/db/connections";
import { dbError, type DbDriver } from "../../application/db/driver";
import type { Session } from "../../application/session";
import { isDbLogin, type DbEngine, type DbLogin } from "../../contracts/database";

type Credentials = Pick<DbLogin, "username" | "password">;
export type DriverFactory = (connection: DbConnection, credentials: Credentials) => DbDriver;

export function createDbLogin({
  session,
  targets,
  connections,
  drivers,
}: {
  session: Pick<Session, "snapshot" | "scope"> & Partial<Pick<Session, "invalidate">>;
  targets: readonly DbTarget[];
  connections: Pick<ReturnType<typeof createConnections>, "connect">;
  drivers: Readonly<Partial<Record<DbEngine, DriverFactory>>>;
}) {
  const registry = targets.map((target) => Object.freeze({ ...target }));
  return async function connectDb(input: DbLogin, authorized = () => true) {
    if (!authorized() || !isDbLogin(input)) throw new Error("DENIED");
    const { chatId, serverId, engine, database, username, password } = input;
    const chat = session.snapshot().chats.find(({ id }) => id === chatId);
    const matches = registry.filter(
      (entry) =>
        entry.serverId === serverId && entry.engine === engine && entry.database === database,
    );
    const [target] = matches;
    const factory = drivers[engine];
    if (!chat?.serverIds.includes(serverId) || matches.length !== 1 || !target || !factory) {
      throw new Error("DENIED");
    }

    try {
      const id = await connections.connect(
        session.scope(chatId),
        target,
        (connection) => {
          const driver = factory(connection, { username, password });
          // Even a driver which echoes its login in a result cannot publish that value.
          const containsCredential = (value: string) =>
            value.includes(password) || value.includes(username);
          return {
            async execute(sql, limits) {
              const result = await driver.execute(sql, limits);
              return {
                columns: result.columns.map(({ id, heading }) => ({
                  id,
                  heading: containsCredential(heading) ? "" : heading,
                })),
                rows: result.rows.map(({ id, cells }) => ({
                  id,
                  cells: cells.map(({ value, sources }) =>
                    containsCredential(value)
                      ? { value: "", sources: ["secret"] as const }
                      : { value, sources },
                  ),
                })),
                ...(result.truncated && { truncated: true }),
              };
            },
            async close() {
              await driver.close?.();
            },
          };
        },
        authorized,
      );
      session.invalidate?.();
      return id;
    } catch (error) {
      throw new Error(dbError(error, "TUNNEL"));
    }
  };
}
