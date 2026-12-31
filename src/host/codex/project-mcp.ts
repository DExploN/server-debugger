import type { SettingsSource } from "../../contracts/agent.js";
import { isTable, SettingsRefusal } from "./settings.js";

function text(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !value.includes("\0");
}

function reference(value: unknown): value is string {
  return text(value) && !(value in Object.prototype) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

function valid(key: string, value: unknown) {
  switch (key) {
    case "enabled":
    case "required":
      return typeof value === "boolean";
    case "command":
    case "cwd":
      return text(value);
    case "url": {
      if (!text(value) || !URL.canParse(value)) return false;
      const url = new URL(value);
      return (
        ["http:", "https:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    }
    case "bearer_token_env_var":
      return reference(value);
    case "env_vars":
      return Array.isArray(value) && value.every(reference);
    case "args":
    case "enabled_tools":
    case "disabled_tools":
      return (
        Array.isArray(value) &&
        value.every((item: unknown) =>
          key === "args" ? typeof item === "string" && !item.includes("\0") : text(item),
        )
      );
    case "startup_timeout_sec":
    case "tool_timeout_sec":
      return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
    default:
      return false;
  }
}

export class McpUnavailable extends Error {}

export function projectMcp(
  layers: readonly { source: SettingsSource; mcp: Record<string, unknown> }[],
) {
  const servers: Record<string, Record<string, unknown>> = {};
  // Only config/read verification needs env. Codex loads it from the profile itself.
  const profileEnv = new Map<string, Record<string, unknown>>();
  for (const { mcp, source } of layers) {
    for (const [id, entry] of Object.entries(mcp)) {
      if (!/^[a-zA-Z0-9_-]+$/.test(id) || id in Object.prototype || !isTable(entry))
        throw new SettingsRefusal(source, "mcp_servers");
      const server = (servers[id] ??= {});
      for (const [key, value] of Object.entries(entry)) {
        if (key === "env") {
          if (
            source !== "$CODEX_HOME/config.toml" ||
            !isTable(value) ||
            !Object.entries(value).every(
              ([name, item]) => reference(name) && typeof item === "string" && !item.includes("\0"),
            )
          )
            throw new SettingsRefusal(source, "mcp_servers");
          profileEnv.set(id, { ...value });
          continue;
        }
        if (!valid(key, value)) throw new SettingsRefusal(source, "mcp_servers");
        server[key] = value;
      }
    }
  }
  const names = new Map<string, "optional" | "bearer">();
  const effective: Record<string, unknown> = {};
  const overrides: string[] = [];
  for (const [id, server] of Object.entries(servers)) {
    const stdio = "command" in server;
    const http = "url" in server;
    if (
      stdio === http ||
      (stdio
        ? "bearer_token_env_var" in server
        : "args" in server || "cwd" in server || "env_vars" in server || profileEnv.has(id))
    ) {
      const layer = layers.findLast(({ mcp }) => Object.hasOwn(mcp, id))!;
      throw new SettingsRefusal(layer.source, "mcp_servers");
    }
    if (server.enabled !== false) {
      if (reference(server.bearer_token_env_var)) names.set(server.bearer_token_env_var, "bearer");
      if (Array.isArray(server.env_vars))
        for (const name of server.env_vars as string[])
          if (!names.has(name)) names.set(name, "optional");
    }
    const { required, ...fields } = server;
    effective[id] = {
      environment_id: "local",
      enabled: true,
      tool_timeout_sec: null,
      ...(stdio && { args: [] }),
      ...(profileEnv.has(id) && { env: profileEnv.get(id) }),
      ...fields,
      ...(required === true && { required }),
    };
    for (const [key, value] of Object.entries(server))
      overrides.push("mcp_servers." + id + "." + key + "=" + JSON.stringify(value));
  }
  return { servers, effective, overrides, names };
}
