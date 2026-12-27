import { isPublishedPrompt } from "./approval.js";
import type { ApprovalActions, WorkbenchPrompt } from "./approval.js";
import { hasFields, isArrayOf, isSessionIdentifier, isSessionRevision } from "./shape.js";
export { hasFields, isSessionIdentifier, isSessionRevision } from "./shape.js";
import { isAgentSessionView } from "./agent.js";
import type { AgentActions, AgentSessionView } from "./agent.js";
import { isCompareProposal, type CompareProposal, type FileActions } from "./files.js";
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
  terminalServers: "session:terminalServers:v1",
  readTerminal: "session:readTerminal:v1",
  exportTerminal: "session:exportTerminal:v1",
  subscribeTerminal: "session:subscribeTerminal:v1",
  unsubscribeTerminal: "session:unsubscribeTerminal:v1",
  terminalChange: "session:terminalChange:v1",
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
  readonly model?: SelectedModel;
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
  readonly levels: readonly string[];
  readonly recommended: string;
}

export interface SelectedModel extends ModelView {
  readonly effort: string;
}

export const maxModels = 512;

function isModel(value: unknown, ...extra: "effort"[]): value is ModelView {
  return (
    hasFields(value, "id", "displayName", "isDefault", "levels", "recommended", ...extra) &&
    isSessionIdentifier(value.id) &&
    isSessionIdentifier(value.displayName) &&
    typeof value.isDefault === "boolean" &&
    isArrayOf(value.levels, isSessionIdentifier, 32) &&
    new Set(value.levels).size === value.levels.length &&
    isSessionIdentifier(value.recommended) &&
    value.levels.includes(value.recommended)
  );
}

export function isModelCatalog(value: unknown): value is readonly ModelView[] {
  return (
    isArrayOf(value, (entry): entry is ModelView => isModel(entry), maxModels) &&
    new Set(value.map(({ id }) => id)).size === value.length
  );
}

interface TargetImportView {
  readonly revision: number;
  readonly status: "loading" | "ready" | "unavailable";
  readonly servers: readonly ServerView[];
}

export interface SessionView {
  readonly sessionId: string;
  readonly revision: number;
  readonly chats: readonly ChatView[];
  readonly targetImport?: TargetImportView;
}

export interface Ide extends AgentActions, ApprovalActions, FileActions, TerminalActions {
  snapshot(): Promise<SessionView>;
  onChange(cb: () => void): () => void;
  listModels(requestId: string): Promise<readonly ModelView[]>;
  cancelModels(requestId: string): Promise<void>;
  openChat(title: string): Promise<string>;
  setModel(chatId: string, modelId: string, effort: string): Promise<void>;
  setServers(chatId: string, serverIds: readonly string[], revision?: number): Promise<void>;
  decideContainer(requestId: string, allow: boolean): Promise<void>;
  closeChat(chatId: string): Promise<void>;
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
    (!("model" in value) ||
      (hasFields(
        value.model,
        "id",
        "displayName",
        "isDefault",
        "levels",
        "recommended",
        "effort",
      ) &&
        isSessionIdentifier(value.model.effort) &&
        isModel(value.model, "effort") &&
        value.model.levels.includes(value.model.effort))) &&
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

export function isSessionView(value: unknown): value is SessionView {
  if (value === null || typeof value !== "object") return false;
  const keys = ["targetImport"] as const;
  return (
    hasFields(
      value,
      "sessionId",
      "revision",
      "chats",
      ...keys.filter((key) => Object.hasOwn(value, key)),
    ) &&
    (!Object.hasOwn(value, "targetImport") || isTargetImport(value.targetImport)) &&
    isSessionIdentifier(value.sessionId) &&
    isSessionRevision(value.revision) &&
    isArrayOf(value.chats, isChat)
  );
}
