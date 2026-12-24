import { hasFields, isArrayOf } from "./shape.js";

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

export interface AgentSessionView {
  readonly chatId: string;
  readonly availability: "connected" | "disconnected" | "unavailable" | "reset";
  readonly partial: boolean;
  readonly turns: readonly AgentTurn[];
}

export interface ChatSummary {
  readonly id: string;
  readonly title: string;
}

export interface AgentActions {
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
    hasFields(value, "chatId", "availability", "partial", "turns") &&
    isAgentId(value.chatId) &&
    (value.availability === "connected" ||
      value.availability === "disconnected" ||
      value.availability === "unavailable" ||
      value.availability === "reset") &&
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
