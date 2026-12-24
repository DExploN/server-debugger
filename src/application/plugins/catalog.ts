import type { PluginStart } from "../../contracts/plugin-runtime";
import type { ActionGuard } from "../ports";
import { createRefresh } from "./refresh";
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
export type CompiledBundle = Pick<PluginStart, "entry" | "modules">;
interface Publication {
  readonly revision: string;
  readonly tool: PublishedTool;
  readonly contents: string;
  readonly bundle?: CompiledBundle;
}

function summary({ id, name, description, revision }: PublishedTool) {
  return { id, name, description, revision };
}

export function createCatalog(parseManifest: (raw: unknown) => ToolSpec) {
  const tools = createRefresh<Publication>(
    undefined,
    (left, right) => left.contents === right.contents,
  );
  let generation = 0;

  function prepare(raw: unknown, bundle?: CompiledBundle) {
    try {
      const spec = parseManifest(raw);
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
      if (spec.program ? !bundle : !supported || bundle) {
        return { code: "UNSUPPORTED", message: "Unsupported plugin implementation" } as const;
      }
      const revision = String(++generation);
      const contents = JSON.stringify(spec);
      const tool: PublishedTool = { ...spec, revision };
      return {
        code: "OK",
        value: { revision, contents, tool, ...(bundle && { bundle }) },
      } as const;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        (error.code !== "INVALID" && error.code !== "UNSUPPORTED")
      )
        throw error;
      return { code: error.code, message: error.message } as const;
    }
  }

  return {
    register(raw: unknown) {
      const prepared = prepare(raw);
      if (prepared.code !== "OK") return prepared;
      const { value } = prepared;
      const { id } = value.tool;
      if (tools.get(id))
        return { code: "CONFLICT", message: `Plugin ID already registered: ${id}` } as const;
      tools.publish(id, value);
      return { code: "OK", tool: summary(value.tool) } as const;
    },
    refresh(
      id: string,
      prepareBundle: () => Promise<{
        raw: unknown;
        bundle?: CompiledBundle;
      }>,
      stillPresent: (current: () => boolean) => Promise<boolean>,
    ) {
      return tools.refresh(
        id,
        async () => {
          const { raw, bundle } = await prepareBundle();
          const prepared = prepare(raw, bundle);
          if (prepared.code !== "OK") throw new Error(prepared.code);
          if (prepared.value.tool.id !== id) throw new Error("ID_MISMATCH");
          return prepared.value;
        },
        stillPresent,
      );
    },
    invalidate: tools.invalidate,
    remove: tools.remove,
    subscribe: tools.subscribe,
    acquire(this: void, id: string, revision: string) {
      const lease = tools.acquire(id, revision);
      if (!lease) return;
      return {
        value: { bundle: lease.value.bundle, maxBytes: lease.value.tool.result.maxBytes },
        release: lease.release,
      };
    },
    actionGuard(id: string, revision: string, parent?: ActionGuard): ActionGuard {
      const current = () => tools.get(id)?.revision === revision && (parent?.current() ?? true);
      return {
        current,
        subscribe(cancel) {
          const unsubscribe = tools.subscribe(() => {
            if (!current()) cancel();
          });
          try {
            const unparent = parent?.subscribe(cancel);
            if (!current()) cancel();
            return () => {
              unsubscribe();
              unparent?.();
            };
          } catch (error) {
            unsubscribe();
            throw error;
          }
        },
        acceptsInput: (input) => parent?.acceptsInput?.(input) ?? true,
        afterStart: () => parent?.afterStart?.() ?? parent?.current() ?? true,
      };
    },
    published() {
      return tools.values().map(({ tool }) => ({ ...summary(tool), version: tool.version }));
    },
    search(this: void, _scope: Scope, query: string): ToolSummary[] {
      const term = query.trim().toLowerCase();
      return tools
        .values()
        .map(({ tool }) => tool)
        .filter((tool) =>
          [tool.id, tool.name, tool.description].some((part) => part.toLowerCase().includes(term)),
        )
        .map(summary);
    },
    describeProgram(this: void, _scope: Scope, id: string) {
      const tool = tools.get(id)?.tool;
      if (!tool?.program) return;
      return {
        id,
        revision: tool.revision,
        input: JSON.parse(JSON.stringify(tool.input)) as ToolSpec["input"],
        capabilities: tool.capabilities.filter((cap) => cap !== "sftp"),
      };
    },
    describe(this: void, _scope: Scope, id: string): PublishedTool | undefined {
      const tool = tools.get(id)?.tool;
      return tool && (JSON.parse(JSON.stringify(tool)) as PublishedTool);
    },
  };
}
