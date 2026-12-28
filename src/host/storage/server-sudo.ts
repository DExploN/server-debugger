import type { SudoGrant } from "../../application/session";
import { hasFields } from "../../contracts/shape";
import { openPrivateSnapshot } from "./private-snapshot";

function isGrant(value: unknown): value is SudoGrant {
  return (
    hasFields(value, "id", "hostname", "port", "user", "system", "docker") &&
    typeof value.id === "string" &&
    /^[a-z0-9][a-z0-9_.-]{0,127}$/.test(value.id) &&
    typeof value.hostname === "string" &&
    value.hostname.length > 0 &&
    value.hostname.length <= 254 &&
    typeof value.port === "number" &&
    Number.isInteger(value.port) &&
    value.port >= 1 &&
    value.port <= 65535 &&
    typeof value.user === "string" &&
    /^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,127}$/.test(value.user) &&
    typeof value.system === "boolean" &&
    typeof value.docker === "boolean" &&
    (value.system || value.docker)
  );
}

export function openServerSudo(file: string) {
  const { read, replace } = openPrivateSnapshot(file, 256 * 1024);
  let snapshot = read();
  const data: unknown = snapshot === undefined ? { version: 1, grants: [] } : JSON.parse(snapshot);
  if (
    !hasFields(data, "version", "grants") ||
    data.version !== 1 ||
    !Array.isArray(data.grants) ||
    data.grants.length > 256 ||
    !data.grants.every(isGrant) ||
    new Set(data.grants.map(({ id }) => id)).size !== data.grants.length
  ) {
    throw new Error("Invalid server sudo registry");
  }
  return {
    grants: data.grants,
    save(grants: readonly SudoGrant[]) {
      const next = JSON.stringify({ version: 1, grants });
      replace(snapshot, next);
      snapshot = next;
    },
  };
}
