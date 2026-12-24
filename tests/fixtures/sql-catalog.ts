import { readFileSync } from "node:fs";
import { createRefresh } from "../../src/application/plugins/refresh";
import type { ActionGuard } from "../../src/application/ports";
import type { Scope } from "../../src/application/session";
import type { ToolSpec } from "../../src/contracts/plugin";

type FixtureTool = Pick<ToolSpec, "id" | "input" | "result" | "description"> & {
  proposalSql?: string;
};

export function sqlCatalog(id: "sql-exec" | "postgres-locks" = "sql-exec") {
  const tools = createRefresh<FixtureTool & { revision: string }>();
  const manifest = JSON.parse(
    readFileSync(new URL(`./db/${id}.json`, import.meta.url), "utf8"),
  ) as FixtureTool;
  tools.publish(id, { ...manifest, revision: "1" });
  return {
    describe(_scope: Scope, toolId: string) {
      return tools.get(toolId);
    },
    actionGuard(toolId: string, revision: string, parent?: ActionGuard): ActionGuard {
      const current = () => tools.get(toolId)?.revision === revision && (parent?.current() ?? true);
      return {
        current,
        subscribe(cancel) {
          const unsubscribe = tools.subscribe(() => {
            if (!current()) cancel();
          });
          const unparent = parent?.subscribe(cancel);
          return () => {
            unsubscribe();
            unparent?.();
          };
        },
        acceptsInput: (input) => parent?.acceptsInput?.(input) ?? true,
        afterStart: () => parent?.afterStart?.() ?? parent?.current() ?? true,
      };
    },
    remove: tools.remove,
    refresh(tool: FixtureTool) {
      return tools.publish(tool.id, { ...tool, revision: "2" });
    },
  };
}
