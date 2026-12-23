import type { ToolSpec } from "./plugin";
import type { DbDestination } from "./database";

type FileResource<Access extends "read" | "write" = "read" | "write"> = {
  readonly kind: "file";
  readonly targetId: string;
  readonly path: string;
  readonly access: Access;
};

type Resource =
  | FileResource
  | {
      readonly kind: "database";
      readonly targetId: string;
      readonly connectionId: string;
    };

type TemplateArgument =
  | string
  | {
      readonly type: "integer";
      readonly parameter: string;
      readonly min: number;
      readonly max: number;
    }
  | { readonly type: "path"; readonly parameter: string };

type Command =
  | {
      readonly kind: "pipeline";
      readonly stages: readonly (
        | { readonly toolId: "cat"; readonly path: string }
        | { readonly toolId: "grep"; readonly pattern: string }
        | { readonly toolId: "tail"; readonly lines: number }
      )[];
    }
  | { readonly kind: "text"; readonly text: string; readonly stdin?: string }
  | {
      readonly kind: "template";
      readonly template: {
        readonly utilityId: string;
        readonly executable: string;
        readonly description: string;
        readonly args: readonly TemplateArgument[];
        readonly effect: ApprovalPrompt["effect"];
        readonly input?: ToolSpec["input"];
      };
      readonly parameters: Readonly<Record<string, string | number>>;
    };

export type ApprovalAction = {
  readonly targetIds: readonly string[];
  readonly resources: readonly Resource[];
} & (
  | {
      readonly kind: "ssh";
      readonly containerId?: string;
      readonly command: Command;
      readonly redirect?: {
        readonly mode: ">" | ">>";
        readonly destination?: FileResource<"write">;
      };
    }
  | {
      readonly kind: "sftp";
      readonly source: FileResource<"read">;
      readonly destination?: FileResource<"write">;
    }
  | {
      readonly kind: "sql";
      readonly connectionId: string;
      readonly text: string;
      readonly destination?: DbDestination;
    }
  | { readonly kind: "chain"; readonly steps: readonly ApprovalAction[] }
  | {
      readonly kind: "compare";
      readonly left: FileResource<"read">;
      readonly right: FileResource<"read">;
    }
);

export interface ApprovalPrompt {
  readonly id: string;
  readonly chatId: string;
  readonly targetIds: readonly string[];
  readonly action: ApprovalAction;
  readonly text?: string;
  readonly warning?: string;
  readonly effect: "read" | "write" | "unknown";
  readonly delivery: "agent" | "private" | "save";
}

export type Decision =
  | { readonly kind: "allow" | "deny" | "develop" }
  | { readonly kind: "edit"; readonly input: unknown };
