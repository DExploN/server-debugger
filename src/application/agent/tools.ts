import type { ToolCall, ToolSpec, ToolSummary } from "../../contracts/plugin.js";
import { truncateValue } from "../../domain/disclosure.js";
import type { ActionGuard, ActionReply, ToolInvocationOptions } from "../ports.js";
import type { Scope } from "../session.js";

export interface DiagnosticCatalog {
  actionScope?(context: Scope, input: DiagnosticInput): Scope | undefined;
  commandModeCurrent?(scope: Scope, input: DiagnosticInput): (() => boolean) | undefined;
  commandInstructions?(scope: Scope): readonly string[];
  dockerContext?(scope: Scope): {
    readonly settings: readonly {
      alias: string;
      system: boolean;
      docker: boolean;
      dockerRevision: number;
    }[];
    readonly current: (targetId: string) => boolean;
  };
  commandReplay?(scope: Scope, input: DiagnosticInput): (() => boolean) | undefined;
  selectedAliases?(scope: Scope): readonly string[] | undefined;
  search(scope: Scope, query: string): readonly ToolSummary[];
  describe(
    scope: Scope,
    id: string,
  ):
    | (ToolSummary & {
        checkedCommand?: true;
        input: ToolSpec["input"] | { type: "object"; properties: Record<string, unknown> };
      })
    | undefined;
  invokeTool(scope: Scope, call: ToolCall, options: ToolInvocationOptions): Promise<ActionReply>;
}

export interface Binding {
  readonly profileId: string;
  readonly scope: Scope;
  readonly threadId: string;
  readonly turnId: string;
  readonly dockerCurrent?: (targetId: string) => boolean;
}

export function diagnosticCallKey(
  { scope, profileId, threadId, turnId }: Binding,
  callId: string,
): ToolCall["key"] {
  return {
    profileId,
    sessionId: scope.sessionId,
    chatId: scope.chatId,
    dialogId: threadId,
    turnId,
    callId,
  };
}

export type DiagnosticInput =
  | { tool: "search_tools"; query: string }
  | { tool: "describe_tool"; toolId: string }
  | { tool: "execute_tool"; toolId: string; revision: string; args: Record<string, unknown> };

export function toolResponse(success: boolean, value: unknown, maxBytes = 32_768) {
  const { value: clipped, truncated } = truncateValue(JSON.stringify(value), maxBytes);
  const text = truncated ? clipped + "\n[truncated]" : clipped;
  return { success, contentItems: [{ type: "inputText" as const, text }] };
}

export async function handleToolCall(
  catalog: DiagnosticCatalog,
  binding: Binding,
  callId: string,
  input: DiagnosticInput,
  guard: ActionGuard,
) {
  if (!guard.current()) return toolResponse(false, { code: "DENIED" });
  const { scope } = binding;
  switch (input.tool) {
    case "search_tools":
      return toolResponse(true, catalog.search(scope, input.query).slice(0, 20));
    case "describe_tool": {
      const tool = catalog.describe(scope, input.toolId);
      if (!tool) return toolResponse(false, { code: "UNAVAILABLE" });
      const { id, name, description, revision, input: schema } = tool;
      return toolResponse(true, { id, name, description, revision, input: schema });
    }
    case "execute_tool": {
      const tool = catalog.describe(scope, input.toolId);
      if (!tool) return toolResponse(false, { code: "UNAVAILABLE" });
      if (tool.revision !== input.revision) {
        return toolResponse(false, { code: "STALE", message: "Call describe_tool again" });
      }
      const replayCurrent = catalog.commandReplay?.(scope, input);
      const reply = await catalog.invokeTool(
        scope,
        {
          key: diagnosticCallKey(binding, callId),
          toolId: input.toolId,
          revision: input.revision,
          args: input.args,
        },
        { guard, ...(binding.dockerCurrent && { dockerCurrent: binding.dockerCurrent }) },
      );
      const success = reply.status === "ok" && !reply.code;
      const fullOutput = tool.checkedCommand || input.toolId === "ssh-exec";
      return {
        response: toolResponse(
          success,
          reply.code === "STALE" ? { ...reply, message: "Call describe_tool again" } : reply,
          fullOutput ? 800_000 : undefined,
        ),
        ...(reply.code === "OPERATOR_DECLINED" &&
          reply.reason !== undefined && {
            singleResponse: true as const,
          }),
        ...(replayCurrent && { replayCurrent }),
        replay: toolResponse(success, {
          status: reply.status,
          ...(reply.code && { code: reply.code }),
        }),
      };
    }
  }
}
