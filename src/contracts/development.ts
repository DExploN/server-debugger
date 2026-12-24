import { isAgentId, isAgentTurn, maxAgentTurns, type AgentTurn } from "./agent.js";
import { pluginId } from "./plugin.js";
import { hasFields, isArrayOf } from "./shape.js";

export interface DevThread {
  readonly draftId: string;
  readonly threadId: string;
  readonly base: string | null;
  readonly turns: readonly AgentTurn[];
}

export type PublishResult =
  | "published"
  | "unchanged"
  | "superseded"
  | { readonly code: "CONFLICT" | "INVALID" | "UNAVAILABLE" };

export interface DevelopmentActions {
  startDevelopment(draftId: string): Promise<DevThread>;
  requestChange(draftId: string, text: string): Promise<void>;
  publishDraft(draftId: string, base: string | null): Promise<PublishResult>;
}

export function isDraftId(value: unknown): value is string {
  return pluginId(value) && value !== "pipeline" && value !== "container-restart";
}

export function isDraftBase(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
}

export function isDevThread(value: unknown): value is DevThread {
  return (
    hasFields(value, "draftId", "threadId", "base", "turns") &&
    isDraftId(value.draftId) &&
    isAgentId(value.threadId) &&
    isDraftBase(value.base) &&
    isArrayOf(value.turns, isAgentTurn, maxAgentTurns)
  );
}

export function isPublishResult(value: unknown): value is PublishResult {
  return (
    value === "published" ||
    value === "unchanged" ||
    value === "superseded" ||
    (hasFields(value, "code") &&
      (value.code === "CONFLICT" || value.code === "INVALID" || value.code === "UNAVAILABLE"))
  );
}
