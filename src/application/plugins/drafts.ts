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

export function createDrafts(ports: {
  read(id: string): Promise<Draft | undefined>;
  create(draft: Draft, fromProposal: boolean, current: () => boolean): Promise<Draft>;
}) {
  return {
    async openDraft({ id, resolution, includeSource }: DraftSource): Promise<Draft> {
      if (resolution && (resolution.kind !== "develop" || resolution.plan.scope.signal.revoked))
        throw new Error("DENIED");
      const existing = await ports.read(id);
      if (resolution?.plan.scope.signal.revoked) throw new Error("DENIED");
      if (existing) {
        if (resolution) throw new Error("CONFLICT");
        return existing;
      }
      const action = resolution?.plan.action;
      let source: string | undefined;
      // Only known public probes cross the development boundary.
      if (includeSource && action?.kind === "ssh" && action.command.kind === "text") {
        const text = action.command.text;
        if (["hostname", "whoami", "/usr/bin/hostname", "/usr/bin/whoami"].includes(text))
          source = text;
      }
      if (
        includeSource &&
        action?.kind === "sql" &&
        ["SELECT 42", "SELECT 42;"].includes(action.text)
      )
        source = action.text;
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
        () => !resolution?.plan.scope.signal.revoked,
      );
    },
  };
}
