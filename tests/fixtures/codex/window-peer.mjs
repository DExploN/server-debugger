import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const binary = "/usr/lib/server-debugger/codex";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write(execFileSync(binary, args));
} else {
  const baseUrl = readFileSync(new URL("provider-url", import.meta.url), "utf8");
  if (args[0] !== "app-server" || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(baseUrl))
    throw new Error("Expected the container-local Responses fixture");

  const server = spawn(binary, [...args, "-c", "openai_base_url=" + JSON.stringify(baseUrl)], {
    env: process.env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const configs = new Set();
  const replies = createInterface({ input: server.stdout });
  replies.on("line", (line) => {
    const frame = JSON.parse(line);
    // The production verifier expects the default route. Hide only the attested fixture endpoint.
    if (configs.delete(frame.id) && frame.result?.config?.openai_base_url === baseUrl)
      frame.result.config.openai_base_url = null;
    process.stdout.write(JSON.stringify(frame) + "\n");
  });

  const requests = createInterface({ input: process.stdin });
  requests.on("line", (line) => {
    const { id, method } = JSON.parse(line);
    if (method === "account/read") {
      // The fixture has no ChatGPT credentials. The real server handles all other RPCs.
      const result = {
        account: {
          type: "chatgpt",
          email: "user@example.test",
          planType: "plus",
          workspaceName: null,
        },
        userId: null,
        requiresOpenaiAuth: true,
        workspaceRouting: null,
      };
      process.stdout.write(JSON.stringify({ id, result }) + "\n");
    } else {
      if (method === "config/read") configs.add(id);
      server.stdin.write(line + "\n");
    }
  });
  requests.on("close", () => server.stdin.end());
  server.on("exit", (code) => {
    requests.close();
    process.stdin.destroy();
    process.exitCode = code ?? 1;
  });
}
