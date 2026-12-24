import { createServer } from "node:http";
import { once } from "node:events";

export async function fakeProvider(firstCall?: { name: string; arguments: string }) {
  const requests: unknown[] = [];
  let connections = 0;
  const server = createServer((request, response) => {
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
      requests.push(JSON.parse(body));
      response.writeHead(200, { "content-type": "text/event-stream" });
      const item =
        firstCall && requests.length === 1
          ? { type: "function_call", id: "fixture_item", call_id: "fixture_call", ...firstCall }
          : undefined;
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
      const result = { id: "fixture_response", status: "completed", output: item ? [item] : [] };
      response.end(
        "event: response.completed\ndata: " +
          JSON.stringify({ type: "response.completed", response: result }) +
          "\n\n",
      );
    });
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
