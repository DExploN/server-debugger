export interface Grants {
  serverIds: ReadonlySet<string>;
  // Decisions belong to one chat and use server IDs and container instance IDs.
  readonly containerDecisions: Map<string, Map<string, boolean>>;
}
