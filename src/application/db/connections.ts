import type {
  ConnectionId,
  DbConnectionView,
  DbDestination,
  DbEngine,
} from "../../contracts/database";
import type { DbDriver } from "./driver";
import type { Scope, Session } from "../session";

export interface DbTarget extends DbDestination {
  readonly serverId: string;
  readonly engine: DbEngine;
  readonly mysqlServerPublicKey?: string;
}

export interface Tunnel {
  readonly endpoint: { readonly host: "127.0.0.1"; readonly port: number };
  readonly closed: boolean;
  close(): Promise<void>;
}

export type { ConnectionId } from "../../contracts/database";

export interface DbConnection {
  readonly id: ConnectionId;
  readonly target: DbTarget;
  readonly endpoint: Tunnel["endpoint"];
}

export function createConnections(
  session: Pick<Session, "current" | "own">,
  openTunnel: (scope: Scope, target: DbTarget) => Promise<Tunnel>,
) {
  const active = new Map<
    ConnectionId,
    { scope: Scope; tunnel: Tunnel; connection: DbConnection; driver?: DbDriver }
  >();
  let nextId = 0;
  const denied = () => Object.assign(new Error("DENIED"), { code: "DENIED" });

  function lookup(scope: Scope, id: ConnectionId) {
    const entry = active.get(id);
    if (!entry || entry.scope !== scope || !session.current(scope)) throw denied();
    return entry;
  }

  return {
    views(chatId: string): readonly DbConnectionView[] {
      return Array.from(active.values()).flatMap(({ scope, connection, tunnel }) => {
        const {
          id,
          target: { serverId, engine, database },
        } = connection;
        return scope.chatId === chatId && session.current(scope) && !tunnel.closed
          ? [{ id, serverId, engine, database }]
          : [];
      });
    },
    async connect(
      scope: Scope,
      target: DbTarget,
      attach?: (connection: DbConnection) => DbDriver,
      authorized = () => true,
    ): Promise<ConnectionId> {
      if (!session.current(scope) || !authorized()) throw denied();
      const destination = Object.freeze({ ...target });
      const id = `db:${++nextId}`;
      const opening = Promise.resolve().then(() => {
        if (!session.current(scope) || !authorized()) throw denied();
        return openTunnel(scope, destination);
      });
      let driver: DbDriver | undefined;
      let closing: Promise<void> | undefined;
      function close() {
        active.delete(id);
        return (closing ??= opening.then(
          async (tunnel) => {
            const closingDriver = driver;
            driver = undefined;
            const outcomes = await Promise.allSettled([
              Promise.resolve().then(() => tunnel.close()),
              Promise.resolve().then(() => closingDriver?.close?.()),
            ]);
            if (outcomes.some(({ status }) => status === "rejected")) throw new Error("TUNNEL");
          },
          () => {},
        ));
      }
      const disown = session.own(scope, close);
      try {
        const tunnel = await opening;
        if (!session.current(scope) || !authorized() || tunnel.closed) {
          await close();
          throw denied();
        }
        const connection = Object.freeze({ id, target: destination, endpoint: tunnel.endpoint });
        driver = attach?.(connection);
        if (!session.current(scope) || !authorized()) throw denied();
        active.set(id, { scope, tunnel, connection, ...(driver && { driver }) });
        return id;
      } catch (error) {
        await close().finally(disown);
        throw error;
      }
    },
    owns(scope: Scope, id: ConnectionId): boolean {
      return session.current(scope) && active.get(id)?.scope === scope;
    },
    target(scope: Scope, id: ConnectionId): DbTarget {
      return lookup(scope, id).connection.target;
    },
    connection(scope: Scope, id: ConnectionId): DbConnection {
      const entry = lookup(scope, id);
      if (entry.tunnel.closed) throw denied();
      return entry.connection;
    },
    driver(scope: Scope, id: ConnectionId): DbDriver {
      const { tunnel, driver } = lookup(scope, id);
      if (tunnel.closed) throw Object.assign(new Error("TUNNEL"), { code: "TUNNEL" });
      if (!driver) throw denied();
      return driver;
    },
  };
}
