import type { ToolSpec, ToolSummary } from "../../contracts/plugin";
import { isCatTemplate, isHostnameTemplate } from "../../domain/action";
import { pipelineInput } from "../pipeline-contract";
import { isNginxLogsTemplate, nginxLogsId } from "../../domain/container";
import type { Scope } from "../session";

export const sshCommandId = "ssh-command";
export const catId = "cat";
export const compareId = "nginx-compare";
export const sqlExecId = "sql-exec";
export const postgresLocksId = "postgres-locks";

export function isSqlTool(id: string) {
  return id === sqlExecId || id === postgresLocksId;
}

type PublishedTool = ToolSpec & { readonly revision: string };

function summary({ id, name, description, revision }: PublishedTool) {
  return { id, name, description, revision };
}

export function createCatalog(parseManifest: (raw: unknown) => ToolSpec) {
  const tools = new Map<string, ReturnType<typeof summary>>();

  return {
    register(raw: unknown) {
      try {
        const spec = parseManifest(raw);
        if (tools.has(spec.id)) {
          return { code: "CONFLICT", message: `Plugin ID already registered: ${spec.id}` } as const;
        }

        const [template] = spec.templates;
        const isNginxLogs =
          template?.target === "target" &&
          isNginxLogsTemplate(template) &&
          Object.keys(spec.input).length === 2 &&
          spec.input.target?.type === "string" &&
          spec.input.target.required &&
          spec.input.container?.type === "string" &&
          spec.input.container.required;
        const supported =
          spec.id === sshCommandId || spec.id === compareId || isSqlTool(spec.id)
            ? spec.templates.length === 0
            : template &&
              spec.templates.length === 1 &&
              spec.result.type === "text" &&
              (spec.id === catId
                ? isCatTemplate(template)
                : spec.id === "grep" || spec.id === "tail"
                  ? pipelineInput(spec, spec.id) !== undefined
                  : spec.id === nginxLogsId
                    ? isNginxLogs
                    : isHostnameTemplate(template) && Object.keys(spec.input).length === 1);
        if (!supported) {
          return { code: "UNSUPPORTED", message: "Unsupported declarative tool" } as const;
        }

        const tool = { ...spec, revision: JSON.stringify(spec) };
        const entry = summary(tool);
        tools.set(tool.id, entry);
        return { code: "OK", tool: { ...entry } } as const;
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !("code" in error) ||
          (error.code !== "INVALID" && error.code !== "UNSUPPORTED")
        ) {
          throw error;
        }
        return { code: error.code, message: error.message } as const;
      }
    },
    search(_scope: Scope, query: string): ToolSummary[] {
      const term = query.trim().toLowerCase();
      return [...tools.values()]
        .filter((tool) =>
          [tool.id, tool.name, tool.description].some((part) => part.toLowerCase().includes(term)),
        )
        .map((tool) => ({ ...tool }));
    },
    describe(_scope: Scope, id: string): PublishedTool | undefined {
      const tool = tools.get(id);
      if (!tool) return undefined;
      const spec = JSON.parse(tool.revision) as ToolSpec;
      return { ...spec, revision: tool.revision };
    },
  };
}
