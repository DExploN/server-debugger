import type { DraftFields } from "../../contracts/development";
import type { ToolSpec } from "../../contracts/plugin";
import type { Resolution } from "../approval";

export interface Draft {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly parameters: ToolSpec["input"];
  readonly output: ToolSpec["result"]["type"];
  readonly source?: string;
}

export type DraftSource = {
  readonly id: string;
  readonly resolution?: Extract<Resolution, { kind: "develop" }>;
  readonly includeSource?: boolean;
  readonly requireInstalled?: boolean;
};

export function isPublicDraftSource(value: unknown): value is string {
  return (
    typeof value === "string" &&
    [
      "hostname",
      "whoami",
      "/usr/bin/hostname",
      "/usr/bin/whoami",
      "SELECT 42",
      "SELECT 42;",
    ].includes(value)
  );
}

export function updateDraft(
  id: string,
  revision: string,
  fields: DraftFields,
  copy: { draft: Draft; generation: string } | undefined,
) {
  if (!copy || copy.draft.id !== id || copy.generation !== revision) throw new Error("CONFLICT");
  for (const [value, limit] of [
    [fields.name, 128],
    [fields.purpose, 4096],
  ] as const) {
    if (typeof value !== "string" || value.length > limit || !value.trim() || value.includes("\0"))
      throw new Error("INVALID");
  }
  return { ...copy.draft, name: fields.name.trim(), description: fields.purpose.trim() };
}

export function createDrafts(ports: {
  read(id: string): Promise<Draft | undefined>;
  create(
    draft: Draft,
    fromProposal: boolean,
    current: () => boolean,
    requireInstalled?: boolean,
  ): Promise<Draft>;
}) {
  return {
    async openDraft(
      this: void,
      { id, resolution, includeSource, requireInstalled }: DraftSource,
      authorized = () => true,
    ): Promise<Draft> {
      const current = () => authorized() && !resolution?.plan.scope.signal.revoked;
      if (resolution && (resolution.kind !== "develop" || resolution.plan.scope.signal.revoked))
        throw new Error("DENIED");
      const existing = await ports.read(id);
      if (!current()) throw new Error("DENIED");
      if (existing) {
        if (resolution) throw new Error("CONFLICT");
        return existing;
      }
      const action = resolution?.plan.action;
      const proposed =
        action?.kind === "ssh" && action.command.kind === "text"
          ? action.command.text
          : action?.kind === "sql"
            ? action.text
            : undefined;
      const source =
        includeSource &&
        isPublicDraftSource(proposed) &&
        proposed.startsWith("SELECT ") === (action?.kind === "sql")
          ? proposed
          : undefined;
      return await ports.create(
        {
          id,
          name: id,
          description:
            action?.kind === "ssh" ? "SSH command" : action?.kind === "sql" ? "SQL query" : id,
          parameters: {},
          output: action?.kind === "sql" ? "json" : "text",
          ...(source !== undefined && { source }),
        },
        resolution !== undefined,
        current,
        requireInstalled,
      );
    },
  };
}
