import type { AgentContext } from "../../../src/host/codex/isolation.js";
import type { ClientRequest, IncomingFrame, RpcReply } from "../../../src/host/codex/protocol.js";

export const cwd = "/fixture/work";
export const signedIn = {
  account: { type: "chatgpt", email: "user@example.test", planType: "plus", workspaceName: null },
  userId: null,
  requiresOpenaiAuth: true,
  workspaceRouting: null,
};
export const sandbox = { type: "readOnly", networkAccess: false };
const filesystem = { "/usr/bin/ssh": "deny", "/usr/bin/scp": "deny", "/usr/bin/sftp": "deny" };
const permissions = { diagnostic: { filesystem, network: { enabled: false } } };
const flags = {
  notify: [] as string[],
  model_provider: "openai",
  approval_policy: "never",
  allow_login_shell: false,
  web_search: "live",
  project_root_markers: [],
  features: {
    apps: false,
    hooks: false,
    plugins: false,
    shell_snapshot: false,
    skill_mcp_dependency_install: false,
    remote_plugin: false,
    remote_control: false,
  },
  permissions: { diagnostic: { filesystem } },
};
export const effective = {
  config: {
    ...flags,
    default_permissions: "diagnostic",
    permissions: {
      diagnostic: {
        ...permissions.diagnostic,
        filesystem: { ...filesystem, glob_scan_max_depth: null },
      },
    },
    mcp_servers: {},
    plugins: {},
    model_providers: {},
    hooks: null,
    openai_base_url: null,
    chatgpt_base_url: "https://chatgpt.com/backend-api/",
    sandbox_mode: null,
    sandbox_workspace_write: null,
    shell_environment_policy: {
      inherit: null,
      ignore_default_excludes: null,
      exclude: null,
      set: null,
      include_only: null,
      filters: null,
      experimental_use_profile: null,
    },
  },
  origins: {},
  layers: [
    {
      name: { type: "project", dotCodexFolder: cwd + "/.codex" },
      config: { default_permissions: "diagnostic", permissions },
    },
  ],
};

export const turn = {
  id: "turn",
  clientTurnId: null,
  rootTurnId: null,
  items: [],
  itemsView: "full",
  status: "inProgress",
  error: null,
  startedAt: null,
  completedAt: null,
  durationMs: null,
};

export function policyPeer(
  overrides: Record<string, unknown> = {},
  attested = true,
  cleanupFails = false,
) {
  const calls: string[] = [];
  const requests: ClientRequest[] = [];
  const transportClosed = Promise.withResolvers<void>();
  const listeners = new Set<(epoch: string, frame: IncomingFrame) => void>();
  const replies: RpcReply[] = [];
  const waiting = new AbortController();
  let beforeTurnReply: (() => void) | undefined;
  const emit = (frame: IncomingFrame) => {
    for (const listener of listeners) listener("fixture", frame);
  };
  let spawns = 0;
  let closed = 0;
  const version = "0.179.0";
  const defaults: Record<string, unknown> = {
    initialize: {
      userAgent: `server_debugger/${version} fixture`,
      codexHome: "/fixture/profile",
      platformFamily: "unix",
      platformOs: "linux",
    },
    "account/read": signedIn,
    "config/read": effective,
    "configRequirements/read": { requirements: null, supportsIndependentSpeedModes: true },
    "thread/start": {
      cwd,
      thread: { cwd, id: "thread", ephemeral: true },
      sandbox,
      approvalPolicy: "never",
      approvalsReviewer: "user",
      modelProvider: "openai",
      activePermissionProfile: { id: "diagnostic", extends: null },
      instructionSources: [],
      runtimeWorkspaceRoots: [cwd],
    },
    "turn/start": { turn },
  };
  const context: AgentContext = {
    async prepare() {
      if (!attested) return undefined;
      return {
        cwd,
        codexHome: "/fixture/profile",
        version,
        policy: {
          flags,
          node: process.execPath,
          sources: [],
          config: {},
          current: () => true,
          settings: { cwd, revision: "fixture" },
          overrides: [],
          mcp: { servers: {}, effective: {}, names: new Map(), overrides: [] },
        },
        start() {
          spawns++;
          return {
            transport: {
              closed: transportClosed.promise,
              request(frame: ClientRequest, current?: () => boolean) {
                if (current?.() === false) return Promise.reject(new Error("DENIED"));
                calls.push(frame.method);
                requests.push(frame);
                if (frame.method === "turn/start") beforeTurnReply?.();
                const result = Object.hasOwn(overrides, frame.method)
                  ? overrides[frame.method]
                  : defaults[frame.method];
                if (result instanceof Error) return Promise.reject(result);
                return Promise.resolve(result).then((value) => ({ id: frame.id, result: value }));
              },
              respond(_id, reply, current, project) {
                const allowed = current?.() ?? true;
                replies.push(
                  project?.(allowed) ??
                    (allowed
                      ? reply
                      : { id: reply.id, result: { success: false, contentItems: [] } }),
                );
              },
              requestSignal() {
                return waiting.signal;
              },
              close() {},
              onFrame(listener) {
                listeners.add(listener);
                return () => {
                  listeners.delete(listener);
                };
              },
            },
            close() {
              closed++;
              if (cleanupFails) return Promise.reject(new Error("/sensitive/cleanup"));
              return Promise.resolve();
            },
          };
        },
        close() {
          return Promise.resolve();
        },
      };
    },
  };
  return {
    context,
    calls,
    requests,
    replies,
    emit,
    beforeTurnReply(callback: () => void) {
      beforeTurnReply = callback;
    },
    disconnect: transportClosed.resolve,
    get spawns() {
      return spawns;
    },
    get closed() {
      return closed;
    },
  };
}

export function emitTool(
  peer: ReturnType<typeof policyPeer>,
  threadId: string,
  turnId: string,
  id: string,
  tool: string,
  args: unknown,
) {
  const correlation = { threadId, turnId };
  const call = { namespace: null, tool, arguments: args };
  peer.emit({
    method: "item/started",
    params: {
      ...correlation,
      item: { ...call, type: "dynamicToolCall", id, status: "inProgress", output: null },
    },
  });
  peer.emit({
    id,
    method: "item/tool/call",
    params: { ...correlation, ...call, callId: id },
  });
}
