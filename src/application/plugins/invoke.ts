import type {
  PluginInvocation,
  PluginLimits,
  PluginRunReply,
  PluginStart,
} from "../../contracts/plugin-runtime";
import type { SdkReply } from "../../contracts/sdk";
import type { ToolCall, ToolSpec } from "../../contracts/plugin";
import { isContainerName, nginxLogsId } from "../../domain/container";
import { truncateValue, utf8Size } from "../../domain/disclosure";
import type { Facts } from "../../domain/policy";
import { parsePipeline, pipelineId, pipelineRevision } from "../../domain/pipeline";
import type { PipelineLimits } from "../../domain/pipeline";
import { createPipelinePlanner } from "../pipeline";
import { pipelineLimits } from "../pipeline-contract";
import type { createContainers } from "../containers";
import { hasFields } from "../fields";
import { publicValue } from "../audit-fields";
import { createFiles, type DiffView, type FileRef } from "../files";
import type {
  ActionGuard,
  ActionReply,
  ActionRequest,
  DeliveredOutput,
  ExecutionPorts,
} from "../ports";
import type { Scope, Target } from "../session";
import { catId, compareId, isSqlTool, sshCommandId } from "./catalog";
import type { createCatalog } from "./catalog";

type Catalog = Pick<ReturnType<typeof createCatalog>, "describe">;
const actionId = "tool";

function validString(
  value: unknown,
  field: ToolSpec["input"][string] | undefined,
): value is string {
  return (
    field?.type === "string" &&
    typeof value === "string" &&
    value.trim().length > 0 &&
    !value.includes("\0") &&
    value.length >= field.minLength &&
    value.length <= field.maxLength
  );
}

function validate(catalog: Catalog, scope: Scope, id: string, revision: string, args: unknown) {
  const tool = catalog.describe(scope, id);
  if (!tool) return { status: "denied", code: "UNAVAILABLE" } as const;
  if (revision !== tool.revision) return { status: "denied", code: "STALE" } as const;

  if (tool.id === compareId) {
    if (
      !hasFields(args, "from_server_id", "from_path", "to_server_id", "to_path") ||
      !validString(args.from_server_id, tool.input.from_server_id) ||
      !validString(args.from_path, tool.input.from_path) ||
      !validString(args.to_server_id, tool.input.to_server_id) ||
      !validString(args.to_path, tool.input.to_path) ||
      !args.from_path.startsWith("/") ||
      !args.to_path.startsWith("/")
    )
      return { status: "denied", code: "INVALID" } as const;
    return {
      tool,
      pair: [
        { serverId: args.from_server_id, path: args.from_path },
        { serverId: args.to_server_id, path: args.to_path },
      ],
    } as const;
  }

  if (tool.id === sshCommandId) {
    const withStdin = hasFields(args, "target", "command", "stdin");
    if (
      (!withStdin && !hasFields(args, "target", "command")) ||
      !validString(args.target, tool.input.target) ||
      !validString(args.command, tool.input.command)
    ) {
      return { status: "denied", code: "INVALID" } as const;
    }
    const { target, command } = args;
    let stdin: string | undefined;
    if (withStdin) {
      const field = tool.input.stdin;
      if (
        field?.type !== "string" ||
        typeof args.stdin !== "string" ||
        args.stdin.length > field.maxLength ||
        args.stdin.includes("\0") ||
        utf8Size(args.stdin) > field.maxLength
      ) {
        return { status: "denied", code: "INVALID" } as const;
      }
      stdin = args.stdin;
    }
    const payload = stdin === undefined ? {} : { stdin };
    return {
      tool,
      alias: target,
      args: { target, command, ...payload },
      command: { kind: "text", text: command, ...payload },
    } as const;
  }

  if (tool.id === "grep" || tool.id === "tail") {
    return { status: "denied", code: "UNAVAILABLE" } as const;
  }
  const [template] = tool.templates;
  if (!template) return { status: "denied", code: "UNAVAILABLE" } as const;
  if (tool.id === catId) {
    if (
      !hasFields(args, "target", "path") ||
      !validString(args.target, tool.input.target) ||
      !validString(args.path, tool.input.path) ||
      !args.path.startsWith("/")
    ) {
      return { status: "denied", code: "INVALID" } as const;
    }
    const { target, path } = args;
    return { tool, alias: target, args: { target, path }, template, path } as const;
  }

  if (tool.id === nginxLogsId) {
    if (
      !hasFields(args, "target", "container") ||
      !validString(args.target, tool.input.target) ||
      !validString(args.container, tool.input.container) ||
      !isContainerName(args.container)
    ) {
      return { status: "denied", code: "INVALID" } as const;
    }
    const { target, container } = args;
    return { tool, alias: target, args: { target, container }, container } as const;
  }

  const alias = hasFields(args, template.target) ? args[template.target] : undefined;
  if (!validString(alias, tool.input[template.target])) {
    return { status: "denied", code: "INVALID" } as const;
  }

  return { tool, alias, args: { [template.target]: alias }, template } as const;
}

function limitOutput(output: DeliveredOutput, budget: PipelineLimits): DeliveredOutput {
  let remaining = budget.maxBytes;
  let truncated = output.truncated === true;

  function take(field: DeliveredOutput["stdout"]) {
    const value = publicValue(field);
    if (value === undefined) return undefined;
    const clipped = truncateValue(value, remaining);
    remaining -= utf8Size(clipped.value);
    truncated ||= clipped.truncated;
    return { value: clipped.value, sources: ["public"] as const };
  }

  const stdout = budget.streams.includes("stdout") ? take(output.stdout) : undefined;
  const stderr = budget.streams.includes("stderr") ? take(output.stderr) : undefined;
  const errorText = take(output.errorText);
  return {
    status: output.status,
    ...(output.code !== undefined && { code: output.code }),
    ...(stdout !== undefined && { stdout }),
    ...(stderr !== undefined && { stderr }),
    ...(errorText !== undefined && { errorText }),
    ...(truncated && { truncated: true }),
  };
}

export function createToolInvoker(
  catalog: Catalog,
  execute: (scope: Scope, request: ActionRequest) => Promise<ActionReply>,
  {
    compare,
    query,
  }: {
    query?: (scope: Scope, call: ToolCall, guard?: ActionGuard) => Promise<ActionReply>;
    compare?: (
      scope: Scope,
      pair: readonly [FileRef, FileRef],
      request: ActionRequest,
    ) => Promise<ActionReply>;
  } = {},
) {
  return async (scope: Scope, call: ToolCall, guard?: ActionGuard): Promise<ActionReply> => {
    if (guard && !guard.current()) return { status: "denied", code: "DENIED" };
    const { toolId, revision } = call;
    const guarded = guard
      ? {
          guard: {
            current: () => guard.current(),
            subscribe: (cancel: () => void) => guard.subscribe(cancel),
            acceptsInput: (input: unknown) =>
              hasFields(input, "toolId", "revision", "args") &&
              input.toolId === toolId &&
              input.revision === revision &&
              (guard.acceptsInput?.(input) ?? true),
          },
        }
      : {};
    if (call.toolId === pipelineId) {
      if (call.revision !== pipelineRevision) return { status: "denied", code: "STALE" };
      const args = parsePipeline(call.args);
      if (!args) return { status: "denied", code: "INVALID" };
      let limits: PipelineLimits;
      try {
        limits = pipelineLimits(catalog, scope, args.stages);
      } catch {
        return { status: "denied", code: "UNAVAILABLE" };
      }
      const reply = await execute(scope, {
        key: { ...call.key, actionId },
        utilityVersion: pipelineRevision,
        input: { toolId: pipelineId, revision: pipelineRevision, args },
        ...guarded,
      });
      if (reply.status === "denied") return reply;
      const { output, result: _result, ...status } = reply;
      return output ? { ...status, output: limitOutput(output, limits) } : status;
    }
    if (isSqlTool(call.toolId)) {
      return query ? query(scope, call, guard) : { status: "denied", code: "UNAVAILABLE" };
    }
    const checked = validate(catalog, scope, call.toolId, call.revision, call.args);
    if ("code" in checked) return checked;
    if ("pair" in checked) {
      if (!compare) return { status: "denied", code: "UNAVAILABLE" };
      return compare(scope, checked.pair, {
        key: { ...call.key, actionId },
        utilityVersion: checked.tool.version,
        input: JSON.stringify([checked.tool.id, call.revision, checked.pair]),
        ...(guard && { guard }),
      });
    }
    const { tool, args } = checked;
    const reply = await execute(scope, {
      key: { ...call.key, actionId },
      utilityVersion: tool.version,
      input: { toolId: tool.id, revision: tool.revision, args },
      ...guarded,
    });
    if (reply.status === "denied") return reply;

    const { output, result: _result, ...status } = reply;
    return output
      ? {
          ...status,
          output: limitOutput(output, { streams: tool.streams, maxBytes: tool.result.maxBytes }),
        }
      : status;
  };
}

export function createFileTools(
  catalog: Catalog,
  execute: Parameters<typeof createToolInvoker>[1],
  ports: Parameters<typeof createFiles>[0],
  publish: (scope: Scope, view: DiffView) => void,
) {
  const files = createFiles(ports);
  return {
    ...files,
    invoke: createToolInvoker(catalog, execute, {
      compare: (scope, pair, request) =>
        files.invokeCompare(scope, pair, request, (view) => publish(scope, view)),
    }),
  };
}

export function createToolPreparation(
  catalog: Catalog,
  ports: {
    resolveTarget(alias: string): Target | undefined;
    facts(scope: Scope): Facts;
    prepareLogs?: ReturnType<typeof createContainers>["prepareLogs"];
  },
): ExecutionPorts["prepareAction"] {
  const planPipeline = createPipelinePlanner(catalog, (alias) => ports.resolveTarget(alias));
  return async (scope, request, final) => {
    if (
      request.key.actionId !== actionId ||
      !hasFields(request.input, "toolId", "revision", "args") ||
      typeof request.input.toolId !== "string" ||
      typeof request.input.revision !== "string"
    ) {
      throw new TypeError("Invalid tool action");
    }
    if (request.input.toolId === pipelineId) {
      const args = parsePipeline(request.input.args);
      if (
        !args ||
        request.input.revision !== pipelineRevision ||
        request.utilityVersion !== pipelineRevision
      ) {
        throw new TypeError("Invalid pipeline action");
      }
      const plan = await planPipeline(scope, args.stages, args.sink, request.key.callId);
      return { plan, facts: ports.facts(scope) };
    }
    const checked = validate(
      catalog,
      scope,
      request.input.toolId,
      request.input.revision,
      request.input.args,
    );
    if ("code" in checked || "pair" in checked || checked.tool.version !== request.utilityVersion) {
      throw new TypeError("Unavailable tool action");
    }
    const { tool, alias } = checked;
    const target = ports.resolveTarget(alias);
    if ("container" in checked) {
      if (!target || !ports.prepareLogs) throw new TypeError("Container tool is unavailable");
      return ports.prepareLogs(scope, target.id, checked.container, request, final);
    }
    if ("command" in checked && !target) throw new TypeError("Unavailable tool target");
    const path = "path" in checked ? checked.path : undefined;
    return {
      facts: ports.facts(scope),
      plan: {
        scope,
        callId: request.key.callId,
        utilityVersion: tool.version,
        effect: "command" in checked ? "unknown" : "read",
        delivery: "command" in checked ? "private" : "agent",
        action: {
          kind: "ssh",
          targetIds: target ? [target.id] : [],
          resources:
            target && path !== undefined
              ? [{ kind: "file", targetId: target.id, path, access: "read" }]
              : [],
          command:
            "command" in checked
              ? checked.command
              : {
                  kind: "template",
                  template: {
                    utilityId: tool.id,
                    executable: checked.template.executable,
                    args: checked.template.args,
                    description: tool.description,
                    effect: "read",
                  },
                  parameters: path === undefined ? {} : { path },
                },
        },
      },
    };
  };
}

type CompiledBundle = Pick<PluginStart, "entry" | "modules">;

export function createCompiledPluginInvoker(
  select: (id: string, revision: string) => CompiledBundle | undefined,
  limits: PluginLimits,
  runPlugin: (
    bundle: CompiledBundle,
    host: PluginInvocation,
    limits: PluginLimits,
  ) => Promise<PluginRunReply>,
) {
  return async (
    ctx: { toolId: string; revision: string },
    _args: PluginInvocation["args"],
    host: PluginInvocation & { complete(reply: PluginRunReply): SdkReply },
  ): Promise<SdkReply> => {
    const bundle = select(ctx.toolId, ctx.revision);
    return host.complete(
      bundle
        ? await runPlugin(bundle, host, limits)
        : {
            ok: false,
            code: "ISOLATION_UNAVAILABLE",
          },
    );
  };
}
