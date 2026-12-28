import { isDeepStrictEqual } from "node:util";
import { handleToolCall, toolResponse } from "../../application/agent/tools.js";
import type { Binding, DiagnosticCatalog, DiagnosticInput } from "../../application/agent/tools.js";
import type { ActionGuard } from "../../application/ports.js";
import type { Scope } from "../../application/session.js";
import type { DynamicToolSpec, RpcId, ServerRequest } from "./protocol.js";
import type { Transport } from "./transport.js";

const query = { type: "string", maxLength: 256 };
const identifier = { type: "string", minLength: 1, maxLength: 128 };
const args = { type: "object" };
const definitions = {
  search_tools: {
    description: "Find diagnostic utilities by name or description",
    properties: { query },
  },
  describe_tool: {
    description: "Get a diagnostic utility's input schema and current revision",
    properties: { toolId: identifier },
  },
  execute_tool: {
    description:
      "Request execution using the current revision and argument schema from describe_tool",
    properties: { toolId: identifier, revision: identifier, args },
  },
};

export function diagnosticTools(): readonly DynamicToolSpec[] {
  return Object.entries(definitions).map(([name, { description, properties }]) => ({
    type: "function",
    name,
    description,
    inputSchema: {
      type: "object",
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    },
    deferLoading: false,
  }));
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= identifier.maxLength;
}

function parseInput(tool: unknown, input: unknown): DiagnosticInput | undefined {
  if (!record(input)) return;
  const fields = Object.keys(input).length;
  if (
    tool === "search_tools" &&
    fields === 1 &&
    typeof input.query === "string" &&
    input.query.length <= query.maxLength
  ) {
    return { tool, query: input.query };
  }
  if (!isIdentifier(input.toolId)) return;
  if (tool === "describe_tool" && fields === 1) return { tool, toolId: input.toolId };
  if (
    tool === "execute_tool" &&
    fields === 3 &&
    isIdentifier(input.revision) &&
    record(input.args)
  ) {
    try {
      const limit = input.toolId === "ssh-exec" ? 512 * 1024 : 32_768;
      if (Buffer.byteLength(JSON.stringify(input.args)) <= limit) {
        return { tool, toolId: input.toolId, revision: input.revision, args: input.args };
      }
    } catch {
      return;
    }
  }
}

type ThreadBinding = Omit<Binding, "turnId"> & { readonly tools: DiagnosticCatalog };
type Response = ReturnType<typeof toolResponse>;
type Work<Input> = AuthorizedInput<Input> & {
  recipients: Map<RpcId, AbortSignal>;
  cancel: AbortController;
  element: PromiseWithResolvers<Input | undefined>;
  running: boolean;
  replay?: Response;
  replayCurrent?: () => boolean;
};

type AuthorizedInput<Input> = {
  input: Input;
  scope?: Scope;
  modeCurrent?: () => boolean;
};

const refused = toolResponse(false, { code: "DENIED" });
const reused = toolResponse(false, { status: "denied", code: "ID_REUSED" });
const maxCallsPerTurn = 256;
const itemTimeoutMs = 2_000;

export function attachDynamicTools(transport: Transport, thread: ThreadBinding) {
  const tools = attachThreadTools<DiagnosticInput>(transport, thread.threadId, {
    parse: parseInput,
    mismatch: (expected) => (expected.tool === "execute_tool" ? reused : refused),
    scope(input) {
      return thread.tools.actionScope
        ? thread.tools.actionScope(thread.scope, input)
        : thread.scope;
    },
    modeCurrent: (scope, input) => thread.tools.commandModeCurrent?.(scope, input),
    ...(thread.tools.selectedAliases && {
      aliases: () => thread.tools.selectedAliases?.(thread.scope),
    }),
    execute(turnId, callId, input, guard, scope, dockerCurrent) {
      if (!scope) return Promise.resolve(refused);
      return handleToolCall(
        thread.tools,
        { ...thread, scope, turnId, ...(dockerCurrent && { dockerCurrent }) },
        callId,
        input,
        guard,
      );
    },
  });
  const unsubscribe = thread.scope.signal.subscribe(tools.end);
  const close = () => {
    unsubscribe();
    tools.close();
  };
  void transport.closed.then(close, close);
  return {
    ...tools,
    start(
      id: string,
      confirmed = Promise.resolve(true),
      current = () => true,
      dockerCurrent?: Binding["dockerCurrent"],
    ) {
      tools.start(id, confirmed, () => !thread.scope.signal.revoked && current(), dockerCurrent);
    },
    close,
  };
}

export function attachThreadTools<Input>(
  transport: Transport,
  threadId: string,
  handlers: {
    parse(tool: unknown, args: unknown): Input | undefined;
    mismatch?(expected: Input): Response;
    scope?(input: Input): Scope | undefined;
    modeCurrent?(scope: Scope, input: Input): (() => boolean) | undefined;
    aliases?(): readonly string[] | undefined;
    execute(
      turnId: string,
      callId: string,
      input: Input,
      guard: ActionGuard,
      scope?: Scope,
      dockerCurrent?: Binding["dockerCurrent"],
    ): Promise<
      | Response
      | {
          response: Response;
          replay: Response;
          replayCurrent?: () => boolean;
          singleResponse?: true;
        }
    >;
  },
) {
  let turn:
    | {
        id: string;
        confirmed: Promise<boolean>;
        items: Map<string, AuthorizedInput<Input> | undefined>;
        calls: Map<string, Work<Input>>;
        current: () => boolean;
        dockerCurrent: Binding["dockerCurrent"];
      }
    | undefined;
  let closed = false;

  function bind(input: Input): AuthorizedInput<Input> {
    const scope = handlers.scope?.(input);
    const modeCurrent = scope && handlers.modeCurrent?.(scope, input);
    return { input, ...(scope && { scope }), ...(modeCurrent && { modeCurrent }) };
  }

  function end() {
    const current = turn;
    turn = undefined;
    for (const work of current?.calls.values() ?? []) {
      work.cancel.abort();
      work.element.resolve(undefined);
    }
  }

  function respond(id: RpcId, result: Response, deliver?: () => boolean, showAliases = true) {
    try {
      transport.respond(
        id,
        { id, result },
        deliver,
        showAliases && handlers.aliases
          ? (allowed) => {
              const reply = allowed ? result : refused;
              const aliases = handlers.aliases?.();
              return {
                id,
                result:
                  aliases === undefined
                    ? reply
                    : {
                        ...reply,
                        contentItems: [
                          ...reply.contentItems,
                          { type: "inputText", text: JSON.stringify({ selectedAliases: aliases }) },
                        ],
                      },
              };
            }
          : undefined,
      );
    } catch {
      transport.close();
    }
  }

  function receive(rpc: ServerRequest) {
    const { id, params } = rpc;
    const signal = transport.requestSignal(id);
    if (!signal || signal.aborted) return;
    const current = turn;
    if (
      closed ||
      !current ||
      !current.current() ||
      !record(params) ||
      params.threadId !== threadId ||
      params.turnId !== current.id ||
      params.namespace !== null ||
      !isIdentifier(params.callId)
    ) {
      respond(id, refused, undefined, false);
      return;
    }
    const input = handlers.parse(params.tool, params.arguments);
    if (!input) {
      respond(id, refused);
      return;
    }
    const callId = params.callId;
    const turnId = current.id;
    const { confirmed, dockerCurrent } = current;
    let work = current.calls.get(callId);
    if (!work) {
      if (
        current.calls.size >= maxCallsPerTurn ||
        (current.items.has(callId) && !current.items.get(callId))
      ) {
        respond(id, refused);
        return;
      }
      const item = current.items.get(callId);
      if (item && !isDeepStrictEqual(input, item.input)) {
        respond(id, refused);
        return;
      }
      work = {
        ...(item ?? bind(input)),
        recipients: new Map(),
        cancel: new AbortController(),
        element: Promise.withResolvers(),
        running: false,
      };
      current.calls.set(callId, work);
      if (item) work.element.resolve(item.input);
    }
    const { recipients, cancel, element, input: expected, scope } = work;
    if ((handlers.scope && !scope) || scope?.signal.revoked || cancel.signal.aborted) {
      respond(id, refused);
      return;
    }
    const live = () =>
      !scope?.signal.revoked && !cancel.signal.aborted && turn === current && current.current();
    if (!isDeepStrictEqual(input, expected)) {
      respond(id, handlers.mismatch?.(expected) ?? refused, live);
      return;
    }
    if (work.replay) {
      respond(id, work.replay, () => live() && (work.replayCurrent?.() ?? true));
      return;
    }

    const operation = work;
    const withdraw = () => {
      recipients.delete(id);
      if (recipients.size === 0 && !operation.replay) {
        cancel.abort();
        element.resolve(undefined);
      }
    };
    recipients.set(id, signal);
    signal.addEventListener("abort", withdraw, { once: true });
    if (work.running) return;
    work.running = true;
    const active = () => live() && recipients.size > 0;
    const unsubscribe = scope?.signal.subscribe(() => {
      cancel.abort();
      element.resolve(undefined);
    });
    const guard: ActionGuard = {
      current: active,
      afterStart: active,
      subscribe(revoke) {
        if (active()) cancel.signal.addEventListener("abort", revoke, { once: true });
        else revoke();
        return () => cancel.signal.removeEventListener("abort", revoke);
      },
    };
    async function execute() {
      const timer = setTimeout(() => element.resolve(undefined), itemTimeoutMs);
      const item = await element.promise.finally(() => clearTimeout(timer));
      if (
        !item ||
        !isDeepStrictEqual(item, expected) ||
        !(await confirmed) ||
        !active() ||
        operation.modeCurrent?.() === false
      ) {
        return refused;
      }
      return handlers.execute(turnId, callId, expected, guard, scope, dockerCurrent);
    }
    void execute()
      .catch(() => refused)
      .finally(unsubscribe)
      .then((outcome) => {
        const result = "response" in outcome ? outcome.response : outcome;
        if (active()) {
          operation.replay = "replay" in outcome ? outcome.replay : result;
          if ("replayCurrent" in outcome && outcome.replayCurrent)
            operation.replayCurrent = outcome.replayCurrent;
        }
        for (const [recipientId, signal] of recipients) {
          if (!signal.aborted) {
            if (active()) {
              const reply =
                "replay" in outcome && outcome.singleResponse && recipientId !== id
                  ? outcome.replay
                  : result;
              respond(
                recipientId,
                reply,
                () => live() && (recipientId === id || (operation.replayCurrent?.() ?? true)),
              );
            } else respond(recipientId, refused);
          }
        }
      })
      .catch(() => transport.close());
  }

  const detach = transport.onFrame((_connection, frame) => {
    if (!("method" in frame)) return;
    if (frame.method === "item/tool/call" && "id" in frame) {
      try {
        receive(frame);
      } catch {
        respond(frame.id, refused, undefined, false);
      }
      return;
    }
    if (
      (frame.method !== "item/started" && frame.method !== "item/completed") ||
      "id" in frame ||
      !turn
    )
      return;
    const { params } = frame;
    if (!record(params) || params.threadId !== threadId || params.turnId !== turn.id) return;
    const { item } = params;
    if (
      !record(item) ||
      item.type !== "dynamicToolCall" ||
      item.namespace !== null ||
      !isIdentifier(item.id)
    )
      return;
    const work = turn.calls.get(item.id);
    if (frame.method === "item/completed") {
      if (item.status !== "completed" && item.status !== "failed") return;
      if (turn.items.has(item.id) || turn.items.size < maxCallsPerTurn) {
        turn.items.set(item.id, undefined);
      }
      if (work && (item.status === "failed" || !work.replay)) {
        work.cancel.abort();
        work.element.resolve(undefined);
      }
      return;
    }
    if (item.status !== "inProgress") return;
    const input = handlers.parse(item.tool, item.arguments);
    if (!input || turn.items.has(item.id) || turn.items.size >= maxCallsPerTurn) return;
    turn.items.set(item.id, work ? { input } : bind(input));
    work?.element.resolve(input);
  });
  function close() {
    if (closed) return;
    closed = true;
    detach();
    end();
  }
  void transport.closed.then(close, close);
  return {
    start(
      id: string,
      confirmed = Promise.resolve(true),
      current = () => true,
      dockerCurrent?: Binding["dockerCurrent"],
    ) {
      end();
      if (!closed && current())
        turn = { id, confirmed, items: new Map(), calls: new Map(), current, dockerCurrent };
    },
    end,
    close,
  };
}
