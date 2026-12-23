import type { ToolCall, ToolSpec } from "../../contracts/plugin";
import { truncateValue, utf8Size } from "../../domain/disclosure";
import type { Facts } from "../../domain/policy";
import { publicValue } from "../audit-fields";
import type { ActionReply, ActionRequest, DeliveredOutput, ExecutionPorts } from "../ports";
import type { Scope, Target } from "../session";
import type { createCatalog } from "./catalog";

type Catalog = Pick<ReturnType<typeof createCatalog>, "describe">;
const actionId = "tool";

function hasFields<K extends string>(value: unknown, ...keys: K[]): value is Record<K, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor !== undefined && Object.hasOwn(descriptor, "value");
    })
  );
}

function validate(catalog: Catalog, scope: Scope, id: string, revision: string, args: unknown) {
  const tool = catalog.describe(scope, id);
  if (!tool) return { status: "denied", code: "UNAVAILABLE" } as const;
  if (revision !== tool.revision) return { status: "denied", code: "STALE" } as const;

  const [template] = tool.templates;
  if (!template) return { status: "denied", code: "UNAVAILABLE" } as const;
  const field = tool.input[template.target];
  const alias = hasFields(args, template.target) ? args[template.target] : undefined;
  // The catalog only publishes one required string field, used to resolve the logical target.
  if (
    field?.type !== "string" ||
    typeof alias !== "string" ||
    alias.trim().length === 0 ||
    alias.includes("\0") ||
    alias.length < field.minLength ||
    alias.length > field.maxLength
  ) {
    return { status: "denied", code: "INVALID" } as const;
  }

  return { tool, template, alias };
}

function limitOutput(output: DeliveredOutput, tool: ToolSpec): DeliveredOutput {
  let remaining = tool.result.maxBytes;
  let truncated = output.truncated === true;

  function take(field: DeliveredOutput["stdout"]) {
    const value = publicValue(field);
    if (value === undefined) return undefined;
    const clipped = truncateValue(value, remaining);
    remaining -= utf8Size(clipped.value);
    truncated ||= clipped.truncated;
    return { value: clipped.value, sources: ["public"] as const };
  }

  const stdout = tool.streams.includes("stdout") ? take(output.stdout) : undefined;
  const stderr = tool.streams.includes("stderr") ? take(output.stderr) : undefined;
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
) {
  return async (scope: Scope, call: ToolCall): Promise<ActionReply> => {
    const checked = validate(catalog, scope, call.toolId, call.revision, call.args);
    if ("code" in checked) return checked;
    const { tool, template, alias } = checked;
    const reply = await execute(scope, {
      key: { ...call.key, actionId },
      utilityVersion: tool.version,
      input: { toolId: tool.id, revision: tool.revision, args: { [template.target]: alias } },
    });
    if (reply.status === "denied") return reply;

    const { output, result: _result, ...status } = reply;
    return output ? { ...status, output: limitOutput(output, tool) } : status;
  };
}

export function createToolPreparation(
  catalog: Catalog,
  ports: {
    resolveTarget(alias: string): Target | undefined;
    facts(scope: Scope): Facts;
  },
): ExecutionPorts["prepareAction"] {
  return async (scope, request) => {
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
    if ("code" in checked || checked.tool.version !== request.utilityVersion) {
      throw new TypeError("Unavailable tool action");
    }
    const { tool, template, alias } = checked;
    const target = ports.resolveTarget(alias);
    return {
      facts: ports.facts(scope),
      plan: {
        scope,
        callId: request.key.callId,
        utilityVersion: tool.version,
        effect: "read",
        delivery: "agent",
        action: {
          kind: "ssh",
          targetIds: target ? [target.id] : [],
          resources: [],
          command: {
            kind: "template",
            template: {
              utilityId: tool.id,
              executable: template.executable,
              args: template.args,
              description: tool.description,
              effect: "read",
            },
            parameters: {},
          },
        },
      },
    };
  };
}
