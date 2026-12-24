export const pluginExamples = "tests/contract.json";

export function isPluginSourcePath(value: unknown): value is string {
  return typeof value === "string" && /^(?:[\w-]+\/)*[\w-]+\.ts$/.test(value);
}

export function isDraftPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 256 &&
    /^(?:plugin\.json|tests\/(?:contract|cases)\.json|(?:[\w-]+\/)*[\w.-]+\.ts)$/.test(value)
  );
}

export function isWritableDraftPath(value: unknown): value is string {
  return (
    isDraftPath(value) &&
    (value === "plugin.json" ||
      value === "tests/cases.json" ||
      value === pluginExamples ||
      isPluginSourcePath(value))
  );
}
