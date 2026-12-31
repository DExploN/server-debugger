import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentConnection } from "../../application/agent/session.js";
import type { DiagnosticCatalog } from "../../application/agent/tools.js";
import type { Scope } from "../../application/session.js";
import { isAgentId, type DiagnosticRefusal } from "../../contracts/agent.js";
import { isSessionIdentifier, maxModels, type ModelView } from "../../contracts/session.js";
import { attachDynamicTools, diagnosticTools } from "./dynamic.js";
import { projectEvent, projectTurn, selectedTargetsPrefix } from "./history.js";
import { CodexPreparationCleanupError, diagnosticSettings } from "./process.js";
import type { AgentContext, PreparedCodex } from "./process.js";
import { decodeResult, projectThreadId } from "./protocol.js";
import type { ClientRequest, RpcReply } from "./protocol.js";
import { WorkspaceRefusal } from "./settings.js";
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
  AUTH_REQUIRED: "Sign in with a ChatGPT subscription in the private Codex profile",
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
  constructor() {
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

const profileKeys = [
  ...Object.keys(diagnosticSettings).filter((key) => key !== "features"),
  ...Object.keys(diagnosticSettings.features).map((key) => "features." + key),
];

// None of these optional fields may introduce values in the diagnostic profile.
const unsetKeys = new Set(
  `
model review_model model_context_window model_auto_compact_token_limit model_auto_compact_token_limit_scope
model_provider approvals_reviewer sandbox_workspace_write forced_chatgpt_workspace_id forced_login_method
instructions developer_instructions compact_prompt model_reasoning_effort model_reasoning_summary model_verbosity
service_tier analytics apps browser_use computer_use desktop personality mcp_enterprise_managed_auth notify
auto_review plan_mode_reasoning_effort experimental_realtime_ws_backend_prompt allow_symlinked_codex_home
tool_output_token_limit mcp_oauth_callback_port thread_unload_delay_secs otel daybreak audio js_repl_node_path
realtime check_for_update_on_startup feedback experimental_realtime_start_instructions
experimental_realtime_ws_startup_context experimental_use_unified_exec_tool openai_base_url
experimental_realtime_ws_model mcp_oauth_callback_url orchestrator experimental_realtime_webrtc_call_base_url
code_mode show_raw_agent_reasoning mcp_optional_startup_grace_ms suppress_unstable_features_warning
ghost_snapshot rollout_trace notice default_permissions hooks model_instructions_file js_repl_node_module_dirs
apps_mcp_product_sku responses responses_api_metadata skills experimental_thread_store_endpoint
experimental_thread_store experimental_realtime_ws_base_url permissions experimental_compact_prompt_file profile
oss_provider log_dir disable_paste_burst model_catalog_json tui cloud goals windows projects agents memories
sqlite_home tool_suggest model_post_turn_compact_threshold_percent tools
`
    .trim()
    .split(/\s+/),
);

const configDefaults: Record<string, unknown> = {
  hide_agent_reasoning: false,
  mcp_servers: {},
  background_terminal_max_timeout: 300000,
  include_apps_instructions: true,
  project_doc_max_bytes: 32768,
  project_doc_fallback_filenames: [],
  history: { persistence: "save-all", max_bytes: null },
  marketplaces: {},
  project_root_markers: [".git"],
  plugins: {},
  model_providers: {},
  profiles: {},
  include_collaboration_mode_instructions: true,
  cli_auth_credentials_store: "file",
  mcp_oauth_credentials_store: "auto",
  include_environment_context_time: true,
  file_opener: "vscode",
  include_permissions_instructions: true,
  include_environment_context: true,
  chatgpt_base_url: "https://chatgpt.com/backend-api/",
  shell_environment_policy: {
    inherit: null,
    ignore_default_excludes: null,
    exclude: null,
    set: null,
    include_only: null,
    filters: null,
    experimental_use_profile: null,
  },
};

const featureDefaults: Record<string, unknown> = {
  network_proxy: null,
  api_key_cyber_access_programs: true,
  api_key_model_discovery: true,
  auth_elicitation: true,
  background_paginated_rollout_migration: false,
  codex_apps_mcp_2026_07_28: false,
  daybreak_program_propagation: false,
  mcp_2026_07_28: false,
  mcp_connection_sharing: true,
  mcp_lazy_stdio_startup: true,
  mcp_shared_repl_cwd: true,
  memories: false,
  mentions_v2: true,
  realtime_frames_local: false,
  remote_control: false,
  chatgpt_account_switching: false,
  tool_suggest: true,
  windows_sandbox_service: false,
};

function checkConfiguration(value: Record<string, unknown>, codexHome: string) {
  const { config, origins, layers } = value;
  same(Object.keys(value).sort(), ["config", "layers", "origins"]);
  if (!Array.isArray(layers) || layers.length !== 2) throw new CodexError("POLICY_UNVERIFIED");
  const [user, system] = layers.map(record);
  if (!user || !system) throw new CodexError("POLICY_UNVERIFIED");
  same(user.name, { type: "user", file: join(codexHome, "config.toml"), profile: null });
  same(user.config, diagnosticSettings);
  same(system.name, { type: "system", file: "/etc/codex/config.toml" });
  same(system.config, {});
  for (const layer of [user, system]) {
    same(Object.keys(layer).sort(), ["config", "name", "version"]);
    if (typeof layer.version !== "string" || !layer.version)
      throw new CodexError("POLICY_UNVERIFIED");
  }
  const origin = { name: user.name, version: user.version };
  same(origins, Object.fromEntries(profileKeys.map((key) => [key, origin])));

  const effective = record(config);
  same(effective.mcp_servers, {});
  same(effective.plugins, {});
  const { features, ...required } = diagnosticSettings;
  for (const [key, expected] of Object.entries(required)) same(effective[key], expected);
  const allowed: Record<string, unknown> = { ...configDefaults, ...required };
  for (const [key, value] of Object.entries(effective)) {
    if (key !== "features") same(value, unsetKeys.has(key) ? null : allowed[key]);
  }
  const activeFeatures = record(effective.features);
  for (const [key, expected] of Object.entries(features)) same(activeFeatures[key], expected);
  const allowedFeatures: Record<string, unknown> = { ...featureDefaults, ...features };
  for (const [key, value] of Object.entries(activeFeatures)) same(value, allowedFeatures[key]);
}

function checkLocalConfiguration(value: Record<string, unknown>) {
  const config = record(value.config);
  const { features, ...settings } = diagnosticSettings;
  for (const [key, expected] of Object.entries(settings)) same(config[key], expected);
  const activeFeatures = record(config.features);
  for (const [key, expected] of Object.entries(features)) same(activeFeatures[key], expected);
  same(activeFeatures.hooks, false);
  same(activeFeatures.remote_control, false);
  same(config.model_provider, "openai");
  same(config.openai_base_url ?? null, null);
  same(config.chatgpt_base_url, configDefaults.chatgpt_base_url);
  same(record(config.model_providers).openai, undefined);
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
    if (error instanceof WorkspaceRefusal)
      throw new CodexError("ISOLATION_UNVERIFIED", false, error.message, {
        code: error.code,
        workspace: error.workspace,
      });
    if (error instanceof CodexVersionError) {
      console.error(error.message);
      throw new CodexError("ISOLATION_UNVERIFIED", false, error.message);
    }
    throw new CodexError("ISOLATION_UNVERIFIED", error instanceof CodexPreparationCleanupError);
  }
  if (!prepared) throw new CodexError("ISOLATION_UNVERIFIED");
  const { cwd, codexHome, local, project, policy, version } = prepared;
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
  ) {
    if (closed || current?.() === false) throw new CodexError("DENIED");
    try {
      const frame = { ...request, id: nextId++ } as ClientRequest;
      const response: RpcReply = await transport.request(
        frame,
        policy ? () => policy.current() && current?.() !== false : current,
      );
      if (policy && !policy.current()) throw new CodexError("DENIED");
      if (response.id !== frame.id) throw new CodexError(errorCode);
      if ("error" in response) {
        if (request.method === "turn/start") throw new TurnRefused();
        throw new CodexError(errorCode);
      }
      return record(decodeResult(frame.method, response.result));
    } catch (error) {
      if (error instanceof TurnRefused) throw error;
      throw new CodexError(
        errorCode,
        false,
        undefined,
        policy && request.method === "thread/start" ? { code: "POLICY_UNVERIFIED" } : undefined,
      );
    }
  }

  async function checkPolicy(current?: () => boolean) {
    const config = await rpc(
      { method: "config/read", params: { cwd, includeLayers: !local } },
      "POLICY_UNVERIFIED",
      current,
    );
    if (policy) {
      if (!Array.isArray(config.layers) || config.layers.length !== policy.layers.length)
        throw new CodexError(
          "POLICY_UNVERIFIED",
          false,
          "Check Codex trust and project settings for " + cwd,
        );
      same(
        config.layers.map((layer) => {
          const { name, config, disabledReason } = record(layer);
          return { name, config, ...(disabledReason != null && { disabledReason }) };
        }),
        policy.layers,
      );
      const effective = record(config.config);
      const { permissions } = policy;
      same(effective.default_permissions, "diagnostic");
      const { features, mcp_servers, shell_environment_policy, ...top } = policy.flags;
      for (const [key, value] of Object.entries(top)) same(effective[key], value);
      for (const [key, value] of Object.entries(features))
        same(record(effective.features)[key], value);
      same(effective.chatgpt_base_url, configDefaults.chatgpt_base_url);
      same(effective.openai_base_url, null);
      same(effective.model_providers, {});
      same(effective.mcp_servers, mcp_servers ? policy.mcp.effective : {});
      same(effective.plugins, {});
      same(effective.hooks, null);
      same(effective.notify, null);
      same(effective.sandbox_mode, null);
      same(effective.sandbox_workspace_write, null);
      same(effective.shell_environment_policy, {
        ...record(configDefaults.shell_environment_policy),
        ...shell_environment_policy,
      });
      const profile = record(record(effective.permissions).diagnostic);
      same(profile.filesystem, { glob_scan_max_depth: null, ...permissions.diagnostic.filesystem });
      same(record(profile.network).enabled, false);
    } else if (local) checkLocalConfiguration(config);
    else checkConfiguration(config, codexHome);
    const limits = await rpc(
      { method: "configRequirements/read", params: {} },
      "POLICY_UNVERIFIED",
      current,
    );
    same(limits.requirements, null);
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
      if (project) await verifyAccount();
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
      throw new CodexError(
        "AUTH_REQUIRED",
        false,
        project ? "Sign in to Codex with ChatGPT." : undefined,
        project ? { code: "SIGN_IN" } : undefined,
      );
    const account = record(status.account);
    const plans = ["plus", "pro", "business", "enterprise", "edu", "team"];
    if (local || project) plans.push("promax", "prolite", "edu_plus", "edu_pro");
    if (account.type !== "chatgpt" || !plans.includes(String(account.planType))) {
      throw new CodexError(
        "AUTH_REQUIRED",
        false,
        project ? "A supported ChatGPT subscription is required." : undefined,
        project ? { code: "PLAN_REQUIRED" } : undefined,
      );
    }
  }

  async function verify(model?: string): Promise<VerifiedSession> {
    await checkPolicy(openingCurrent);
    await verifyAccount();
    const aliases = diagnostic?.tools.selectedAliases?.(diagnostic.scope);
    const instructions =
      systemPrompt(diagnostic?.tools.commandInstructions?.(diagnostic.scope) ?? [], !!policy) +
      (aliases ? `\nSelected SSH aliases: ${JSON.stringify(aliases)}.` : "");
    const result = await rpc(
      {
        method: "thread/start",
        params: {
          cwd,
          ...(model !== undefined && { model }),
          approvalPolicy: "never",
          ephemeral: true,
          ...(policy
            ? {
                permissions: "diagnostic" as const,
                config: policy.config,
                developerInstructions: instructions,
              }
            : {
                ...(local && { approvalsReviewer: "user" as const }),
                sandbox: "read-only" as const,
                isolatedDynamicTools: true,
                baseInstructions: instructions,
                developerInstructions: "",
                environments: [] as const,
              }),
          dynamicTools: diagnosticTools(),
        },
      },
      "POLICY_UNVERIFIED",
      openingCurrent,
    );

    if (!openingCurrent()) throw new CodexError("DENIED");
    if (model !== undefined) same(result.model, model);
    if (policy) {
      projectThreadId(result, cwd, policy.sources);
    } else {
      same(result.cwd, cwd);
      same(result.approvalPolicy, "never");
      same(result.approvalsReviewer, "user");
      same(result.sandbox, { type: "readOnly", networkAccess: false });
      same(result.isolatedDynamicTools, true);
      same(result.instructionSources, []);
      same(result.runtimeWorkspaceRoots, []);
    }
    if (local || policy) same(result.modelProvider, "openai");
    const thread = record(result.thread);
    same(thread.cwd, cwd);
    same(thread.ephemeral, true);
    const threadId = thread.id;
    if (!isAgentId(threadId)) throw new CodexError("POLICY_UNVERIFIED");

    if (binding) tools = attachDynamicTools(transport, { ...binding, threadId });
    let active:
      | {
          id?: string;
          confirmation: PromiseWithResolvers<boolean>;
          completed: boolean;
          earlyCompletions: Set<string>;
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
    let starting = false;
    return Object.freeze({
      threadId,
      ephemeral: true,
      ...(policy && {
        async check() {
          await checkPolicy(openingCurrent);
          await verifyAccount();
          try {
            await selfCheck(cwd, (command) =>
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
      }),
      closed: port.closed,
      close: port.close,
      onEvent(listener: Parameters<AgentConnection["onEvent"]>[0]) {
        return transport.onFrame((_epoch, frame) => {
          if (!("method" in frame) || "id" in frame) return;
          const event = projectEvent(frame);
          if (event?.threadId === threadId && (!policy || policy.current())) listener(event);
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
      async startTurn(text: string, authorized = () => true, selection) {
        if (
          starting ||
          closed ||
          binding?.scope.signal.revoked ||
          (active && !active.completed) ||
          typeof text !== "string"
        )
          throw new CodexError("DENIED");
        starting = true;
        try {
          await checkPolicy();
          if (!authorized() || binding?.scope.signal.revoked) throw new CodexError("DENIED");
          const aliases = binding?.tools.selectedAliases?.(binding.scope);
          const docker = binding?.tools.dockerContext?.(binding.scope);
          active = {
            ...(docker && { dockerCurrent: docker.current }),
            confirmation: Promise.withResolvers(),
            completed: false,
            earlyCompletions: new Set(),
            current: () => !binding?.scope.signal.revoked && (!policy || policy.current()),
          };
          const reply = await rpc(
            {
              method: "turn/start",
              params: {
                threadId,
                ...(selection && { model: selection.id, effort: selection.effort }),
                ...(!policy && {
                  environments: [] as const,
                  sandboxPolicy: { type: "readOnly" as const, networkAccess: false as const },
                }),
                approvalPolicy: "never",
                ...(local && { approvalsReviewer: "user" }),
                input: [
                  { type: "text", text, text_elements: [] },
                  ...(aliases === undefined
                    ? []
                    : [
                        {
                          type: "text" as const,
                          text:
                            selectedTargetsPrefix +
                            JSON.stringify(aliases) +
                            (docker?.settings.some(({ sudo, revision }) => sudo || revision > 0)
                              ? `\nCurrent Docker sudo settings: ${JSON.stringify(docker.settings)}.`
                              : ""),
                          text_elements: [],
                        },
                      ]),
                ],
              },
            },
            "TURN_FAILED",
            () => authorized() && !binding?.scope.signal.revoked,
          );
          const projected = projectTurn(reply.turn);
          if (!projected) throw new CodexError("TURN_FAILED");
          if (active) {
            const { turn } = projected;
            if (active.id !== undefined && active.id !== turn.id) {
              throw new CodexError("TURN_FAILED");
            }
            active.completed ||=
              active.earlyCompletions.has(turn.id) || turn.status !== "inProgress";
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
          return { ...projected.turn, partial: projected.partial };
        } catch (error) {
          active?.confirmation.resolve(false);
          if (
            error instanceof TurnRefused &&
            active &&
            !active.id &&
            !active.earlyCompletions.size
          ) {
            active = undefined;
          } else {
            await port.close().catch(() => {});
          }
          throw error;
        } finally {
          starting = false;
        }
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
