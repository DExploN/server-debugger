import type { PluginInvocation, PluginRunReply } from "../../contracts/plugin-runtime";
import type { SdkToolSpec, ToolCall } from "../../contracts/plugin";
import type {
  FormSpec,
  FormValues,
  Scalar,
  SdkCapability,
  SdkMessage,
  SdkReply,
} from "../../contracts/sdk";
import { truncateValue, utf8Size } from "../../domain/disclosure";
import { publicValue } from "../audit-fields";
import type { createFiles } from "../files";
import type { ActionGuard, ActionReply, DeliveredOutput } from "../ports";
import type { createResults } from "../results";
import { capResultData } from "../results";
import type { Scope, Session } from "../session";
import { catId, compareId, sshExecId } from "./catalog";
import type { createCatalog } from "./catalog";
import { createForms } from "./forms";
import type { FormPorts } from "./forms";
import type { createToolInvoker } from "./invoke";
import { commandCalls, parseCommandInput } from "../command-input";
import { commandPipelineRevision } from "../pipeline";
import { matchesToolInput, parseSdk } from "./sdk-input";

type CallKey = ToolCall["key"];
type Args = Readonly<Record<string, Scalar>>;
const denied = Object.freeze({ ok: false, code: "DENIED" } as const);
const invalid = Object.freeze({ ok: false, code: "INVALID" } as const);
const failed = Object.freeze({ ok: false, code: "FAILED" } as const);

export interface Invocation {
  readonly scope: Scope;
  readonly toolId: string;
  readonly revision: string;
}

interface Access {
  readonly revision: object;
  readonly capabilities: readonly SdkCapability[];
}

export interface SdkPorts {
  readonly session: Pick<Session, "current">;
  readonly catalog: Pick<ReturnType<typeof createCatalog>, "describe"> &
    Partial<Pick<ReturnType<typeof createCatalog>, "subscribe">>;
  readonly invokeTool: ReturnType<typeof createToolInvoker>;
  readonly files: Pick<ReturnType<typeof createFiles>, "copy">;
  readonly results: Pick<
    ReturnType<typeof createResults>,
    "save" | "read" | "filterRows" | "reference" | "saveReference"
  >;
  readonly forms: FormPorts;
  readonly maxCalls: number;
  readonly maxDepth: number;
  access(scope: Scope): Access | undefined;
  authorize(scope: Scope, key: CallKey): boolean;
  describe(scope: Scope, toolId: string): SdkToolSpec | undefined;
  /** Announces access, registry and operator binding changes. */
  onChange(scope: Scope, notify: () => void): () => void;
  run(ctx: Invocation, args: Args, host: CompiledInvocation): Promise<SdkReply | undefined>;
  showTable(scope: Scope, resultId: string): void;
}

export interface CompiledInvocation extends PluginInvocation {
  complete(result: PluginRunReply): SdkReply;
}

interface Tree {
  readonly key: CallKey;
  readonly accessRevision: object;
  used: number;
}

interface State {
  readonly ctx: Invocation;
  readonly tree: Tree;
  readonly path: readonly State[];
  readonly grants: ReadonlySet<SdkCapability>;
  readonly closed: Set<() => void>;
  active: boolean;
  requestsOpen: boolean;
  running: boolean;
  compiled: boolean;
}

const capabilities = {
  commandRevision: "ssh",
  ssh: "ssh",
  invoke: "invoke",
  proposeSsh: "ssh-proposal",
  readFile: "files",
  compare: "files",
  writeFile: "files",
  runPipeline: "pipeline",
  form: "form",
  editor: "editor",
  table: "table",
  read: "results",
  save: "results",
  filter: "results",
} satisfies Record<SdkMessage["op"], SdkCapability>;
const fileCommands = new Set(["cat", "ls", "grep", "head", "tail", "sort"]);

function actionReply(reply: ActionReply): SdkReply {
  if (reply.status === "denied") {
    const { code } = reply;
    return code === "INVALID" || code === "STALE" ? { ok: false, code } : denied;
  }
  let budget = 32768;
  let truncated = reply.output?.truncated === true;
  function take(field: DeliveredOutput["stdout"]) {
    const value = publicValue(field);
    if (value === undefined) return;
    const clipped = truncateValue(value, budget);
    budget -= utf8Size(clipped.value);
    truncated ||= clipped.truncated;
    return clipped.value;
  }
  const stdout = take(reply.output?.stdout);
  const stderr = take(reply.output?.stderr);
  return {
    ok: true,
    status: reply.status,
    ...(stdout !== undefined && { stdout }),
    ...(stderr !== undefined && { stderr }),
    ...(truncated && { truncated: true }),
    ...(reply.comparison && { comparison: reply.comparison }),
    ...(reply.result && { result: capResultData(reply.result, 32768) }),
  };
}

function freezeReply(value: object): void {
  for (const item of Object.values(value) as unknown[]) {
    if (item !== null && typeof item === "object") freezeReply(item);
  }
  Object.freeze(value);
}

export function createSdk(ports: SdkPorts) {
  if (
    !Number.isSafeInteger(ports.maxCalls) ||
    ports.maxCalls < 1 ||
    !Number.isSafeInteger(ports.maxDepth) ||
    ports.maxDepth < 0 ||
    ports.maxDepth > 32
  )
    throw new RangeError("Invalid SDK limits");

  const states = new WeakMap<Invocation, State>();
  const replies = new WeakMap<SdkReply, { owner: State; guard: ActionGuard | undefined }>();
  function onChange(scope: Scope, notify: () => void) {
    const access = ports.onChange(scope, notify);
    const catalog = ports.catalog.subscribe?.(notify);
    return () => {
      access();
      catalog?.();
    };
  }
  const forms = createForms(ports.forms, ports.results, onChange);

  function createInvocation(
    scope: Scope,
    tool: SdkToolSpec,
    tree: Tree,
    access: Access,
    parent?: State,
  ) {
    const ctx = Object.freeze({ scope, toolId: tool.id, revision: tool.revision });
    const state: State = {
      ctx,
      tree,
      path: parent ? [...parent.path, parent] : [],
      grants: new Set(
        tool.capabilities.filter(
          (cap) => access.capabilities.includes(cap) && (!parent || parent.grants.has(cap)),
        ),
      ),
      closed: new Set(),
      active: true,
      requestsOpen: true,
      running: false,
      compiled: false,
    };
    states.set(ctx, state);
    return ctx;
  }

  function begin(
    scope: Scope,
    key: CallKey,
    toolId: string,
    revision: string,
  ): Invocation | undefined {
    if (
      scope.sessionId !== key.sessionId ||
      scope.chatId !== key.chatId ||
      !ports.session.current(scope) ||
      !ports.authorize(scope, key)
    )
      return;
    const access = ports.access(scope);
    const tool = ports.describe(scope, toolId);
    if (!access || tool?.id !== toolId || tool.revision !== revision) return;
    return createInvocation(
      scope,
      tool,
      { key: Object.freeze({ ...key }), accessRevision: access.revision, used: 0 },
      access,
    );
  }

  function end(ctx: Invocation): void {
    const state = states.get(ctx);
    if (!state?.active) return;
    state.active = false;
    notifyClosed(state);
    state.closed.clear();
  }

  function notifyClosed(state: State) {
    for (const cancel of state.closed) cancel();
  }

  function guardFor(
    state: State,
    required: readonly SdkCapability[],
    completion = false,
  ): ActionGuard {
    const { scope } = state.ctx;
    const path = [...state.path, state];
    let lost = false;
    function valid(afterStart: boolean): boolean {
      try {
        const access = ports.access(scope);
        return (
          !!access &&
          ports.session.current(scope) &&
          ports.authorize(scope, state.tree.key) &&
          access.revision === state.tree.accessRevision &&
          required.every((cap) => access.capabilities.includes(cap)) &&
          path.every((step, index) => {
            const retained = step.compiled && (completion || afterStart);
            const tool = retained ? undefined : ports.describe(scope, step.ctx.toolId);
            const allowed = (cap: SdkCapability) =>
              step.grants.has(cap) && (retained || tool?.capabilities.includes(cap) === true);
            return (
              step.active &&
              (step.requestsOpen || (completion && step === state)) &&
              (retained || (tool?.id === step.ctx.toolId && tool.revision === step.ctx.revision)) &&
              required.every(allowed) &&
              (index === path.length - 1 ||
                (allowed("invoke") && access.capabilities.includes("invoke")))
            );
          })
        );
      } catch {
        return false;
      }
    }
    function current(): boolean {
      lost ||= !valid(false);
      return !lost;
    }
    return {
      current,
      afterStart: () => valid(true),
      subscribe(cancel) {
        const revoke = () => {
          if (!current()) cancel();
        };
        for (const step of path) step.closed.add(revoke);
        const scopeSub = scope.signal.subscribe(revoke);
        let accessSub: (() => void) | undefined;
        function unsubscribe() {
          for (const step of path) step.closed.delete(revoke);
          scopeSub();
          accessSub?.();
        }
        try {
          accessSub = onChange(scope, revoke);
          revoke();
          return unsubscribe;
        } catch (error) {
          unsubscribe();
          throw error;
        }
      },
    };
  }

  async function dispatch(
    state: State,
    message: SdkMessage,
    key: CallKey,
    guard: ActionGuard,
  ): Promise<SdkReply> {
    const { scope, toolId, revision } = state.ctx;
    async function invoke(id: string, args: unknown, fixedRevision?: string) {
      const tool = ports.catalog.describe(scope, id);
      const selected = fixedRevision ?? tool?.revision;
      if (selected === undefined || !guard.current()) return denied;
      const reply = await ports.invokeTool(
        scope,
        { toolId: id, revision: selected, key, args },
        { guard, pluginRecipient: { owner: state.ctx } },
      );
      return actionReply(reply);
    }

    switch (message.op) {
      case "commandRevision": {
        if (message.toolId === "_pipeline") return { ok: true, revision: commandPipelineRevision };
        const tool = ports.catalog.describe(scope, message.toolId);
        return tool?.allowedArgs && tool.capabilities.includes("ssh") && tool.id !== "printenv"
          ? { ok: true, revision: tool.revision }
          : denied;
      }
      case "invoke": {
        const child = ports.describe(scope, message.toolId);
        const access = ports.access(scope);
        if (!child || child.id !== message.toolId || !access || !guard.current()) return denied;
        if (!matchesToolInput(child.input, message.args)) return invalid;
        const ctx = createInvocation(scope, child, state.tree, access, state);
        return run(ctx, message.args);
      }
      case "ssh": {
        const tool = ports.catalog.describe(scope, message.toolId);
        if (!tool?.allowedArgs || !tool.capabilities.includes("ssh")) return denied;
        return invoke(tool.id, message.args, message.revision);
      }
      case "proposeSsh": {
        const { target, command, purpose, details } = message;
        return invoke(sshExecId, { target, command, purpose, details });
      }
      case "readFile":
        return invoke(catId, { target: message.target, args: [message.path] });
      case "compare":
        return invoke(compareId, {
          from_server_id: message.from.serverId,
          from_path: message.from.path,
          to_server_id: message.to.serverId,
          to_path: message.to.path,
        });
      case "writeFile":
        return actionReply(
          await ports.files.copy(scope, message.diffId, {
            key: { ...key, actionId: "sdk-file-copy" },
            guard,
          }),
        );
      case "runPipeline":
        return invoke("_pipeline", message.args, message.revision);
      case "editor":
      case "form": {
        const form = await forms.requestForm(
          { scope, toolId, revision, callId: key.callId, guard },
          message.schema,
          message.op,
        );
        return form ? { ok: true, form } : denied;
      }
      case "read": {
        const result = ports.results.read(scope, message.resultId, { kind: "plugin" });
        return result.kind === "denied" || result.kind === "page"
          ? denied
          : { ok: true, result: capResultData(result, 32768) };
      }
      case "filter": {
        const resultId = ports.results.filterRows(scope, message.resultId, message.pattern);
        return resultId ? { ok: true, resultId } : denied;
      }
      case "save": {
        const resultId = ports.results.saveReference(scope, message.resultId);
        return resultId ? { ok: true, resultId } : denied;
      }
      case "table":
        if (!ports.results.reference(scope, message.resultId) || !guard.current()) return denied;
        ports.showTable(scope, message.resultId);
        return { ok: true };
    }
  }

  async function run(ctx: Invocation, args: Args): Promise<SdkReply> {
    const state = states.get(ctx);
    if (!state?.active || !state.requestsOpen || state.running) return denied;
    state.running = true;
    const lifecycle = guardFor(state, [], true);
    try {
      if (!lifecycle.current()) return denied;
      const tool = ports.catalog.describe(ctx.scope, ctx.toolId);
      if (tool?.program) {
        if (tool.revision !== ctx.revision || !matchesToolInput(tool.input, args)) return invalid;
        state.compiled = true;
      }
      const reply = await ports.run(ctx, args, {
        args,
        current: () => lifecycle.current(),
        subscribe: (stop) => lifecycle.subscribe(stop),
        handleSdk: (message) => handleSdk(ctx, message),
        revoke() {
          state.requestsOpen = false;
          notifyClosed(state);
        },
        complete(result) {
          if (!lifecycle.current()) return denied;
          return issue(
            state,
            result.ok
              ? { ok: true, stdout: result.stdout }
              : {
                  ok: false,
                  code: result.code,
                },
            lifecycle,
          );
        },
      });
      if (!reply) return { ok: true };
      const issued = replies.get(reply);
      if (!issued || issued.owner !== state) return failed;
      return issued.guard?.current() === false ? denied : reply;
    } finally {
      end(ctx);
    }
  }

  async function handleSdk(ctx: Invocation, raw: unknown): Promise<SdkReply> {
    const state = states.get(ctx);
    if (!state?.active || !state.requestsOpen) return denied;
    const message = parseSdk(raw);
    if (!message) return issue(state, invalid);
    if (
      message.op === "invoke" &&
      (state.path.length >= ports.maxDepth ||
        [...state.path, state].some(({ ctx }) => ctx.toolId === message.toolId))
    )
      return issue(state, { ok: false, code: "DEPTH" });
    const pipelineRevision =
      message.op === "commandRevision" &&
      (message.toolId === "_pipeline" || !state.grants.has("ssh"));
    const required: SdkCapability[] = [pipelineRevision ? "pipeline" : capabilities[message.op]];
    if (
      message.op === "runPipeline" ||
      pipelineRevision ||
      ((message.op === "ssh" || message.op === "commandRevision") &&
        fileCommands.has(message.toolId))
    )
      required.push("files");
    if (message.op === "ssh") {
      const command = parseCommandInput({
        toolId: message.toolId,
        revision: message.revision,
        args: message.args,
      });
      if (command && [...commandCalls(command.command)].length > 1)
        required.push("pipeline", "files");
    }
    const guard = guardFor(state, required);
    if (!guard.current()) return issue(state, denied);
    if (state.tree.used >= ports.maxCalls) return issue(state, { ok: false, code: "BUDGET" });
    const key = {
      ...state.tree.key,
      callId: JSON.stringify(["sdk", state.tree.key.callId, ++state.tree.used]),
    };
    try {
      const reply = await dispatch(state, message, key, guard);
      if (guard.current()) return issue(state, reply, guard);
      return issue(
        state,
        reply.ok && reply.status === "unknown" ? { ok: true, status: "unknown" } : denied,
      );
    } catch {
      return issue(state, guard.current() ? failed : denied);
    }
  }

  function issue(state: State, reply: SdkReply, guard?: ActionGuard) {
    // Allocate one envelope per call. Nested execution can return only its own broker replies.
    const issued = { ...reply };
    freezeReply(issued);
    replies.set(issued, { owner: state, guard });
    return issued;
  }

  return {
    begin,
    end,
    run,
    handleSdk,
    async requestForm(ctx: Invocation, schema: FormSpec): Promise<FormValues> {
      const reply = await handleSdk(ctx, { op: "form", schema });
      if (reply.ok && reply.form) return reply.form;
      throw new Error(reply.ok ? "FAILED" : reply.code);
    },
    answerForm: forms.answer,
    cancelForm: forms.cancel,
  };
}
