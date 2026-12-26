import { isPublishedPrompt } from "./approval";
import type { ApprovalActions, WorkbenchPrompt } from "./approval";
import { hasFields, isArrayOf, isSessionIdentifier, isSessionRevision } from "./shape";
export { hasFields, isSessionIdentifier, isSessionRevision } from "./shape";
import { isAgentSessionView } from "./agent";
import type { AgentActions, AgentSessionView } from "./agent";
import { isCompareProposal, type CompareProposal, type FileActions } from "./files";
import type { ArchiveActions } from "./audit";
import type { TerminalActions } from "./terminal";

export const sessionVersion = 1;

export const sessionChannels = {
  bind: "session:bind:v1",
  confirm: "session:confirm:v1",
  snapshot: "session:snapshot:v1",
  subscribe: "session:subscribe:v1",
  unsubscribe: "session:unsubscribe:v1",
  change: "session:change:v1",
  rebind: "session:rebind:v1",
  openChat: "session:openChat:v1",
  listModels: "session:listModels:v1",
  cancelModels: "session:cancelModels:v1",
  setModel: "session:setModel:v1",
  setServers: "session:setServers:v1",
  decideContainer: "session:decideContainer:v1",
  closeChat: "session:closeChat:v1",
  readContainerLog: "session:readContainerLog:v1",
  terminalServers: "session:terminalServers:v1",
  readTerminal: "session:readTerminal:v1",
  subscribeTerminal: "session:subscribeTerminal:v1",
  unsubscribeTerminal: "session:unsubscribeTerminal:v1",
  terminalChange: "session:terminalChange:v1",
  auditEntries: "session:auditEntries:v1",
  loadArchive: "session:loadArchive:v1",
  exportLog: "session:exportLog:v1",
  sendMessage: "session:sendMessage:v1",
  interrupt: "session:interrupt:v1",
  resume: "session:resume:v1",
  listChats: "session:listChats:v1",
  replyPrompt: "session:replyPrompt:v1",
  replyFields: "session:replyFields:v1",
  decideTemplate: "session:decideTemplate:v1",
  changePair: "session:changePair:v1",
  compareFiles: "session:compareFiles:v1",
  requestCopy: "session:requestCopy:v1",
} as const;

interface ContainerRequestView {
  readonly requestId: string;
  readonly serverId: string;
  readonly containerId: string;
  readonly containerName?: string;
  readonly reason?: string;
}

interface ChatView {
  readonly id: string;
  readonly title: string;
  readonly model?: ModelView;
  readonly serverIds: readonly string[];
  readonly containerRequests: readonly ContainerRequestView[];
  readonly agent?: AgentSessionView;
  readonly prompts?: readonly Exclude<WorkbenchPrompt, { kind: "container" }>[];
  readonly comparisons?: readonly CompareProposal[];
}

export interface ServerView {
  readonly id: string;
  readonly label: string;
}

export interface ModelView {
  readonly id: string;
  readonly displayName: string;
  readonly isDefault: boolean;
}

export const maxModels = 512;

function isModel(value: unknown): value is ModelView {
  return (
    hasFields(value, "id", "displayName", "isDefault") &&
    isSessionIdentifier(value.id) &&
    isSessionIdentifier(value.displayName) &&
    typeof value.isDefault === "boolean"
  );
}

export function isModelCatalog(value: unknown): value is readonly ModelView[] {
  return (
    isArrayOf(value, isModel, maxModels) && new Set(value.map(({ id }) => id)).size === value.length
  );
}

export interface ContainerLogView {
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly command?: string;
  readonly error?: string;
  readonly format?: "utf8" | "base64" | "json";
}

export function isContainerLogView(value: unknown): value is ContainerLogView {
  if (
    hasFields(value, "stdout", "stderr", "truncated", "command", "error") ||
    hasFields(value, "stdout", "stderr", "truncated", "command", "error", "format")
  ) {
    const format = "format" in value ? value.format : undefined;
    const limit = format === "base64" ? Math.ceil((128 * 1024) / 3) * 4 : 128 * 1024;
    return (
      typeof value.stdout === "string" &&
      typeof value.stderr === "string" &&
      typeof value.error === "string" &&
      (format === undefined || format === "utf8" || format === "base64" || format === "json") &&
      value.stdout.length + value.stderr.length + value.error.length <= limit &&
      typeof value.command === "string" &&
      value.command.length <= 65_536 &&
      typeof value.truncated === "boolean"
    );
  }
  return (
    hasFields(value, "stdout", "stderr", "truncated") &&
    typeof value.stdout === "string" &&
    value.stdout.length <= 4096 &&
    typeof value.stderr === "string" &&
    value.stderr.length <= 4096 &&
    typeof value.truncated === "boolean"
  );
}

export interface ChatAction {
  readonly seq: number;
  readonly chatId: string;
  readonly serverId: string;
  readonly kind: "SSH" | "SFTP" | "SQL";
  readonly status: "ok" | "error" | "partial" | "unknown" | "withheld";
  readonly at: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: string;
  readonly truncated: boolean;
  readonly containerLog?: true;
}

interface TargetImportView {
  readonly revision: number;
  readonly status: "loading" | "ready" | "unavailable";
  readonly servers: readonly ServerView[];
}

interface DiagnosticsView {
  readonly servers: readonly ServerView[];
  readonly actions: readonly ChatAction[];
}

export interface SessionView {
  readonly sessionId: string;
  readonly revision: number;
  readonly chats: readonly ChatView[];
  readonly diagnostics?: DiagnosticsView;
  readonly targetImport?: TargetImportView;
}

export interface Ide
  extends AgentActions, ApprovalActions, FileActions, ArchiveActions, TerminalActions {
  snapshot(): Promise<SessionView>;
  onChange(cb: () => void): () => void;
  listModels(requestId: string): Promise<readonly ModelView[]>;
  cancelModels(requestId: string): Promise<void>;
  openChat(title: string, modelId: string): Promise<string>;
  setModel(chatId: string, modelId: string): Promise<void>;
  setServers(chatId: string, serverIds: readonly string[], revision?: number): Promise<void>;
  decideContainer(requestId: string, allow: boolean): Promise<void>;
  closeChat(chatId: string): Promise<void>;
  readContainerLog(chatId: string, seq: number): Promise<ContainerLogView>;
}

export function isServerSelection(value: unknown): value is readonly string[] {
  return isArrayOf(value, isSessionIdentifier, 256);
}

function isContainerRequest(value: unknown): value is ContainerRequestView {
  return (
    (hasFields(value, "requestId", "serverId", "containerId") ||
      (hasFields(value, "requestId", "serverId", "containerId", "containerName", "reason") &&
        isSessionIdentifier(value.containerName) &&
        isSessionIdentifier(value.reason))) &&
    isSessionIdentifier(value.requestId) &&
    isSessionIdentifier(value.serverId) &&
    isSessionIdentifier(value.containerId)
  );
}

function isChat(value: unknown): value is ChatView {
  if (value === null || typeof value !== "object") return false;
  const keys = [
    "id",
    "title",
    "serverIds",
    "containerRequests",
    ...(["agent", "prompts", "comparisons", "model"] as const).filter((key) =>
      Object.hasOwn(value, key),
    ),
  ] as const;
  return (
    hasFields(value, ...keys) &&
    (!("agent" in value) || (isAgentSessionView(value.agent) && value.agent.chatId === value.id)) &&
    (!("prompts" in value) || isArrayOf(value.prompts, isPublishedPrompt, 64)) &&
    (!("comparisons" in value) || isArrayOf(value.comparisons, isCompareProposal, 16)) &&
    (!("model" in value) || isModel(value.model)) &&
    isSessionIdentifier(value.id) &&
    isSessionIdentifier(value.title) &&
    isServerSelection(value.serverIds) &&
    isArrayOf(value.containerRequests, isContainerRequest)
  );
}

function isServer(value: unknown): value is ServerView {
  return (
    hasFields(value, "id", "label") &&
    isSessionIdentifier(value.id) &&
    isSessionIdentifier(value.label)
  );
}

function isTargetImport(value: unknown): value is TargetImportView {
  return (
    hasFields(value, "revision", "status", "servers") &&
    isSessionRevision(value.revision) &&
    (value.status === "loading" || value.status === "ready" || value.status === "unavailable") &&
    isArrayOf(value.servers, isServer, 256)
  );
}

function isDiagnostics(value: unknown): value is DiagnosticsView {
  return (
    hasFields(value, "servers", "actions") &&
    isArrayOf(value.servers, isServer, 256) &&
    isArrayOf(
      value.actions,
      (action): action is ChatAction =>
        typeof action === "object" &&
        action !== null &&
        hasFields(
          action,
          "seq",
          "chatId",
          "serverId",
          "kind",
          "status",
          "at",
          "stdout",
          "stderr",
          "error",
          "truncated",
          ...("containerLog" in action ? (["containerLog"] as const) : []),
        ) &&
        typeof action.seq === "number" &&
        Number.isSafeInteger(action.seq) &&
        action.seq > 0 &&
        isSessionIdentifier(action.chatId) &&
        isSessionIdentifier(action.serverId) &&
        (action.kind === "SSH" || action.kind === "SFTP" || action.kind === "SQL") &&
        (action.status === "ok" ||
          action.status === "error" ||
          action.status === "partial" ||
          action.status === "unknown" ||
          action.status === "withheld") &&
        typeof action.at === "string" &&
        action.at.length <= 32 &&
        Number.isFinite(Date.parse(action.at)) &&
        typeof action.truncated === "boolean" &&
        (!("containerLog" in action) || action.containerLog === true) &&
        [action.stdout, action.stderr, action.error].every(
          (output) => typeof output === "string" && output.length <= 4096,
        ),
      64,
    )
  );
}

export function isSessionView(value: unknown): value is SessionView {
  if (value === null || typeof value !== "object") return false;
  const keys = ["diagnostics", "targetImport"] as const;
  return (
    hasFields(
      value,
      "sessionId",
      "revision",
      "chats",
      ...keys.filter((key) => Object.hasOwn(value, key)),
    ) &&
    (!Object.hasOwn(value, "diagnostics") || isDiagnostics(value.diagnostics)) &&
    (!Object.hasOwn(value, "targetImport") || isTargetImport(value.targetImport)) &&
    isSessionIdentifier(value.sessionId) &&
    isSessionRevision(value.revision) &&
    isArrayOf(value.chats, isChat)
  );
}
