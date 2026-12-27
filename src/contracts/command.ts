export type CommandCall = UtilityCall | PipelineCall;

export interface UtilityCall {
  readonly kind: "utility";
  readonly toolId: string;
  readonly revision: string;
  readonly args: readonly CommandArgument[];
}

export interface PipelineCall {
  readonly kind: "pipeline";
  readonly toolId: "_pipeline";
  readonly revision: string;
  readonly args: readonly UtilityCall[];
}

export type CommandPart =
  | string
  | Readonly<{ _raw: string }>
  | Readonly<{ _substitution: CommandCall }>;

export type CommandArgument = CommandPart | Readonly<{ _concat: readonly CommandPart[] }>;

export interface CommandInput {
  readonly target: string;
  readonly command: CommandCall;
}
