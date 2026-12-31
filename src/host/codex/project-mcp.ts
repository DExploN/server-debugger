import type { SettingsSource } from "../../contracts/agent.js";
import { SettingsRefusal } from "./settings.js";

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

export function projectMcp(
  layers: readonly { source: SettingsSource; mcp: Record<string, unknown> }[],
) {
  const servers: Record<string, Record<string, unknown>> = {};
  for (const { mcp, source } of layers) {
    for (const [id, entry] of Object.entries(mcp)) {
      if (
        !/^[a-zA-Z0-9_-]+$/.test(id) ||
        id in Object.prototype ||
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        entry instanceof Date
      )
        throw new SettingsRefusal(source, "mcp_servers");
      const server = (servers[id] ??= {});
      for (const [key, value] of Object.entries(entry)) {
        if (!valid(key, value)) throw new SettingsRefusal(source, "mcp_servers");
        server[key] = value;
      }
    }
  }
  const names = new Set<string>();
  const effective: Record<string, unknown> = {};
  const overrides: string[] = [];
  for (const [id, server] of Object.entries(servers)) {
    const stdio = "command" in server;
    const http = "url" in server;
    if (
      stdio === http ||
      (stdio
        ? "bearer_token_env_var" in server
        : "args" in server || "cwd" in server || "env_vars" in server)
    ) {
      const layer = layers.findLast(({ mcp }) => Object.hasOwn(mcp, id))!;
      throw new SettingsRefusal(layer.source, "mcp_servers");
    }
    if (server.enabled !== false) {
      if (reference(server.bearer_token_env_var)) names.add(server.bearer_token_env_var);
      if (Array.isArray(server.env_vars))
        for (const name of server.env_vars as string[]) names.add(name);
    }
    const { required, ...fields } = server;
    effective[id] = {
      environment_id: "local",
      enabled: true,
      tool_timeout_sec: null,
      ...(stdio && { args: [] }),
      ...fields,
      ...(required === true && { required }),
    };
    for (const [key, value] of Object.entries(server))
      overrides.push("mcp_servers." + id + "." + key + "=" + JSON.stringify(value));
  }
  return { servers, effective, overrides, names };
}
