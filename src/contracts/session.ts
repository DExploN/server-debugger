import { isPublishedPrompt } from "./approval";
import type { ApprovalActions, WorkbenchPrompt } from "./approval";
import { hasFields, isArrayOf } from "./shape";
export { hasFields } from "./shape";
import { isDbConnectionView } from "./database";
import type { ConnectionId, DbConnectionView, DbLogin, SqlSubmission } from "./database";
import { isAgentSessionView } from "./agent";
import type { AgentActions, AgentSessionView } from "./agent";
import type { DevelopmentActions, StudioActions } from "./development";
import { isCompareProposal, type CompareProposal, type FileActions } from "./files";
import type { ArchiveActions } from "./audit";
import type { ResultActions } from "./results";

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
  setServers: "session:setServers:v1",
  decideContainer: "session:decideContainer:v1",
  closeChat: "session:closeChat:v1",
  connectDb: "session:connectDb:v1",
  submitSql: "session:submitSql:v1",
  readContainerLog: "session:readContainerLog:v1",
  auditEntries: "session:auditEntries:v1",
  loadArchive: "session:loadArchive:v1",
  exportLog: "session:exportLog:v1",
  listResults: "session:listResults:v1",
  readResultPage: "session:readResultPage:v1",
  previewCells: "session:previewCells:v1",
  discardPreview: "session:discardPreview:v1",
  shareCells: "session:shareCells:v1",
  sendMessage: "session:sendMessage:v1",
  interrupt: "session:interrupt:v1",
  resume: "session:resume:v1",
  listChats: "session:listChats:v1",
  listPlugins: "session:listPlugins:v1",
  editPlugin: "session:editPlugin:v1",
  readDraft: "session:readDraft:v1",
  updateDraft: "session:updateDraft:v1",
  developPrompt: "session:developPrompt:v1",
  startDevelopment: "session:startDevelopment:v1",
  requestChange: "session:requestChange:v1",
  replyPrompt: "session:replyPrompt:v1",
  replyFields: "session:replyFields:v1",
  decideTemplate: "session:decideTemplate:v1",
  publishDraftRevision: "session:publishDraftRevision:v1",
  publishDraft: "session:publishDraft:v1",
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
  readonly serverIds: readonly string[];
  readonly containerRequests: readonly ContainerRequestView[];
  readonly agent?: AgentSessionView;
  readonly prompts?: readonly Exclude<WorkbenchPrompt, { kind: "container" }>[];
  readonly comparisons?: readonly CompareProposal[];
  readonly databases?: readonly DbConnectionView[];
}

export type TargetRegistryReason = "missing-profile-files" | "invalid-profile" | "empty-list";

export interface ServerView {
  readonly id: string;
  readonly label: string;
}

export interface ContainerLogView {
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

export function isContainerLogView(value: unknown): value is ContainerLogView {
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

interface DiagnosticsView {
  readonly servers: readonly ServerView[];
  readonly actions: readonly ChatAction[];
}

export interface SessionView {
  readonly sessionId: string;
  readonly revision: number;
  readonly chats: readonly ChatView[];
  readonly diagnostics?: DiagnosticsView;
  readonly targetRegistryReason?: TargetRegistryReason;
}

export interface Ide
  extends
    AgentActions,
    DevelopmentActions,
    StudioActions,
    ApprovalActions,
    FileActions,
    ResultActions,
    ArchiveActions {
  snapshot(): Promise<SessionView>;
  onChange(cb: () => void): () => void;
  openChat(title: string): Promise<string>;
  setServers(chatId: string, serverIds: readonly string[]): Promise<void>;
  decideContainer(requestId: string, allow: boolean): Promise<void>;
  closeChat(chatId: string): Promise<void>;
  connectDb(input: DbLogin): Promise<ConnectionId>;
  submitSql(chatId: string, input: SqlSubmission): Promise<void>;
  readContainerLog(chatId: string, seq: number): Promise<ContainerLogView>;
}

export function isSessionIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && value.trim().length > 0;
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
    ...(["agent", "prompts", "comparisons", "databases"] as const).filter((key) =>
      Object.hasOwn(value, key),
    ),
  ] as const;
  return (
    hasFields(value, ...keys) &&
    (!("agent" in value) || (isAgentSessionView(value.agent) && value.agent.chatId === value.id)) &&
    (!("prompts" in value) || isArrayOf(value.prompts, isPublishedPrompt, 64)) &&
    (!("comparisons" in value) || isArrayOf(value.comparisons, isCompareProposal, 16)) &&
    (!("databases" in value) || isArrayOf(value.databases, isDbConnectionView)) &&
    isSessionIdentifier(value.id) &&
    isSessionIdentifier(value.title) &&
    isServerSelection(value.serverIds) &&
    isArrayOf(value.containerRequests, isContainerRequest)
  );
}

function isDiagnostics(value: unknown): value is DiagnosticsView {
  return (
    hasFields(value, "servers", "actions") &&
    isArrayOf(
      value.servers,
      (server): server is ServerView =>
        hasFields(server, "id", "label") &&
        isSessionIdentifier(server.id) &&
        isSessionIdentifier(server.label),
      256,
    ) &&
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
  return (
    (hasFields(value, "sessionId", "revision", "chats") ||
      (hasFields(value, "sessionId", "revision", "chats", "diagnostics") &&
        isDiagnostics(value.diagnostics)) ||
      (hasFields(value, "sessionId", "revision", "chats", "targetRegistryReason") &&
        (value.targetRegistryReason === "missing-profile-files" ||
          value.targetRegistryReason === "invalid-profile" ||
          value.targetRegistryReason === "empty-list"))) &&
    isSessionIdentifier(value.sessionId) &&
    typeof value.revision === "number" &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0 &&
    isArrayOf(value.chats, isChat)
  );
}
