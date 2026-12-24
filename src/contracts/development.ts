import { isAgentId, isAgentTurn, maxAgentTurns, type AgentTurn } from "./agent.js";
import { parsePluginInput, pluginId, type ToolSpec } from "./plugin.js";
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

export interface DraftFields {
  readonly name: string;
  readonly purpose: string;
}

export interface Draft extends DraftFields {
  readonly id: string;
  readonly revision: string;
  readonly base: string | null;
  readonly parameters: ToolSpec["input"];
  readonly output: ToolSpec["result"]["type"];
  readonly source: string | null;
  readonly sourceWithheld: boolean;
  readonly turns: readonly AgentTurn[];
}

export interface PluginCard extends DraftFields {
  readonly id: string;
  readonly version: string | null;
  readonly revision: string | null;
  readonly status: "ready" | "building" | "invalid" | "missing";
  readonly draft: boolean;
}

export type DraftSource = { readonly id: string } | null;
export type DraftUpdate = Draft | { readonly code: "CONFLICT" | "INVALID" };

export interface StudioActions {
  listPlugins(): Promise<readonly PluginCard[]>;
  editPlugin(source: DraftSource): Promise<Draft>;
  readDraft(draftId: string): Promise<Draft>;
  updateDraft(draftId: string, revision: string, fields: DraftFields): Promise<DraftUpdate>;
  developPrompt(id: string): Promise<Draft>;
}

export function isDraftSource(value: unknown): value is DraftSource {
  return value === null || (hasFields(value, "id") && isDraftId(value.id));
}

function text(value: unknown, max: number): value is string {
  return (
    typeof value === "string" && value.length <= max && !!value.trim() && !value.includes("\0")
  );
}

export function isDraftFields(value: unknown): value is DraftFields {
  return hasFields(value, "name", "purpose") && text(value.name, 128) && text(value.purpose, 4096);
}

export function isDraftRevision(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
}

export function isDraft(value: unknown): value is Draft {
  if (
    !hasFields(
      value,
      "id",
      "revision",
      "base",
      "name",
      "purpose",
      "parameters",
      "output",
      "source",
      "sourceWithheld",
      "turns",
    ) ||
    !isDraftId(value.id) ||
    !isDraftRevision(value.revision) ||
    !isDraftBase(value.base) ||
    !isDraftFields({ name: value.name, purpose: value.purpose }) ||
    (value.output !== "text" && value.output !== "json") ||
    (value.source !== null && !text(value.source, 128)) ||
    typeof value.sourceWithheld !== "boolean" ||
    !isArrayOf(value.turns, isAgentTurn, maxAgentTurns)
  )
    return false;
  try {
    parsePluginInput(value.parameters, value.id);
    return true;
  } catch {
    return false;
  }
}

export function isDraftUpdate(value: unknown): value is DraftUpdate {
  return (
    isDraft(value) ||
    (hasFields(value, "code") && (value.code === "CONFLICT" || value.code === "INVALID"))
  );
}

function isPluginCard(value: unknown): value is PluginCard {
  return (
    hasFields(value, "id", "name", "purpose", "version", "revision", "status", "draft") &&
    isDraftId(value.id) &&
    isDraftFields({ name: value.name, purpose: value.purpose }) &&
    (value.version === null || text(value.version, 128)) &&
    (value.revision === null || text(value.revision, 128)) &&
    (value.status === "ready" ||
      value.status === "building" ||
      value.status === "invalid" ||
      value.status === "missing") &&
    typeof value.draft === "boolean"
  );
}

export function isPluginList(value: unknown): value is readonly PluginCard[] {
  return isArrayOf(value, isPluginCard);
}

export interface DevelopmentActions {
  startDevelopment(draftId: string): Promise<DevThread>;
  requestChange(draftId: string, text: string): Promise<void>;
  publishDraft(draftId: string, base: string | null, revision?: string): Promise<PublishResult>;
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
