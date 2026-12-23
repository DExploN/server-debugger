import type { Scope, Session } from "../session";

export interface DbTarget {
  readonly serverId: string;
  readonly engine: "postgres" | "mysql" | "mariadb" | "clickhouse";
  readonly service: string;
  readonly port: number;
  readonly database: string;
}

export interface Tunnel {
  readonly endpoint: { readonly host: "127.0.0.1"; readonly port: number };
  readonly closed: boolean;
  close(): Promise<void>;
}

export type ConnectionId = string;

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
    { scope: Scope; tunnel: Tunnel; connection: DbConnection }
  >();
  let nextId = 0;
  const denied = () => Object.assign(new Error("DENIED"), { code: "DENIED" });

  return {
    async connect(scope: Scope, target: DbTarget): Promise<ConnectionId> {
      if (!session.current(scope)) throw denied();
      const destination = Object.freeze({ ...target });
      const id = `db:${++nextId}`;
      const opening = Promise.resolve().then(() => {
        if (!session.current(scope)) throw denied();
        return openTunnel(scope, destination);
      });
      let closing: Promise<void> | undefined;
      function close() {
        active.delete(id);
        return (closing ??= opening.then(
          (tunnel) => tunnel.close(),
          () => {},
        ));
      }
      const disown = session.own(scope, close);
      try {
        const tunnel = await opening;
        if (!session.current(scope) || tunnel.closed) {
          await close();
          throw denied();
        }
        const connection = Object.freeze({ id, target: destination, endpoint: tunnel.endpoint });
        active.set(id, { scope, tunnel, connection });
        return id;
      } catch (error) {
        disown();
        throw error;
      }
    },
    connection(scope: Scope, id: ConnectionId): DbConnection {
      const entry = active.get(id);
      if (!entry || entry.scope !== scope || !session.current(scope) || entry.tunnel.closed) {
        throw denied();
      }
      return entry.connection;
    },
  };
}
