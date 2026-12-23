export const sessionVersion = 1;

export const sessionChannels = {
  bind: "session:bind:v1",
  confirm: "session:confirm:v1",
  snapshot: "session:snapshot:v1",
  subscribe: "session:subscribe:v1",
  unsubscribe: "session:unsubscribe:v1",
  change: "session:change:v1",
  rebind: "session:rebind:v1",
} as const;

export interface SessionView {
  readonly sessionId: string;
  readonly revision: number;
  // shortcut: only empty sessions are implemented in T02, add the chat schema in T03.
  readonly chats: readonly never[];
}

export const initialSessionView: SessionView = { sessionId: "local", revision: 0, chats: [] };

export interface Ide {
  snapshot(): Promise<SessionView>;
  onChange(cb: () => void): () => void;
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

export function isSessionView(value: unknown): value is SessionView {
  return (
    hasFields(value, "sessionId", "revision", "chats") &&
    isSessionIdentifier(value.sessionId) &&
    typeof value.revision === "number" &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0 &&
    Array.isArray(value.chats) &&
    value.chats.length === 0 &&
    Reflect.ownKeys(value.chats).length === 1
  );
}
