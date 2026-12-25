import type { FileOp, ResourceProof } from "../domain/resource";
import type { Scope, Session, Target } from "./session";

export type ResolveResource<T extends Target> = (
  target: T,
  path: string,
  op: FileOp,
) => Promise<ResourceProof>;

const targetName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export type TargetImport = Readonly<{ targets: readonly Target[]; revision: number }> &
  (
    | Readonly<{ status: "loading" | "ready" }>
    | Readonly<{ status: "unavailable"; reason: "unreadable" | "invalid-config" | "closed" }>
  );

export function importedTargets(aliases: Iterable<string>): readonly Target[] {
  const targets = new Map<string, Target>();
  for (const alias of aliases) {
    if (!targetName.test(alias)) continue;
    const id = alias.toLowerCase();
    if (!targets.has(id)) targets.set(id, { id, alias });
  }
  return parseTargets([...targets.values()]);
}

export function parseTargets(value: unknown): readonly Target[] {
  if (!Array.isArray(value) || value.length > 256) throw new Error("Invalid SSH target list");
  const ids = new Set<string>();
  const aliases = new Set<string>();
  const targets = (value as unknown[]).map((entry) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      Object.keys(entry).length !== 2 ||
      !Object.hasOwn(entry, "id") ||
      !Object.hasOwn(entry, "alias") ||
      !("id" in entry) ||
      !("alias" in entry) ||
      typeof entry.id !== "string" ||
      typeof entry.alias !== "string" ||
      !targetName.test(entry.id) ||
      !targetName.test(entry.alias)
    ) {
      throw new Error("Invalid SSH target");
    }
    const { id, alias } = entry;
    const key = alias.toLowerCase();
    if (ids.has(id) || aliases.has(key)) throw new Error("Duplicate SSH target ID or alias");
    ids.add(id);
    aliases.add(key);
    return Object.freeze({ id, alias });
  });
  return Object.freeze(targets);
}

export function hasSelectedTarget(
  session: Pick<Session, "current" | "snapshot">,
  scope: Scope,
  id: string,
): boolean {
  return (
    session.current(scope) &&
    session.snapshot().chats.some((chat) => chat.id === scope.chatId && chat.serverIds.includes(id))
  );
}
