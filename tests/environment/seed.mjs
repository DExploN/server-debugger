import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

export const expectedProtectedBytes = "protected\n";

const fixtures = [
  {
    service: "server-1",
    alias: "test-prod",
    config: "proxy_read_timeout 30s;\n",
    log: "GET /index 200 ok\nGET /api/orders 502 timeout\nGET /api/cart 502 refused\n",
  },
  {
    service: "server-2",
    alias: "test-stage",
    config: "proxy_read_timeout 60s;\n",
    log: "GET /health 200 stage\n",
  },
];

export async function checkAccessLogs(run, nodes) {
  const logs = [];
  for (const { service, alias, log } of fixtures.slice(0, nodes)) {
    const bytes = run.observe
      ? await run.observe(service, "read", "/var/log/nginx/access.log")
      : await run.exec(service, ["cat", "/var/log/nginx/access.log"]);
    assert.equal(bytes, log, `${alias} log`);
    logs.push(bytes);
  }
  return logs;
}

export async function seed(run, nodes) {
  if (nodes !== 1 && nodes !== 2) throw new Error("Expected one or two SSH nodes");
  const input = await readFile(new URL("./seed.sh", import.meta.url), "utf8");
  const initialProtected = new Map();
  for (const { service, alias, config } of fixtures.slice(0, nodes)) {
    await run.exec(service, ["sh", "-s", "--", alias], { input });
    assert.equal(
      await run.exec(service, ["cat", "/etc/nginx/nginx.conf"]),
      config,
      `${alias} config`,
    );
    assert.equal(
      await run.exec(service, ["stat", "-c", "%u:%g:%a", "/home/tester/root-only"]),
      "0:0:600\n",
      `${alias} protected file permissions`,
    );
    if (run.readProtected) {
      const bytes = await run.readProtected(service);
      assert.equal(bytes, expectedProtectedBytes, `${alias} initial protected bytes`);
      initialProtected.set(service, bytes);
    }
  }
  await checkAccessLogs(run, nodes);
  return initialProtected;
}
