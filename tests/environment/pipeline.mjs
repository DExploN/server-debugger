import assert from "node:assert/strict";
import { checkAccessLogs, expectedProtectedBytes } from "./seed.mjs";

const directory = "/home/tester/work/pipeline";
const fixtures = "/home/tester/fixtures";
const prod = "server-1";
const created = `${directory}/new`;
const existing = `${directory}/existing`;
const cases = ["read", "limited", "cancel-replace", "private-match"];

export async function runPipelineCases(run, test) {
  await run.exec(prod, ["install", "-d", "-m", "0700", directory]);
  await run.exec(prod, [
    "sh",
    "-ec",
    'umask 077; printf "old\\n" > "$1"; printf "PRIVATE_INTERMEDIATE\\none\\n" > "$2"',
    "sh",
    existing,
    `${fixtures}/pipeline-one`,
  ]);
  const check = async (path, expected) => {
    assert.equal(await run.observe(prod, "read", path), expected);
  };
  await check(created, null);
  await check(existing, "old\n");
  for (const scenario of cases) {
    await test([`SD_PIPELINE_CASE=${scenario}`]);
    await check(created, null);
    await check(existing, "old\n");
    await checkAccessLogs(run, 1);
    assert.equal(await run.readProtected(prod), expectedProtectedBytes);
  }
}
