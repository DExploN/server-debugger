export const pluginExamples = "tests/contract.json";

export function isPluginSourcePath(value: unknown): value is string {
  return typeof value === "string" && /^(?:[\w-]+\/)*[\w-]+\.ts$/.test(value);
}
