import type { PluginStart } from "../../contracts/plugin-runtime";
import type { ActionGuard } from "../ports";
import { createRefresh } from "./refresh";
import type { ToolSpec, ToolSummary } from "../../contracts/plugin";
import {
  readUtilitySpec,
  isHostnameTemplate,
  isListTemplate,
  matchesReadUtility,
} from "../../domain/action";
import { pipelineInput } from "../pipeline-contract";
import {
  isDockerReadId,
  isReadCommandId,
  isSystemSnapshotId,
  readCommandRevision,
  readCommandRules,
} from "../../domain/read-command";
import type { Scope } from "../session";

export const sshExecId = "ssh-exec";
export const catId = "cat";
export const lsId = "ls";
type PublishedTool = ToolSpec & { readonly revision: string; readonly edition?: string };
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
  const stock = new Map<string, Publication>();
  const local = new Set<string>();
  const get = (id: string) => tools.get(id) ?? (local.has(id) ? undefined : stock.get(id));
  const values = () => [
    ...tools.values(),
    ...[...stock.values()].filter(({ tool }) => get(tool.id) === stock.get(tool.id)),
  ];
  let generation = 0;
  const nextRevision = (spec: ToolSpec) =>
    `${spec.templates.length ? `${readCommandRevision}-` : ""}${++generation}`;

  function prepare(raw: unknown, bundle?: CompiledBundle, edition?: string) {
    try {
      const spec = parseManifest(raw);
      const [template] = spec.templates;
      if (
        (spec.allowedArgs !== undefined || isReadCommandId(spec.id)) &&
        (spec.program ||
          !readCommandRules(spec.id, template?.executable, spec.allowedArgs, template?.args))
      ) {
        return { code: "UNSUPPORTED", message: "Untrusted allowedArgs declaration" } as const;
      }
      const read = readUtilitySpec(spec.id);
      const operand = read?.operand;
      const isUtilityRead =
        template &&
        (isDockerReadId(spec.id) || isSystemSnapshotId(spec.id)
          ? template.id === spec.id &&
            template.target === "target" &&
            Object.keys(spec.input).length === 1
          : read && spec.id !== "hostname"
            ? template.target === "target" &&
              matchesReadUtility(spec.id, template) &&
              Object.keys(spec.input).length === (operand ? 2 : 1) &&
              (!operand ||
                (spec.input[operand.parameter]?.type === "string" &&
                  spec.input[operand.parameter]?.required))
            : isHostnameTemplate(template) &&
              Object.keys(spec.input).length === 1 &&
              spec.input[template.target]?.type === "string" &&
              spec.input[template.target]?.required);
      const supported =
        spec.id === sshExecId
          ? spec.templates.length === 0
          : template &&
            spec.templates.length === 1 &&
            spec.result.type === "text" &&
            (spec.id === lsId
              ? isListTemplate(template)
              : spec.id === "cat" ||
                  spec.id === "grep" ||
                  spec.id === "head" ||
                  spec.id === "sort" ||
                  spec.id === "tail"
                ? pipelineInput(spec, spec.id) !== undefined
                : isUtilityRead);
      if (spec.program ? !bundle : !supported || bundle) {
        return { code: "UNSUPPORTED", message: "Unsupported plugin implementation" } as const;
      }
      const revision = nextRevision(spec);
      const contents = JSON.stringify([spec, edition, bundle]);
      const tool: PublishedTool = { ...spec, revision, ...(edition && { edition }) };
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
    registerStock(raw: unknown, fingerprint: string) {
      const prepared = prepare(raw, undefined, `stock/${fingerprint}`);
      if (prepared.code !== "OK") throw new Error(prepared.code);
      const { value } = prepared;
      stock.set(value.tool.id, value);
      return value.tool;
    },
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
        fingerprint?: string;
      }>,
      stillPresent: (current: () => boolean) => Promise<boolean>,
    ) {
      return tools.refresh(
        id,
        async () => {
          const { raw, bundle, fingerprint } = await prepareBundle();
          const prepared = prepare(raw, bundle, fingerprint && `local/${fingerprint}`);
          if (prepared.code !== "OK") throw new Error(prepared.code);
          if (prepared.value.tool.id !== id) throw new Error("ID_MISMATCH");
          return prepared.value;
        },
        stillPresent,
      );
    },
    observe(id: string) {
      const hadStock = !local.has(id) && stock.has(id) && !tools.get(id);
      local.add(id);
      if (hadStock) tools.changed();
    },
    retireRead(id: string) {
      const tool = tools.get(id)?.tool;
      if (tool?.edition && tool.templates.length && !tool.program) tools.remove(id);
    },
    invalidate: tools.invalidate,
    remove(id: string) {
      const obscured = local.delete(id);
      const published = tools.get(id);
      const fallback = stock.get(id);
      if (fallback && (obscured || published)) {
        const revision = nextRevision(fallback.tool);
        stock.set(id, { ...fallback, revision, tool: { ...fallback.tool, revision } });
      }
      tools.remove(id);
      if (fallback && obscured && !published) tools.changed();
    },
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
      const current = () => get(id)?.revision === revision && (parent?.current() ?? true);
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
    search(this: void, _scope: Scope, query: string): ToolSummary[] {
      const term = query.trim().toLowerCase();
      return values()
        .map(({ tool }) => tool)
        .filter((tool) =>
          [tool.id, tool.name, tool.description].some((part) => part.toLowerCase().includes(term)),
        )
        .map(summary);
    },
    describeProgram(this: void, _scope: Scope, id: string) {
      const tool = get(id)?.tool;
      if (!tool?.program) return;
      return {
        id,
        revision: tool.revision,
        input: JSON.parse(JSON.stringify(tool.input)) as ToolSpec["input"],
        capabilities: [...tool.capabilities],
      };
    },
    describe(this: void, _scope: Scope, id: string): PublishedTool | undefined {
      const tool = get(id)?.tool;
      return tool && (JSON.parse(JSON.stringify(tool)) as PublishedTool);
    },
  };
}
