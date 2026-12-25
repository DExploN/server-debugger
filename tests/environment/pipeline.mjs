import assert from "node:assert/strict";
import { checkAccessLogs, expectedProtectedBytes } from "./seed.mjs";

const prod = "server-1";
const fixtures = "/home/tester/fixtures";

export async function runPipelineCases(run, test) {
  await run.exec(prod, [
    "sh",
    "-ec",
    `umask 077; printf "PRIVATE_INTERMEDIATE\\none earlier\\none\\n" > "$1"; /usr/bin/perl -e 'print "match | > first\\nmiss\\nmatch | > third\\n", "match | > outside\\n" x 20000' > "$2"`,
    "sh",
    `${fixtures}/pipeline-one`,
    `${fixtures}/input ' ;.env`,
  ]);
  for (const scenario of [
    "read",
    "limited",
    "private-match",
    "private-head",
    "private-grep-tail",
  ]) {
    await test([`SD_PIPELINE_CASE=${scenario}`]);
    await checkAccessLogs(run, 1);
    assert.equal(await run.readProtected(prod), expectedProtectedBytes);
  }
}
