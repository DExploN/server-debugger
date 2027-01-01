import { isDeepStrictEqual } from "node:util";
import type {
  AgentConnection,
  AgentInput,
  InputDelivery,
} from "../../application/agent/session.js";
import type { DiagnosticCatalog } from "../../application/agent/tools.js";
import type { Scope } from "../../application/session.js";
import { codexFrameBytes } from "./transport.js";
import {
  isAgentId,
  isAgentInput,
  maxTurnMessages,
  type DiagnosticRefusal,
} from "../../contracts/agent.js";
import { isSessionIdentifier, maxModels, type ModelView } from "../../contracts/session.js";
import { attachDynamicTools, diagnosticTools } from "./dynamic.js";
import { projectEvent, projectTurn, selectedTargetsPrefix } from "./history.js";
import type { AgentContext, PreparedCodex } from "./process.js";
import { decodeResult, projectThreadId } from "./protocol.js";
import type { ClientRequest, RpcReply } from "./protocol.js";
import { McpUnavailable } from "./project-mcp.js";
import { hasDiagnosticDenials } from "./project-policy.js";
import { SettingsRefusal, WorkspaceRefusal } from "./settings.js";
import { selfCheck } from "./self-check.js";
import { systemPrompt } from "./system-prompt.js";
import { CodexVersionError } from "./version.js";

export type { AgentContext } from "./process.js";

type ErrorCode =
  | "ISOLATION_UNVERIFIED"
  | "AUTH_REQUIRED"
  | "AUTH_UNVERIFIED"
  | "POLICY_UNVERIFIED"
  | "DENIED"
  | "TURN_FAILED";

const messages: Record<ErrorCode, string> = {
  ISOLATION_UNVERIFIED: "Codex operating system isolation could not be confirmed",
  AUTH_REQUIRED: "Sign in to Codex with ChatGPT.",
  AUTH_UNVERIFIED: "Codex subscription status could not be verified",
  POLICY_UNVERIFIED: "Codex diagnostic policy could not be verified",
  DENIED: "This operation is unavailable in the current Codex session",
  TURN_FAILED: "The Codex turn could not be started",
};

export class CodexError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly cleanupFailed = false,
    message = messages[code],
    readonly refusal?: DiagnosticRefusal,
  ) {
    super(message);
  }
}

class TurnRefused extends CodexError {
  constructor(readonly reason: "ended" | "stale" | "refused" = "refused") {
    super("TURN_FAILED");
  }
}

export type AgentPort = Readonly<{
  closed: Promise<void>;
  resume(threadId: string): Promise<never>;
  close(): Promise<void>;
}>;

export type VerifiedSession = Readonly<
  Omit<AgentConnection, "startTurn" | "restore"> & {
    startTurn(
      text: string,
      authorized?: () => boolean,
      selection?: Parameters<AgentConnection["startTurn"]>[2],
    ): ReturnType<AgentConnection["startTurn"]>;
  }
>;

const states = new WeakMap<
  AgentPort,
  {
    verify(model?: string): Promise<VerifiedSession>;
    listModels(): Promise<readonly ModelView[]>;
  }
>();

export type DiagnosticContext = {
  readonly scope: Scope;
  readonly profileId: string;
  readonly tools: DiagnosticCatalog;
};

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CodexError("POLICY_UNVERIFIED");
  }
  return value as Record<string, unknown>;
}

function same(actual: unknown, expected: unknown) {
  if (!isDeepStrictEqual(actual, expected)) throw new CodexError("POLICY_UNVERIFIED");
}

export async function openAgent(
  context: AgentContext,
  diagnostic?: DiagnosticContext,
  openingCurrent = () => true,
  signal?: AbortSignal,
): Promise<AgentPort> {
  const binding = diagnostic && { ...diagnostic };
  let prepared: PreparedCodex | undefined;
  try {
    prepared = await context.prepare(openingCurrent);
  } catch (error) {
    if (error instanceof McpUnavailable)
      throw new CodexError("ISOLATION_UNVERIFIED", false, "MCP unavailable", {
        code: "MCP_UNAVAILABLE",
      });
    if (error instanceof SettingsRefusal)
      throw new CodexError("ISOLATION_UNVERIFIED", false, undefined, error.refusal);
    if (error instanceof WorkspaceRefusal)
      throw new CodexError("ISOLATION_UNVERIFIED", false, error.message, {
        code: error.code,
        workspace: error.workspace,
      });
    if (error instanceof CodexVersionError) {
      console.error(error.message);
      throw new CodexError("ISOLATION_UNVERIFIED", false, error.message);
    }
    throw new CodexError("ISOLATION_UNVERIFIED", false);
  }
  if (!prepared) throw new CodexError("ISOLATION_UNVERIFIED");
  const { cwd, codexHome, policy, version } = prepared;
  let connection: ReturnType<PreparedCodex["start"]>;
  try {
    if (!openingCurrent()) throw new CodexError("DENIED");
    connection = prepared.start();
  } catch {
    const cleanupFailed = await Promise.resolve()
      .then(() => prepared.close())
      .then(
        () => false,
        () => true,
      );
    throw new CodexError(openingCurrent() ? "ISOLATION_UNVERIFIED" : "DENIED", cleanupFailed);
  }

  let closed = false;
  let closing: Promise<void> | undefined;
  let nextId = 0;
  let tools: ReturnType<typeof attachDynamicTools> | undefined;
  let unsubscribeScope: (() => void) | undefined;
  const { transport } = connection;
  const completion = Promise.withResolvers<void>();
  completion.promise.catch(() => {});
  function cancel() {
    void port.close().catch(() => {});
  }
  const port: AgentPort = Object.freeze({
    closed: completion.promise,
    async resume() {
      throw new CodexError("DENIED");
    },
    close() {
      closed = true;
      tools?.close();
      unsubscribeScope?.();
      signal?.removeEventListener("abort", cancel);
      if (!closing) {
        closing = Promise.resolve()
          .then(() => connection.close())
          .catch(() => {
            throw new CodexError("ISOLATION_UNVERIFIED");
          });
        closing.then(
          () => completion.resolve(),
          (error: unknown) => completion.reject(error),
        );
        transport.close();
      }
      return closing;
    },
  });
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  transport.closed.then(() => port.close()).catch(() => {});
  unsubscribeScope = binding?.scope.signal.subscribe(() => {
    void port.close().catch(() => {});
  });

  async function rpc(
    request: OmitId<ClientRequest>,
    errorCode: ErrorCode,
    current?: () => boolean,
    beforeWrite?: () => boolean,
  ) {
    if (closed || current?.() === false) throw new CodexError("DENIED");
    try {
      const frame = { ...request, id: nextId++ } as ClientRequest;
      const response: RpcReply = await transport.request(
        frame,
        () => policy.current() && current?.() !== false && beforeWrite?.() !== false,
      );
      if (!policy.current()) throw new CodexError("DENIED");
      if (response.id !== frame.id) throw new CodexError(errorCode);
      if ("error" in response) {
        if (
          request.method === "thread/start" &&
          response.error.message.includes("required MCP servers failed to initialize:")
        )
          throw new McpUnavailable();
        if (request.method === "turn/start" && response.error.code === -32602)
          throw new TurnRefused();
        if (request.method === "turn/steer" && response.error.code === -32600) {
          const { message } = response.error;
          if (message === "no active turn to steer") throw new TurnRefused("ended");
          const prefix =
            "expected active turn id `" + request.params.expectedTurnId + "` but found `";
          const found = message.slice(prefix.length, -1);
          if (
            message === prefix + found + "`" &&
            isAgentId(found) &&
            !found.includes("`") &&
            found !== request.params.expectedTurnId
          )
            throw new TurnRefused("stale");
        }
        throw new CodexError(errorCode);
      }
      return record(decodeResult(frame.method, response.result));
    } catch (error) {
      if (error instanceof McpUnavailable)
        throw new CodexError(errorCode, false, "MCP unavailable", { code: "MCP_UNAVAILABLE" });
      if (error instanceof TurnRefused) throw error;
      throw new CodexError(
        errorCode,
        false,
        undefined,
        request.method === "thread/start" ? { code: "POLICY_UNVERIFIED" } : undefined,
      );
    }
  }

  async function checkPolicy(current?: () => boolean) {
    const config = await rpc(
      { method: "config/read", params: { cwd, includeLayers: true } },
      "POLICY_UNVERIFIED",
      current,
    );
    if (!Array.isArray(config.layers)) throw new CodexError("POLICY_UNVERIFIED");
    const projects = config.layers.filter((layer) => record(record(layer).name).type === "project");
    if (projects.length !== 1) throw new CodexError("POLICY_UNVERIFIED");
    const project = record(projects[0]);
    same(record(project.name).dotCodexFolder, cwd + "/.codex");
    if (project.disabledReason != null) throw new CodexError("POLICY_UNVERIFIED");
    const source = record(project.config);
    const effective = record(config.config);
    for (const layer of [source, effective]) {
      same(layer.default_permissions, "diagnostic");
      if (!hasDiagnosticDenials(layer.permissions)) throw new CodexError("POLICY_UNVERIFIED");
    }
    const { features, shell_environment_policy, permissions, ...top } = policy.flags;
    for (const [key, value] of Object.entries(top)) same(effective[key], value);
    for (const [key, value] of Object.entries(features))
      same(record(effective.features)[key], value);
    same(effective.chatgpt_base_url, "https://chatgpt.com/backend-api/");
    same(effective.openai_base_url, null);
    if (Object.hasOwn(record(effective.model_providers), "openai"))
      throw new CodexError("POLICY_UNVERIFIED");
    same(effective.mcp_servers, policy.mcp.effective);
    if (effective.sandbox_mode !== null) same(effective.sandbox_mode, "read-only");
    const environment = record(effective.shell_environment_policy);
    if (shell_environment_policy)
      same(environment.include_only, shell_environment_policy.include_only);
    if (environment.experimental_use_profile === true || environment.set != null)
      throw new CodexError("POLICY_UNVERIFIED");
    const profile = record(record(effective.permissions).diagnostic);
    for (const [path, mode] of Object.entries(permissions.diagnostic.filesystem))
      same(record(profile.filesystem)[path], mode);

    const limits = await rpc(
      { method: "configRequirements/read", params: {} },
      "POLICY_UNVERIFIED",
      current,
    );
    if (limits.requirements !== null) {
      const requirements = record(limits.requirements);
      if (requirements.hooks != null || requirements.mcpServers != null)
        throw new CodexError("POLICY_UNVERIFIED");
    }
  }

  try {
    transport.onFrame((_epoch, frame) => {
      if (!tools && "id" in frame && "method" in frame) {
        transport.respond(frame.id, { id: frame.id, error: { code: -32601, message: "Denied" } });
      }
    });
    const hello = await rpc(
      {
        method: "initialize",
        params: {
          clientInfo: { name: "server_debugger", title: null, version: "0" },
          capabilities: { experimentalApi: true, requestAttestation: false },
        },
      },
      "POLICY_UNVERIFIED",
      openingCurrent,
    );
    same(hello.codexHome, codexHome);
    same(hello.platformOs, "linux");
    same(hello.platformFamily, "unix");
    if (
      typeof hello.userAgent !== "string" ||
      !hello.userAgent.startsWith(`server_debugger/${version} `)
    ) {
      throw new CodexError("POLICY_UNVERIFIED");
    }
  } catch (error) {
    const cleanupFailed = await port.close().then(
      () => false,
      () => true,
    );
    if (error instanceof CodexError && !cleanupFailed) throw error;
    throw new CodexError(
      error instanceof CodexError ? error.code : "POLICY_UNVERIFIED",
      cleanupFailed,
    );
  }

  let verification: Promise<VerifiedSession> | undefined;
  states.set(port, {
    verify(model) {
      if (closed) return Promise.reject(new CodexError("DENIED"));
      verification ??= verify(model).catch(async (error: unknown) => {
        await port.close().catch(() => {});
        throw error;
      });
      return verification;
    },
    async listModels() {
      await checkPolicy(openingCurrent);
      await verifyAccount();
      const models = new Map<string, ModelView>();
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await rpc(
          { method: "model/list", params: { includeHidden: false, ...(cursor && { cursor }) } },
          "POLICY_UNVERIFIED",
          openingCurrent,
        );
        if (!Array.isArray(page.data)) throw new CodexError("POLICY_UNVERIFIED");
        for (const entry of page.data as unknown[]) {
          const {
            model,
            displayName,
            isDefault,
            hidden,
            supportedReasoningEfforts,
            defaultReasoningEffort,
          } = record(entry);
          if (hidden === true) continue;
          const levels = Array.isArray(supportedReasoningEfforts)
            ? supportedReasoningEfforts.map((option: unknown) => record(option).reasoningEffort)
            : [];
          if (
            !isSessionIdentifier(model) ||
            !isSessionIdentifier(displayName) ||
            !levels.every(isSessionIdentifier) ||
            !isSessionIdentifier(defaultReasoningEffort) ||
            !levels.includes(defaultReasoningEffort)
          )
            throw new CodexError("POLICY_UNVERIFIED");
          if (!models.has(model))
            models.set(model, {
              id: model,
              displayName,
              isDefault: isDefault === true,
              levels,
              recommended: defaultReasoningEffort,
            });
          if (models.size > maxModels) throw new CodexError("POLICY_UNVERIFIED");
        }
        if (page.nextCursor == null) return [...models.values()];
        if (
          typeof page.nextCursor !== "string" ||
          !page.nextCursor ||
          page.nextCursor.length > 4096 ||
          seen.has(page.nextCursor) ||
          seen.size >= 31
        )
          throw new CodexError("POLICY_UNVERIFIED");
        cursor = page.nextCursor;
        seen.add(cursor);
      } while (openingCurrent());
      throw new CodexError("DENIED");
    },
  });
  return port;

  async function verifyAccount() {
    const status = await rpc(
      { method: "account/read", params: { refreshToken: false } },
      "AUTH_UNVERIFIED",
      openingCurrent,
    );
    if (status.account === null)
      throw new CodexError("AUTH_REQUIRED", false, undefined, { code: "SIGN_IN" });
    const account = record(status.account);
    const plans = ["plus", "pro", "business", "enterprise", "edu", "team"];
    plans.push("promax", "prolite", "edu_plus", "edu_pro");
    if (account.type !== "chatgpt" || !plans.includes(String(account.planType))) {
      throw new CodexError(
        "AUTH_REQUIRED",
        false,
        "A supported ChatGPT subscription is required.",
        { code: "PLAN_REQUIRED" },
      );
    }
  }

  async function verify(model?: string): Promise<VerifiedSession> {
    await checkPolicy(openingCurrent);
    await verifyAccount();
    const aliases = diagnostic?.tools.selectedAliases?.(diagnostic.scope);
    const instructions =
      systemPrompt(diagnostic?.tools.commandInstructions?.(diagnostic.scope) ?? []) +
      (aliases ? `\nSelected SSH aliases: ${JSON.stringify(aliases)}.` : "");
    const result = await rpc(
      {
        method: "thread/start",
        params: {
          cwd,
          ...(model !== undefined && { model }),
          approvalPolicy: "never",
          approvalsReviewer: "user",
          ephemeral: true,
          permissions: "diagnostic",
          config: policy.config,
          developerInstructions: instructions,
          dynamicTools: diagnosticTools(),
        },
      },
      "POLICY_UNVERIFIED",
      openingCurrent,
    );

    if (!openingCurrent()) throw new CodexError("DENIED");
    if (model !== undefined) same(result.model, model);
    same(result.modelProvider, "openai");
    let threadId: string;
    try {
      threadId = projectThreadId(result, cwd, policy.sources);
    } catch {
      throw new CodexError("POLICY_UNVERIFIED", false, undefined, { code: "POLICY_UNVERIFIED" });
    }
    if (!isAgentId(threadId)) throw new CodexError("POLICY_UNVERIFIED");

    if (binding) tools = attachDynamicTools(transport, { ...binding, threadId });
    let active:
      | {
          id?: string;
          confirmation: PromiseWithResolvers<boolean>;
          completed: boolean;
          earlyCompletions: Set<string>;
          echoes: Set<string>;
          current: () => boolean;
          dockerCurrent?: (id: string) => boolean;
        }
      | undefined;
    transport.onFrame((_epoch, frame) => {
      if (
        !active ||
        active.completed ||
        !("method" in frame) ||
        "id" in frame ||
        (frame.method !== "turn/started" && frame.method !== "turn/completed")
      )
        return;
      const params = record(frame.params);
      if (params.threadId !== threadId) return;
      const turn = record(params.turn);
      if (typeof turn.id !== "string" || !turn.id) return;
      if (frame.method === "turn/started" && !active.id && turn.status === "inProgress") {
        active.id = turn.id;
        active.completed = active.earlyCompletions.has(turn.id);
        if (!active.completed)
          tools?.start(turn.id, active.confirmation.promise, active.current, active.dockerCurrent);
      }
      if (frame.method === "turn/completed" && active.id === turn.id) {
        tools?.end();
        active.completed = true;
      }
      if (frame.method === "turn/completed" && !active.id) {
        if (active.earlyCompletions.size >= 256) {
          transport.close();
          return;
        }
        active.earlyCompletions.add(turn.id);
      }
    });
    let sending = false;
    function packet(batch: AgentInput, legacy = false) {
      const aliases = binding?.tools.selectedAliases?.(binding.scope);
      const docker = binding?.tools.dockerContext?.(binding.scope);
      const texts = [...batch.messages];
      if (aliases !== undefined) {
        texts.push(
          selectedTargetsPrefix +
            JSON.stringify(aliases) +
            (docker?.settings.some(({ sudo, revision }) => sudo || revision > 0)
              ? `\nCurrent Docker sudo settings: ${JSON.stringify(docker.settings)}.`
              : ""),
        );
      }
      const common = {
        threadId,
        ...(!legacy && { clientUserMessageId: batch.attemptId }),
        input: texts.map((text) => ({ type: "text" as const, text, text_elements: [] })),
      };
      const request =
        batch.kind === "steer"
          ? {
              method: "turn/steer" as const,
              params: { ...common, expectedTurnId: batch.expectedTurnId },
            }
          : {
              method: "turn/start" as const,
              params: {
                ...common,
                approvalPolicy: "never" as const,
                ...(batch.selection && {
                  model: batch.selection.id,
                  effort: batch.selection.effort,
                }),
              },
            };
      return { request, docker };
    }
    function fitsInput(batch: AgentInput) {
      if (
        !isAgentId(batch.attemptId) ||
        !Array.isArray(batch.messages) ||
        !batch.messages.length ||
        batch.messages.length > maxTurnMessages ||
        !Array.from(batch.messages).every(isAgentInput) ||
        (batch.kind !== "start" && (batch.kind !== "steer" || !isAgentId(batch.expectedTurnId)))
      )
        return false;
      // Reserve the widest RPC ID before policy reads consume IDs.
      return (
        Buffer.byteLength(
          JSON.stringify({ ...packet(batch).request, id: Number.MAX_SAFE_INTEGER }),
        ) <= codexFrameBytes
      );
    }
    async function send(
      batch: AgentInput,
      beforeWrite: () => boolean,
      legacy = false,
    ): Promise<InputDelivery> {
      if (sending) return { status: "unsent", reason: "busy" };
      if (closed || binding?.scope.signal.revoked)
        return { status: "unsent", reason: "unavailable" };
      if (!legacy && !fitsInput(batch)) return { status: "unsent", reason: "invalid" };
      const steer = batch.kind === "steer";
      const addressed = () => !steer || (active?.id === batch.expectedTurnId && !active.completed);
      if (!addressed()) return { status: "unsent", reason: "stale" };
      if (!steer && active && !active.completed) return { status: "unsent", reason: "busy" };
      sending = true;
      let writeAttempted = false;
      let revoked = false;
      const current = () => !closed && !binding?.scope.signal.revoked && addressed();
      try {
        await checkPolicy();
        if (!current()) return { status: "unsent", reason: addressed() ? "unavailable" : "stale" };
        const { request, docker } = packet(batch, legacy);
        if (!steer) {
          active = {
            ...(docker && { dockerCurrent: docker.current }),
            confirmation: Promise.withResolvers(),
            completed: false,
            earlyCompletions: new Set(),
            echoes: new Set(),
            current: () => !binding?.scope.signal.revoked && policy.current(),
          };
        }
        const reply = await rpc(request, "TURN_FAILED", current, () => {
          if (beforeWrite() !== true) {
            revoked = true;
            return false;
          }
          if (!legacy && active) {
            if (active.echoes.size >= maxTurnMessages) {
              const oldest = active.echoes.values().next().value;
              if (oldest !== undefined) active.echoes.delete(oldest);
            }
            active.echoes.add(batch.attemptId);
          }
          writeAttempted = true;
          return true;
        });
        if (steer) {
          if (reply.turnId !== batch.expectedTurnId) throw new CodexError("TURN_FAILED");
          return { status: "accepted", turnId: batch.expectedTurnId };
        }
        const projected = projectTurn(reply.turn, active?.echoes);
        if (!projected) throw new CodexError("TURN_FAILED");
        if (active) {
          const { turn } = projected;
          if (active.id !== undefined && active.id !== turn.id) {
            throw new CodexError("TURN_FAILED");
          }
          active.completed ||= active.earlyCompletions.has(turn.id) || turn.status !== "inProgress";
          active.earlyCompletions.clear();
          if (!active.id && !active.completed) {
            active.id = turn.id;
            tools?.start(
              turn.id,
              active.confirmation.promise,
              active.current,
              active.dockerCurrent,
            );
          }
          if (active.completed) tools?.end();
          active.confirmation.resolve(!active.completed);
        }
        return { status: "accepted", turn: { ...projected.turn, partial: projected.partial } };
      } catch (error) {
        const conflictingStart =
          !steer && writeAttempted && (active?.id !== undefined || active?.earlyCompletions.size);
        if (!steer) {
          active?.confirmation.resolve(false);
          if (
            (!writeAttempted || error instanceof TurnRefused) &&
            active &&
            !active.id &&
            !active.earlyCompletions.size
          ) {
            active = undefined;
          } else {
            await port.close().catch(() => {});
          }
        } else if (!(error instanceof TurnRefused) && !revoked && addressed()) {
          await port.close().catch(() => {});
        }
        if (legacy) throw error;
        if (error instanceof TurnRefused && !conflictingStart)
          return { status: "unsent", reason: error.reason };
        if (writeAttempted) return { status: "unknown" };
        return {
          status: "unsent",
          reason: revoked ? "revoked" : addressed() ? "unavailable" : "stale",
        };
      } finally {
        sending = false;
      }
    }
    return Object.freeze({
      threadId,
      ephemeral: true,
      async check() {
        await checkPolicy(openingCurrent);
        await verifyAccount();
        try {
          await selfCheck(cwd, policy.node, (command) =>
            rpc(
              {
                method: "command/exec",
                params: { cwd, command, permissionProfile: "diagnostic" },
              },
              "POLICY_UNVERIFIED",
              openingCurrent,
            ),
          );
        } catch {
          throw new CodexError("POLICY_UNVERIFIED", false, undefined, {
            code: "CHECK_INCOMPLETE",
          });
        }
        if (!openingCurrent() || !policy.current()) throw new CodexError("DENIED");
      },
      closed: port.closed,
      close: port.close,
      onEvent(listener: Parameters<AgentConnection["onEvent"]>[0]) {
        return transport.onFrame((_epoch, frame) => {
          if (!("method" in frame) || "id" in frame) return;
          const event = projectEvent(frame, active?.echoes);
          if (event?.threadId === threadId && policy.current()) listener(event);
        });
      },
      async interrupt(requestedThread: string, turnId: string, authorized: () => boolean) {
        const current = () =>
          authorized() &&
          active?.id === turnId &&
          !active.completed &&
          !binding?.scope.signal.revoked;
        if (requestedThread !== threadId || !current()) throw new CodexError("DENIED");
        await rpc({ method: "turn/interrupt", params: { threadId, turnId } }, "DENIED", current);
      },
      fitsInput,
      deliver: (batch: AgentInput, beforeWrite: () => boolean) =>
        send(structuredClone(batch), beforeWrite),
      async startTurn(text: string, authorized = () => true, selection) {
        if (typeof text !== "string") throw new CodexError("DENIED");
        const result = await send(
          { kind: "start", attemptId: "", messages: [text], ...(selection && { selection }) },
          authorized,
          true,
        );
        if (result.status !== "accepted" || !("turn" in result)) throw new CodexError("DENIED");
        return result.turn;
      },
    });
  }
}

type OmitId<T> = T extends ClientRequest ? Omit<T, "id"> : never;

export async function verifyDiagnostic(port: AgentPort, model?: string): Promise<VerifiedSession> {
  const state = states.get(port);
  if (!state) throw new CodexError("DENIED");
  return state.verify(model);
}

export async function readModelCatalog(port: AgentPort): Promise<readonly ModelView[]> {
  const state = states.get(port);
  if (!state) throw new CodexError("DENIED");
  try {
    return await state.listModels();
  } finally {
    await port.close();
  }
}
