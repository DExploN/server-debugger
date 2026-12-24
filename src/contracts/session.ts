import { hasFields, isArrayOf } from "./shape";
export { hasFields } from "./shape";
import type { ConnectionId, DbLogin } from "./database";
import { isAgentSessionView } from "./agent";
import type { AgentActions, AgentSessionView } from "./agent";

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
  sendMessage: "session:sendMessage:v1",
  interrupt: "session:interrupt:v1",
  resume: "session:resume:v1",
  listChats: "session:listChats:v1",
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
}

export type TargetRegistryReason = "missing-profile-files" | "invalid-profile" | "empty-list";

export interface SessionView {
  readonly sessionId: string;
  readonly revision: number;
  readonly chats: readonly ChatView[];
  readonly targetRegistryReason?: TargetRegistryReason;
}

export interface Ide extends AgentActions {
  snapshot(): Promise<SessionView>;
  onChange(cb: () => void): () => void;
  openChat(title: string): Promise<string>;
  setServers(chatId: string, serverIds: readonly string[]): Promise<void>;
  decideContainer(requestId: string, allow: boolean): Promise<void>;
  closeChat(chatId: string): Promise<void>;
  connectDb(input: DbLogin): Promise<ConnectionId>;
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
  return (
    (hasFields(value, "id", "title", "serverIds", "containerRequests") ||
      (hasFields(value, "id", "title", "serverIds", "containerRequests", "agent") &&
        isAgentSessionView(value.agent) &&
        value.agent.chatId === value.id)) &&
    isSessionIdentifier(value.id) &&
    isSessionIdentifier(value.title) &&
    isServerSelection(value.serverIds) &&
    isArrayOf(value.containerRequests, isContainerRequest)
  );
}

export function isSessionView(value: unknown): value is SessionView {
  return (
    (hasFields(value, "sessionId", "revision", "chats") ||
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
