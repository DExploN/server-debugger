import { readUtilityArgs, readUtilitySpec, readPageParameters } from "../../domain/action";
import type {
  PluginInvocation,
  PluginLimits,
  PluginRunReply,
} from "../../contracts/plugin-runtime";
import type { SdkReply } from "../../contracts/sdk";
import type { ToolCall, ToolSpec } from "../../contracts/plugin";
import { isContainerName, nginxLogsId } from "../../domain/container";
import { truncateValue, utf8Size } from "../../domain/disclosure";
import type { Facts } from "../../domain/policy";
import { parsePipeline, pipelineId, pipelineRevision, sshReadPath } from "../../domain/pipeline";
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
  ToolInvocationOptions,
} from "../ports";
import type { Scope, Target } from "../session";
import { catId, compareId, lsId, sshExecId } from "./catalog";
import type { CompiledBundle, createCatalog } from "./catalog";
import type { Lease } from "./refresh";
import { matchesToolInput } from "./sdk-input";

type Catalog = Pick<ReturnType<typeof createCatalog>, "describe"> &
  Partial<Pick<ReturnType<typeof createCatalog>, "actionGuard">>;
const actionId = "tool";

export function readTemplate(
  tool: NonNullable<ReturnType<Catalog["describe"]>>,
  template: ToolSpec["templates"][number],
) {
  return {
    utilityId: tool.id,
    executable: template.executable,
    args: template.args,
    description: tool.description,
    effect: "read" as const,
    input: tool.input,
    ...(tool.edition && { edition: tool.edition }),
  };
}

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
  if (tool.program) return { status: "denied", code: "UNAVAILABLE" } as const;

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

  if (tool.id === sshExecId) {
    const fields = ["target", "command", "purpose", "details"] as const;
    const withStdin = hasFields(args, ...fields, "stdin");
    if (
      (!withStdin && !hasFields(args, ...fields)) ||
      !validString(args.target, tool.input.target) ||
      !validString(args.command, tool.input.command) ||
      !args.command.isWellFormed() ||
      !validString(args.purpose, tool.input.purpose) ||
      !validString(args.details, tool.input.details)
    ) {
      return { status: "denied", code: "INVALID" } as const;
    }
    const { target, command, purpose, details } = args;
    let stdin: string | undefined;
    if (withStdin) {
      const field = tool.input.stdin;
      if (
        field?.type !== "string" ||
        typeof args.stdin !== "string" ||
        !args.stdin.isWellFormed() ||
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
      args: { target, command, purpose, details, ...payload },
      command: { kind: "text", text: command, ...payload, proposal: { target, purpose, details } },
    } as const;
  }

  if (
    tool.id === "tail" ||
    tool.id === "head" ||
    tool.id === "sort" ||
    (tool.id === "grep" && !tool.input.path)
  ) {
    return { status: "denied", code: "UNAVAILABLE" } as const;
  }
  const [template] = tool.templates;
  if (!template) return { status: "denied", code: "UNAVAILABLE" } as const;
  if (tool.id === catId || tool.id === lsId) {
    if (
      !matchesToolInput(tool.input, args) ||
      !validString(args.target, tool.input.target) ||
      !validString(args.path, tool.input.path) ||
      !sshReadPath(args.path)
    ) {
      return { status: "denied", code: "INVALID" } as const;
    }
    const { target, ...parameters } = args;
    if (tool.id === lsId ? !readPageParameters(parameters) : !hasFields(parameters, "path"))
      return { status: "denied", code: "INVALID" } as const;
    return { tool, alias: target, args, template, path: args.path, parameters } as const;
  }

  if (tool.id !== "hostname" && readUtilitySpec(tool.id)) {
    if (!matchesToolInput(tool.input, args) || !validString(args.target, tool.input.target))
      return { status: "denied", code: "INVALID" } as const;
    const { target, ...parameters } = args;
    const checked = readUtilityArgs(tool.id, template, parameters);
    if (!checked) return { status: "denied", code: "INVALID" } as const;
    return { tool, alias: target, args, template, path: checked.path, parameters } as const;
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
  }: {
    compare?: (
      scope: Scope,
      pair: readonly [FileRef, FileRef],
      request: ActionRequest,
      revision: string,
    ) => Promise<ActionReply>;
  } = {},
) {
  return async (
    scope: Scope,
    call: ToolCall,
    options: ToolInvocationOptions = {},
  ): Promise<ActionReply> => {
    const { guard: parent, pluginRecipient } = options;
    if (parent && !parent.current()) return { status: "denied", code: "DENIED" };
    const { toolId, revision } = call;
    if (toolId === "printenv" && (!options.diagnostic || pluginRecipient))
      return { status: "denied", code: "DENIED" };
    const guard =
      toolId === pipelineId ? parent : (catalog.actionGuard?.(toolId, revision, parent) ?? parent);
    const checkedGuard = (
      selected: ActionGuard | undefined,
      acceptsArgs?: (args: unknown) => boolean,
    ) =>
      selected
        ? {
            guard: {
              current: () => selected.current(),
              subscribe: (cancel: () => void) => selected.subscribe(cancel),
              afterStart: () => selected.afterStart?.() ?? selected.current(),
              acceptsInput: (input: unknown) =>
                hasFields(input, "toolId", "revision", "args") &&
                input.toolId === toolId &&
                input.revision === revision &&
                (acceptsArgs?.(input.args) ?? true) &&
                (selected.acceptsInput?.(input) ?? true),
            },
          }
        : {};
    if (call.toolId === pipelineId) {
      if (call.revision !== pipelineRevision) return { status: "denied", code: "STALE" };
      const args = parsePipeline(call.args);
      if (!args) return { status: "denied", code: "INVALID" };
      let limits: PipelineLimits;
      try {
        limits = pipelineLimits(catalog, scope, args.target, args.stages);
      } catch {
        return { status: "denied", code: "UNAVAILABLE" };
      }
      const stages = args.stages.reduce(
        (parent, stage) => catalog.actionGuard?.(stage.toolId, stage.revision, parent) ?? parent,
        guard,
      );
      const reply = await execute(scope, {
        key: { ...call.key, actionId },
        utilityVersion: pipelineRevision,
        input: { toolId: pipelineId, revision: pipelineRevision, args },
        ...(pluginRecipient && { pluginRecipient }),
        ...(options.diagnostic && !pluginRecipient && { diagnostic: true as const }),
        ...checkedGuard(stages, (input) => {
          const edited = parsePipeline(input);
          return (
            edited !== undefined &&
            edited.stages.length === args.stages.length &&
            edited.stages.every(
              (stage, index) =>
                stage.toolId === args.stages[index]?.toolId &&
                stage.revision === args.stages[index]?.revision,
            )
          );
        }),
      });
      if (reply.status === "denied") return reply;
      const { output, result: _result, ...status } = reply;
      return output ? { ...status, output: limitOutput(output, limits) } : status;
    }
    const checked = validate(catalog, scope, call.toolId, call.revision, call.args);
    if (checked.status === "denied") return checked;
    if ("pair" in checked) {
      if (!compare) return { status: "denied", code: "UNAVAILABLE" };
      return compare(
        scope,
        checked.pair,
        {
          key: { ...call.key, actionId },
          utilityVersion: checked.tool.version,
          input: JSON.stringify([checked.tool.id, call.revision, checked.pair]),
          ...(guard && { guard }),
          ...(pluginRecipient && { pluginRecipient }),
        },
        revision,
      );
    }
    const { tool, args } = checked;
    if (
      options.diagnostic &&
      tool.id === lsId &&
      (!tool.streams.includes("stdout") || tool.result.maxBytes < 128 * 1024)
    ) {
      return { status: "denied", code: "UNAVAILABLE" };
    }
    const input = { toolId: tool.id, revision: tool.revision, args };
    const reply = await execute(scope, {
      key: { ...call.key, actionId },
      utilityVersion: tool.version,
      input,
      ...(options.diagnostic && !pluginRecipient && { diagnostic: true as const }),
      ...(options.agentSshExec &&
        tool.id === sshExecId &&
        !pluginRecipient && {
          agentSshExec: true as const,
        }),
      ...(pluginRecipient && { pluginRecipient }),
      ...checkedGuard(guard),
    });
    if (reply.status === "denied") return reply;

    const { output, result: _result, ...status } = reply;
    if (status.page) return { ...status, ...(output && { output }) };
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
  offer?: (
    scope: Scope,
    pair: readonly [FileRef, FileRef],
    request: ActionRequest,
    tool: ActionGuard,
  ) => ActionReply,
) {
  const files = createFiles(ports);
  return {
    ...files,
    invoke: createToolInvoker(catalog, execute, {
      compare: (scope, pair, request, revision) => {
        if (!offer || request.pluginRecipient)
          return files.invokeCompare(scope, pair, request, (view) => publish(scope, view));
        const tool = catalog.actionGuard?.(compareId, revision);
        return Promise.resolve(
          tool ? offer(scope, pair, request, tool) : { status: "denied", code: "UNAVAILABLE" },
        );
      },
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
      const plan = planPipeline(scope, args, request.key.callId);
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
      return ports.prepareLogs(scope, target.id, checked.container, request, tool.input, final);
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
        ...("command" in checked &&
          request.diagnostic &&
          request.agentSshExec &&
          !request.pluginRecipient && { agentSshExec: {} }),
        delivery: "command" in checked || tool.id === "printenv" ? "private" : "agent",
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
                  template: readTemplate(tool, checked.template),
                  parameters: "parameters" in checked ? checked.parameters : {},
                },
        },
      },
    };
  };
}

export function createCompiledPluginInvoker(
  select: (
    id: string,
    revision: string,
  ) =>
    | CompiledBundle
    | Lease<{ readonly bundle: CompiledBundle | undefined; readonly maxBytes: number }>
    | undefined,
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
    const selected = select(ctx.toolId, ctx.revision);
    const lease = selected && "release" in selected ? selected : undefined;
    const bundle = selected && "entry" in selected ? selected : lease?.value.bundle;
    try {
      if (!bundle) return host.complete({ ok: false, code: "ISOLATION_UNAVAILABLE" });
      const result = await runPlugin(bundle, host, limits);
      return host.complete(
        result.ok && lease && utf8Size(result.stdout) > lease.value.maxBytes
          ? { ok: false, code: "RESPONSE_LIMIT" }
          : result,
      );
    } finally {
      lease?.release();
    }
  };
}
