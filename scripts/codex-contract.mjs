import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isCodexVersion } from "../src/host/codex/version.ts";

const versionSetting = process.env.CODEX_VERSION ?? "";
if (!isCodexVersion(versionSetting))
  throw new Error("Run make check CHECK_IMAGE=probe for the selected Codex release.");
const expectedVersion = `codex-cli ${versionSetting}`;
const output = process.env.SD_OUT;
if (!output) throw new Error("Run check:codex in the isolated Codex probe runner.");

const cwd = mkdtempSync(join(output, "codex-contract-"));
try {
  const home = join(cwd, "home");
  const codexHome = join(home, ".codex");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const options = {
    cwd,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, CODEX_HOME: codexHome },
  };

  const binary = "/usr/lib/server-debugger/codex";
  const version = execFileSync(binary, ["--version"], {
    ...options,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
  if (version !== expectedVersion) {
    throw new Error(`Expected ${expectedVersion}, got ${version}. Revalidate the Codex contract.`);
  }

  execFileSync(binary, ["app-server", "generate-ts", "--experimental", "--out", "bindings"], {
    ...options,
    stdio: "inherit",
  });

  writeFileSync(
    join(cwd, "contract.ts"),
    `
import type { InitializeParams } from "./bindings/InitializeParams";
import type { InitializeResponse } from "./bindings/InitializeResponse";
import type { AgentMessageDeltaNotification } from "./bindings/v2/AgentMessageDeltaNotification";
import type { CommandExecParams } from "./bindings/v2/CommandExecParams";
import type { CommandExecResponse } from "./bindings/v2/CommandExecResponse";
import type { ConfigReadParams } from "./bindings/v2/ConfigReadParams";
import type { ConfigReadResponse } from "./bindings/v2/ConfigReadResponse";
import type { ConfigRequirementsReadResponse } from "./bindings/v2/ConfigRequirementsReadResponse";
import type { DynamicToolCallParams } from "./bindings/v2/DynamicToolCallParams";
import type { DynamicToolCallResponse } from "./bindings/v2/DynamicToolCallResponse";
import type { GetAccountParams } from "./bindings/v2/GetAccountParams";
import type { GetAccountResponse } from "./bindings/v2/GetAccountResponse";
import type { ItemCompletedNotification } from "./bindings/v2/ItemCompletedNotification";
import type { ItemStartedNotification } from "./bindings/v2/ItemStartedNotification";
import type { SkillsListParams } from "./bindings/v2/SkillsListParams";
import type { ThreadResumeParams } from "./bindings/v2/ThreadResumeParams";
import type { ThreadResumeResponse } from "./bindings/v2/ThreadResumeResponse";
import type { ThreadStartParams } from "./bindings/v2/ThreadStartParams";
import type { ThreadStartResponse } from "./bindings/v2/ThreadStartResponse";
import type { TurnCompletedNotification } from "./bindings/v2/TurnCompletedNotification";
import type { TurnInterruptParams } from "./bindings/v2/TurnInterruptParams";
import type { TurnInterruptResponse } from "./bindings/v2/TurnInterruptResponse";
import type { TurnSteerParams } from "./bindings/v2/TurnSteerParams";
import type { TurnSteerResponse } from "./bindings/v2/TurnSteerResponse";
import type { TurnStartParams } from "./bindings/v2/TurnStartParams";
import type { TurnStartResponse } from "./bindings/v2/TurnStartResponse";

const cwd = "/fixture";
const threadId = "thread";
const turnId = "turn";

const initialize = {
  clientInfo: { name: "server_debugger", title: null, version: "fixture" },
  capabilities: { experimentalApi: true, requestAttestation: false },
} satisfies InitializeParams;
const initialized = {
  userAgent: "fixture", codexHome: cwd, platformFamily: "unix", platformOs: "linux",
} satisfies InitializeResponse;

const configRead = { includeLayers: true, cwd } satisfies ConfigReadParams;
const config = {
  config: { approval_policy: "never", sandbox_mode: "read-only", mcp_servers: {}, plugins: {} },
  origins: {},
  layers: null,
} satisfies Pick<ConfigReadResponse, "origins" | "layers"> & {
  config: Pick<ConfigReadResponse["config"], "approval_policy" | "sandbox_mode" | "mcp_servers" | "plugins">;
};
const accountRead = { refreshToken: false } satisfies GetAccountParams;
const requirements = {
  supportsIndependentSpeedModes: true, requirements: null,
} satisfies ConfigRequirementsReadResponse;
const account = {
  account: null, userId: null, requiresOpenaiAuth: true, workspaceRouting: null,
} satisfies GetAccountResponse;
const signedInAccounts = [
  { type: "apiKey" },
  { type: "gcp" },
  { type: "chatgpt", email: "user@example.test", planType: "plus", workspaceName: "fixture" },
  { type: "amazonBedrock", usesCodexManagedCredentials: true },
] satisfies NonNullable<GetAccountResponse["account"]>[];

const threadStart = {
  cwd, approvalPolicy: "never", sandbox: "read-only",
  ephemeral: true, baseInstructions: "fixture", developerInstructions: "", environments: [],
  isolatedDynamicTools: true,
  dynamicTools: [{
    type: "function", name: "describe_tool", description: "Describe a fixture tool",
    inputSchema: { type: "object" }, deferLoading: false,
  }],
} satisfies ThreadStartParams;
const skills = {cwds: [cwd]} satisfies SkillsListParams;
const check = {cwd, permissionProfile:"diagnostic", command:["/usr/local/bin/node","-v"]} satisfies CommandExecParams;
const checked = {exitCode:0,stdout:"",stderr:""} satisfies CommandExecResponse;
const projectStart = {
  cwd, permissions: "diagnostic", approvalPolicy: "never", ephemeral: true,
  model: "chat", developerInstructions: "SSH through IDE only",
  config: { model: "personal", model_reasoning_effort: "medium" }, dynamicTools: threadStart.dynamicTools,
} satisfies ThreadStartParams;
const projectResult = {
  activePermissionProfile: { id: "diagnostic", extends: null },
  instructionSources: ["/fixture/AGENTS.md"], runtimeWorkspaceRoots: [cwd],
} satisfies Pick<ThreadStartResponse, "activePermissionProfile" | "instructionSources" | "runtimeWorkspaceRoots">;
const threadResume = {
  threadId, cwd, approvalPolicy: "never", sandbox: "read-only",
} satisfies ThreadResumeParams;
const dynamicToolsUnavailableOnResume: "dynamicTools" extends keyof ThreadResumeParams
  ? false : true = true;

type ObservedThread<R extends ThreadStartResponse | ThreadResumeResponse> =
  Pick<R, "cwd" | "approvalPolicy" | "approvalsReviewer" | "sandbox"> & {
    thread: Pick<R["thread"], "id" | "ephemeral">;
  };
const thread = {
  thread: { id: threadId, ephemeral: true },
  cwd, approvalPolicy: "never", approvalsReviewer: "user",
  sandbox: { type: "readOnly", networkAccess: false },
} satisfies ObservedThread<ThreadStartResponse> & ObservedThread<ThreadResumeResponse>;
const diagnosticThread = {
  ...thread, isolatedDynamicTools: true, instructionSources: [], runtimeWorkspaceRoots: [],
} satisfies ObservedThread<ThreadStartResponse> &
  Required<Pick<ThreadStartResponse, "isolatedDynamicTools" | "instructionSources" | "runtimeWorkspaceRoots">>;

const turnStart = {
  threadId, clientUserMessageId: "first", environments: [], approvalPolicy: "never", sandboxPolicy: { type: "readOnly", networkAccess: false },
  input: [{ type: "text", text: "fixture", text_elements: [] }],
} satisfies TurnStartParams;
const turnResult = {
  turn: {
    id: turnId, clientTurnId: null, rootTurnId: null, items: [], itemsView: "full",
    status: "inProgress", error: null, startedAt: null, completedAt: null, durationMs: null,
  },
} satisfies TurnStartResponse;
const steer = { threadId, clientUserMessageId: "second", expectedTurnId: turnId, input: turnStart.input } satisfies TurnSteerParams;
const steered = { turnId } satisfies TurnSteerResponse;
const turnInterrupt = { threadId, turnId } satisfies TurnInterruptParams;
const interrupted = {} satisfies TurnInterruptResponse;
const turnCompleted = {
  threadId, turn: { ...turnResult.turn, status: "completed" },
} satisfies TurnCompletedNotification;
const delta = { threadId, turnId, itemId: "item", delta: "fixture" } satisfies AgentMessageDeltaNotification;

const call = {
  threadId, turnId, callId: "call", namespace: null, tool: "describe_tool",
  arguments: { name: "fixture" },
} satisfies DynamicToolCallParams;
const structuredCall = {
  ...call, supportedResultFormat: "structuredContent",
} satisfies DynamicToolCallParams;
const item = {
  threadId, turnId, startedAtMs: 0,
  item: {
    type: "dynamicToolCall", id: call.callId, namespace: call.namespace, tool: call.tool,
    arguments: call.arguments, status: "inProgress", contentItems: null, success: null, durationMs: null,
  },
} satisfies ItemStartedNotification;
const echo = {
  ...item, item: { type: "userMessage", id: "user", clientId: steer.clientUserMessageId, content: steer.input },
} satisfies ItemStartedNotification;
const completedItem = {
  threadId, turnId, completedAtMs: 0, item: { ...item.item, status: "failed" },
} satisfies ItemCompletedNotification;
const result = {
  contentItems: [{ type: "inputText", text: "fixture" }], success: true,
} satisfies DynamicToolCallResponse;
`,
  );

  const tsc = fileURLToPath(import.meta.resolve("typescript/bin/tsc"));
  execFileSync(
    process.execPath,
    [
      tsc,
      "--noEmit",
      "--strict",
      "--exactOptionalPropertyTypes",
      "--target",
      "es2024",
      "--module",
      "preserve",
      "--lib",
      "es2024",
      "contract.ts",
    ],
    { ...options, stdio: "inherit" },
  );
  console.log(
    `${version}: generated protocol contract matches; thread/resume has no dynamicTools.`,
  );
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
