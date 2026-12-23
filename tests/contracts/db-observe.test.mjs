import assert from "node:assert/strict";
import { test } from "node:test";
import { statements } from "../environment/db/cases.mjs";
import { verifyPostgres } from "../environment/db/observe.mjs";

const marker = "fixture-marker";
const observed = `reader|shop|server-debugger|LOG:  execute C_1: ${statements.control}\n`;
const fetch = `reader|shop|server-debugger|LOG:  execute fetch from C_1: ${statements.control}\n`;

function check(log, authFailures = 0) {
  return verifyPostgres(
    { exec: async () => log },
    (sql) => {
      if (sql.startsWith("SELECT id, status")) return "1|ok\n2|failed\n3|failed\n";
      if (sql.startsWith("SELECT id FROM")) return "2\n3\n";
      assert.match(sql, /^SELECT count\(\*\)/);
      return "0\n";
    },
    ["control"],
    authFailures,
    marker,
  );
}

await test("PostgreSQL observation counts initial statements across protocol and application name", async () => {
  await check(observed + fetch + "admin|shop|psql|LOG:  statement: SELECT 1\n");
  await assert.rejects(
    check(observed + `reader|shop|server-debugger|LOG:  statement: ${statements.cancelled}\n`),
    { code: "DB_QUERY_OBSERVATION" },
  );
  const unexpected = "reader|shop|unexpected|client|LOG:  statement: SELECT 1\n";
  await assert.rejects(check(observed + unexpected), { code: "DB_UNEXPECTED_CLIENT" });
});

await test("PostgreSQL observation verifies authentication and guards diagnostic output", async () => {
  await check(
    observed + 'reader|shop||FATAL:  password authentication failed for user "reader"\n',
    1,
  );
  await assert.rejects(check(observed, 1), { code: "DB_AUTH_OBSERVATION" });
  await assert.rejects(check(observed + marker), { message: "DB_LOG_DISCLOSURE" });
});
