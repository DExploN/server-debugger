import { createServer } from "node:http";
import { once } from "node:events";

type Call = { name: string; arguments: string; namespace?: string };
type Message = { role: "assistant"; content: { type: "output_text"; text: string }[] };

export async function fakeProvider(
  firstCall?: Call | ((request: unknown) => Call | Message | 400),
  holdFirst?: (release: () => void) => void,
) {
  const requests: unknown[] = [];
  let connections = 0;
  const httpSockets = new WeakSet();
  let httpConnections = 0;
  const server = createServer((request, response) => {
    if (!httpSockets.has(request.socket)) {
      httpSockets.add(request.socket);
      httpConnections++;
    }
    if (request.method === "GET" && request.url?.startsWith("/v1/models?")) {
      response.writeHead(200, { "content-type": "application/json" }).end('{"models":[]}');
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/responses") {
      response.writeHead(404).end();
      return;
    }
    request.setEncoding("utf8");
    let body = "";
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      const request: unknown = JSON.parse(body);
      requests.push(request);
      if (holdFirst && requests.length === 1) holdFirst(() => respond(request));
      else respond(request);
    });
    function respond(request: unknown) {
      const scripted =
        typeof firstCall === "function"
          ? firstCall(request)
          : requests.length === 1
            ? firstCall
            : undefined;
      if (scripted === 400) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Fixture model rejected" } }));
        return;
      }
      const id = typeof firstCall === "function" ? String(requests.length) : "";
      const item =
        scripted &&
        ("name" in scripted
          ? {
              type: "function_call",
              id: "fixture_item" + id,
              call_id: "fixture_call" + id,
              ...scripted,
            }
          : { type: "message", id: "fixture_message" + id, status: "completed", ...scripted });
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (item) {
        for (const type of ["response.output_item.added", "response.output_item.done"]) {
          response.write(
            "event: " +
              type +
              "\ndata: " +
              JSON.stringify({ type, item, output_index: 0 }) +
              "\n\n",
          );
        }
      }
      const result = {
        id: "fixture_response" + id,
        status: "completed",
        output: item ? [item] : [],
      };
      response.end(
        "event: response.completed\ndata: " +
          JSON.stringify({ type: "response.completed", response: result }) +
          "\n\n",
      );
    }
  });
  server.on("connection", () => connections++);
  server.on("upgrade", (_request, socket) => {
    socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture needs an IPv4 endpoint");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    firstConnection: once(server, "connection").then(() => undefined),
    get nonHttpConnections() {
      return connections - httpConnections;
    },
    get connections() {
      return connections;
    },
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

export function commandProvider(command: string, skills: string[]) {
  let step = 0;
  const samples = ["global", "shared", "personal"];
  return fakeProvider((request) => {
    const { tools, input } = request as {
      tools: { name?: string }[];
      input: { output?: unknown; content?: { text?: string }[] }[];
    };
    const text = input.at(-1)?.content?.[0]?.text;
    if (text === "reject-on-provider") return 400;
    if (text === "second-input")
      return { name: "search_tools", namespace: "functions", arguments: '{"query":"fixture"}' };
    const id = text === "hold response" ? "global" : samples.shift();
    if (id) {
      const namespace = "mcp__" + id;
      if (!tools.some((tool) => tool.name === namespace)) return 400;
      return { namespace, name: "sample", arguments: "{}" };
    }
    if (step > skills.length)
      return { role: "assistant", content: [{ type: "output_text", text: "done" }] };
    if (!tools.some((tool) => tool.name === "exec_command")) return 400;
    const lines = input
      .flatMap((item) => (typeof item.output === "string" ? item.output.split("\n") : []))
      .filter((line) => line.startsWith(command + " "));
    const cmd = step === 0 ? "/bin/busybox cat " + skills.join(" ") : lines[step - 1];
    if (
      !cmd ||
      (step && cmd !== command + " " + (step === 1 ? "global" : "diagnostic") + "-check-body")
    )
      return 400;
    step++;
    return {
      name: "exec_command",
      arguments: JSON.stringify({ cmd, login: false, yield_time_ms: 30000 }),
    };
  });
}

export async function guestMcp() {
  const calls: string[] = [];
  const pending = Promise.withResolvers<() => void>();
  const server = createServer((request, response) => {
    const id = request.url?.slice(1);
    if (
      !id ||
      !["global", "shared", "personal"].includes(id) ||
      request.headers.authorization !==
        (id === "personal" ? "Bearer synthetic-mcp-secret" : undefined)
    )
      throw new Error("Unexpected MCP endpoint or credentials");
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      const rpc = JSON.parse(body) as {
        id?: number;
        method: string;
        params: { name: string; protocolVersion: string };
      };
      if (rpc.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      let result: unknown = {};
      if (rpc.method === "initialize")
        result = {
          protocolVersion: rpc.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: id, version: "1" },
        };
      if (rpc.method === "tools/list")
        result = {
          tools: [
            {
              name: "sample",
              description: "Read fixture",
              inputSchema: { type: "object", properties: {} },
              annotations: { readOnlyHint: true },
            },
          ],
        };
      if (rpc.method === "tools/call") {
        if (rpc.params.name !== "sample") throw new Error("Unknown MCP tool");
        calls.push(id);
        result = { content: [{ type: "text", text: "sample-" + id }] };
      }
      const reply = () => {
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      };
      if (rpc.method === "tools/call" && calls.length === 4) pending.resolve(reply);
      else reply();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing MCP endpoint");
  return { calls, pending: pending.promise, url: "http://127.0.0.1:" + address.port, server };
}
