import { createCommandTurn } from "../agent/command-turn";
import { commandPipelineRevision } from "../pipeline";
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
import type { PipelineLimits } from "../../domain/pipeline";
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
import type { Scope, Session, Target } from "../session";
import { compareId, sshExecId } from "./catalog";
import type { CompiledBundle, createCatalog } from "./catalog";
import type { Lease } from "./refresh";

type Catalog = Pick<ReturnType<typeof createCatalog>, "describe"> &
  Partial<Pick<ReturnType<typeof createCatalog>, "actionGuard" | "subscribe">>;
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
  if (tool.program || tool.allowedArgs) return { status: "denied", code: "UNAVAILABLE" } as const;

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

  const [template] = tool.templates;
  if (!template) return { status: "denied", code: "UNAVAILABLE" } as const;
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
    session,
    argumentPolicy,
  }: {
    argumentPolicy?: Parameters<typeof createCommandTurn>[3];
    session?: Session;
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
    const published = catalog.describe(scope, toolId);
    if (toolId === "_pipeline" || published?.allowedArgs) {
      if (call.key.sessionId !== scope.sessionId || call.key.chatId !== scope.chatId)
        return { status: "denied", code: "DENIED" };
      if (!session || !catalog.subscribe || !session.current(scope))
        return { status: "denied", code: "UNAVAILABLE" };
      const context = session.contextScope(scope.chatId);
      const parentGuard = parent ?? {
        current: () => session.current(scope),
        subscribe: (cancel: () => void) => scope.signal.subscribe(cancel),
      };
      const prepare = createCommandTurn(
        session,
        { describe: catalog.describe, subscribe: catalog.subscribe },
        {
          profileId: call.key.profileId,
          scope: context,
          threadId: call.key.dialogId,
          turnId: call.key.turnId,
        },
        argumentPolicy,
      );
      const prepared = prepare(call.key.callId, { toolId, revision, args: call.args }, parentGuard);
      if (prepared.status !== "prepared") return prepared;
      if (!session.authorizedTargets(scope).has(prepared.input.targetId))
        return { status: "denied", code: "DENIED" };
      if (toolId === "printenv" && (!options.diagnostic || pluginRecipient))
        return { status: "denied", code: "DENIED" };
      const reply = await execute(prepared.scope, {
        key: { ...call.key, actionId },
        utilityVersion: published?.version ?? commandPipelineRevision,
        input: prepared.input,
        guard: prepared.guard,
        preparedCommand: prepared,
        ...(pluginRecipient && { pluginRecipient }),
        ...(options.diagnostic && !pluginRecipient && { diagnostic: true }),
      });
      if (reply.status === "denied") return reply;
      const { output, ...status } = reply;
      return output
        ? {
            ...status,
            output: limitOutput(output, prepared.composition.limits(prepared.input.command)),
          }
        : status;
    }
    const guard = catalog.actionGuard?.(toolId, revision, parent) ?? parent;
    const checkedGuard = (selected: ActionGuard | undefined) =>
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
                (selected.acceptsInput?.(input) ?? true),
            },
          }
        : {};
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
      session: ports.session,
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
  return async (scope, request, final) => {
    const checkedCommand = request.preparedCommand;
    if (checkedCommand) {
      if (checkedCommand.scope !== scope || !checkedCommand.guard.current())
        throw new TypeError("Unavailable checked command");
      const { targetId, command } = checkedCommand.input;
      return {
        facts: ports.facts(scope),
        plan: {
          scope,
          callId: request.key.callId,
          utilityVersion: request.utilityVersion,
          effect: "read",
          delivery: "agent",
          action: {
            kind: "ssh",
            targetIds: [targetId],
            resources: [],
            command: {
              kind: "checked",
              toolId: command.toolId,
              identity: JSON.stringify([command, checkedCommand.composition.ruleKeys]),
            },
          },
        },
      };
    }
    if (
      request.key.actionId !== actionId ||
      !hasFields(request.input, "toolId", "revision", "args") ||
      typeof request.input.toolId !== "string" ||
      typeof request.input.revision !== "string"
    ) {
      throw new TypeError("Invalid tool action");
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
        delivery: "command" in checked ? "private" : "agent",
        action: {
          kind: "ssh",
          targetIds: target ? [target.id] : [],
          resources: [],
          command:
            "command" in checked
              ? checked.command
              : {
                  kind: "template",
                  template: readTemplate(tool, checked.template),
                  parameters: {},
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
