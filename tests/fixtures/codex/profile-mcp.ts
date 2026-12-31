import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [, , marker, layer] = process.argv;
if (!marker) throw new Error("Missing marker");
appendFileSync(
  marker,
  process.env.FIXTURE_PROFILE === "synthetic-profile-value" &&
    process.env.FIXTURE_STDIO === "stdio-test-value" &&
    !Object.hasOwn(process.env, "FIXTURE_MISSING") &&
    !Object.hasOwn(process.env, "CODEX_FIXTURE_MISSING") &&
    !Object.hasOwn(process.env, "CODEX_FIXTURE_BLOCKED") &&
    layer === "personal"
    ? "ok"
    : "bad",
);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line) as {
    id?: number;
    method: string;
    params?: { protocolVersion?: string };
  };
  if (id === undefined) continue;
  const result =
    method === "initialize"
      ? {
          protocolVersion: params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "profile", version: "1" },
        }
      : method === "tools/list"
        ? { tools: [] }
        : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
