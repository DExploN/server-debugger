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
}

export type TargetRegistryReason = "missing-profile-files" | "invalid-profile" | "empty-list";

export interface SessionView {
  readonly sessionId: string;
  readonly revision: number;
  readonly chats: readonly ChatView[];
  readonly targetRegistryReason?: TargetRegistryReason;
}

export interface Ide {
  snapshot(): Promise<SessionView>;
  onChange(cb: () => void): () => void;
  openChat(title: string): Promise<string>;
  setServers(chatId: string, serverIds: readonly string[]): Promise<void>;
  decideContainer(requestId: string, allow: boolean): Promise<void>;
  closeChat(chatId: string): Promise<void>;
}

export function hasFields<K extends string>(
  value: unknown,
  ...fields: K[]
): value is Record<K, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return (
    Reflect.ownKeys(value).length === fields.length &&
    fields.every((field) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      return descriptor !== undefined && Object.hasOwn(descriptor, "value");
    })
  );
}

export function isSessionIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && value.trim().length > 0;
}

function isArrayOf<T>(
  value: unknown,
  isItem: (item: unknown) => item is T,
  limit = Infinity,
): value is readonly T[] {
  if (!Array.isArray(value) || value.length > limit) return false;
  if (Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let index = 0; index < value.length; index++) {
    const item = Object.getOwnPropertyDescriptor(value, index);
    if (!item || !Object.hasOwn(item, "value") || !isItem(item.value)) return false;
  }
  return true;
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
    hasFields(value, "id", "title", "serverIds", "containerRequests") &&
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
