import { hasFields, isArrayOf } from "./shape.js";

const settingsSources = [
  "$CODEX_HOME/config.toml",
  "workspace/.codex/config.toml",
  "workspace/.codex/local.toml",
] as const;
export type SettingsSource = (typeof settingsSources)[number];
export const settingsFields = [
  "TOML",
  "file",
  "unknown",
  "model",
  "model_reasoning_effort",
  "mcp_servers",
  "permissions",
  "default_permissions",
  "sandbox_mode",
  "model_provider",
  "openai_base_url",
  "projects",
  "plugins",
  "marketplaces",
  "features",
] as const;
export type SettingsIssue = {
  code: "INVALID_SETTINGS";
  source: SettingsSource;
  field: (typeof settingsFields)[number];
};

export type DiagnosticRefusal =
  | SettingsIssue
  | { code: "TRUST_REQUIRED" | "WORKSPACE_UNAVAILABLE"; workspace: string }
  | { code: "SIGN_IN" | "PLAN_REQUIRED" | "POLICY_UNVERIFIED" | "CHECK_INCOMPLETE" };

function isWorkspace(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("/") &&
    value.endsWith("/workspace") &&
    value.length <= 4096 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
  );
}

export function isDiagnosticRefusal(value: unknown): value is DiagnosticRefusal {
  if (hasFields(value, "code", "source", "field"))
    return (
      value.code === "INVALID_SETTINGS" &&
      settingsSources.some((source) => source === value.source) &&
      settingsFields.some((field) => field === value.field)
    );
  if (hasFields(value, "code", "workspace"))
    return (
      (value.code === "TRUST_REQUIRED" || value.code === "WORKSPACE_UNAVAILABLE") &&
      isWorkspace(value.workspace)
    );
  return (
    hasFields(value, "code") &&
    (value.code === "SIGN_IN" ||
      value.code === "PLAN_REQUIRED" ||
      value.code === "POLICY_UNVERIFIED" ||
      value.code === "CHECK_INCOMPLETE")
  );
}

export type TurnId = string;
export const turnStatuses = ["inProgress", "completed", "failed", "interrupted"] as const;
export type TurnStatus = (typeof turnStatuses)[number];

export interface AgentMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly complete: boolean;
}

export interface AgentTurn {
  readonly id: TurnId;
  readonly status: TurnStatus;
  readonly messages: readonly AgentMessage[];
}

export type DiagnosticCheck = {
  version: string;
  workspace: string;
  status: "pending" | "ready" | "failed";
  refusal?: DiagnosticRefusal;
};

function isCheck(value: unknown): value is DiagnosticCheck {
  if (
    !hasFields(value, "version", "workspace", "status") &&
    !(
      hasFields(value, "version", "workspace", "status", "refusal") &&
      value.status === "failed" &&
      isDiagnosticRefusal(value.refusal)
    )
  )
    return false;
  return (
    typeof value.version === "string" &&
    /^\d+\.\d+\.\d+([-+][a-z0-9.-]+)?$/i.test(value.version) &&
    isWorkspace(value.workspace) &&
    (value.status === "ready" || value.status === "pending" || value.status === "failed")
  );
}

export interface AgentSessionView {
  readonly check?: DiagnosticCheck;
  readonly chatId: string;
  readonly availability: "connected" | "disconnected" | "unavailable";
  readonly partial: boolean;
  readonly turns: readonly AgentTurn[];
}

export interface ChatSummary {
  readonly id: string;
  readonly title: string;
}

export interface AgentActions {
  checkChat?(chatId: string): Promise<void>;
  sendMessage(chatId: string, text: string): Promise<TurnId>;
  interrupt(chatId: string, turnId: TurnId): Promise<void>;
  resume(chatId: string): Promise<AgentSessionView>;
  listChats(): Promise<readonly ChatSummary[]>;
}

export const maxMessageLength = 32_768;
export const maxAgentTurns = 32;
export const maxTurnMessages = 32;

export function isAgentId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && value.trim().length > 0;
}

export function isAgentInput(value: unknown): value is string {
  return typeof value === "string" && value.length <= maxMessageLength && value.trim().length > 0;
}

export function isTurnStatus(value: unknown): value is TurnStatus {
  return turnStatuses.some((status) => status === value);
}

function isMessage(value: unknown): value is AgentMessage {
  return (
    hasFields(value, "id", "role", "text", "complete") &&
    isAgentId(value.id) &&
    (value.role === "user" || value.role === "assistant") &&
    typeof value.text === "string" &&
    value.text.length <= maxMessageLength &&
    typeof value.complete === "boolean"
  );
}

export function isAgentTurn(value: unknown): value is AgentTurn {
  return (
    hasFields(value, "id", "status", "messages") &&
    isAgentId(value.id) &&
    isTurnStatus(value.status) &&
    isArrayOf(value.messages, isMessage, maxTurnMessages)
  );
}

export function isAgentSessionView(value: unknown): value is AgentSessionView {
  return (
    (hasFields(value, "chatId", "availability", "partial", "turns") ||
      (hasFields(value, "chatId", "availability", "partial", "turns", "check") &&
        isCheck(value.check))) &&
    isAgentId(value.chatId) &&
    (value.availability === "connected" ||
      value.availability === "disconnected" ||
      value.availability === "unavailable") &&
    typeof value.partial === "boolean" &&
    isArrayOf(value.turns, isAgentTurn, maxAgentTurns)
  );
}

export function isChatList(value: unknown): value is readonly ChatSummary[] {
  return isArrayOf(
    value,
    (chat): chat is ChatSummary =>
      hasFields(chat, "id", "title") && isAgentId(chat.id) && isAgentId(chat.title),
  );
}
