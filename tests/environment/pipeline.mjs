import assert from "node:assert/strict";
import { checkAccessLogs, expectedProtectedBytes } from "./seed.mjs";

const directory = "/home/tester/work/pipeline";
const fixtures = "/home/tester/fixtures";
const prod = "server-1";
const created = `${directory}/new`;
const existing = `${directory}/existing`;
const blocked = `${directory}/blocked`;
const cases = [
  ["read", null, "old\n"],
  ["literal-pattern", null, "old\n"],
  ["early-error", null, "old\n"],
  ["cancel-create", null, "old\n"],
  ["cancel-append-create", null, "old\n"],
  ["cancel-replace", null, "old\n"],
  ["cancel-append", null, "old\n"],
  ["blocked-target", null, "old\n"],
  ["blocked-destination", null, "old\n"],
  ["symlink-destination", null, "old\n"],
  ["sql", null, "old\n"],
  ["incompatible", null, "old\n"],
  ["unknown", null, "old\n"],
  ["private-match", null, "old\n"],
  ["private-absent", null, "old\n"],
  ["limited", null, "old\n"],
  ["no-streams", null, "old\n"],
  ...["read-error", "no-match"].flatMap((kind) =>
    ["replace", "append"].flatMap((mode) =>
      ["new", "existing"].map((name) => [`${kind}-${mode}-${name}`, null, "old\n"]),
    ),
  ),
  ["create", "one\n", "old\n"],
  ["replace", "one\n", "one\n"],
  ["append", "one\n", "one\ntwo\n"],
];

export async function runPipelineCases(run, test) {
  await run.exec(prod, ["install", "-d", "-m", "0700", directory]);
  await run.exec(prod, [
    "sh",
    "-ec",
    'umask 077; printf "old\\n" > "$1"; ln -s -- "$1" "$4"; printf "PRIVATE_INTERMEDIATE\\none\\n" > "$2"; printf "two\\n" > "$3"',
    "sh",
    existing,
    `${fixtures}/pipeline-one`,
    `${fixtures}/pipeline-two`,
    blocked,
  ]);
  const check = async (path, expected) => {
    if (expected === null) {
      await run.exec(prod, ["sh", "-ec", 'test ! -e "$1" && test ! -L "$1"', "sh", path]);
    } else {
      assert.equal(await run.exec(prod, ["cat", "--", path]), expected);
    }
  };
  await check(created, null);
  await check(existing, "old\n");
  for (const [scenario, expectedCreated, expectedExisting] of cases) {
    await test([`SD_PIPELINE_CASE=${scenario}`]);
    await check(created, expectedCreated);
    await check(existing, expectedExisting);
    assert.equal(await run.exec(prod, ["readlink", "--", blocked]), `${existing}\n`);
    await checkAccessLogs(run, 1);
    assert.equal(await run.readProtected(prod), expectedProtectedBytes);
  }
}
