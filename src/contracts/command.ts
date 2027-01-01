export type CommandCall = CommandStage | PipelineCall;
export type CommandStage = UtilityCall | DockerExecCall;

export interface UtilityCall {
  readonly kind: "utility";
  readonly sudo?: boolean;
  readonly toolId: string;
  readonly revision: string;
  readonly args: readonly CommandArgument[];
}

export interface PipelineCall {
  readonly kind: "pipeline";
  readonly toolId: "_pipeline";
  readonly revision: string;
  readonly args: readonly CommandStage[];
}

export interface DockerExecCall {
  readonly kind: "dockerExec";
  readonly sudo?: boolean;
  readonly toolId: "docker-exec";
  readonly revision: string;
  readonly args: readonly [container: string, command: UtilityCall];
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
