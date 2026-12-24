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

export function createDrafts(ports: {
  read(id: string): Promise<Draft | undefined>;
  create(draft: Draft, fromProposal: boolean, current: () => boolean): Promise<Draft>;
}) {
  return {
    async openDraft(
      this: void,
      { id, resolution, includeSource }: DraftSource,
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
      );
    },
  };
}
