import assert from "node:assert/strict";
import { checkAccessLogs, expectedProtectedBytes } from "./seed.mjs";

const prod = "server-1";
const fixtures = "/home/tester/fixtures";

export async function runPipelineCases(run, test) {
  await run.exec(prod, [
    "sh",
    "-ec",
    `umask 077; printf "PRIVATE_INTERMEDIATE\\none earlier\\none\\n" > "$1"; /usr/bin/perl -e 'print "match | > first\\nmiss\\nmatch | > third\\n", "match | > outside\\n" x 20000' > "$2"; printf "3 CRITICAL third\\n1 CRITICAL first\\n3 CRITICAL third\\n2 CRITICAL second\\n4 INFO ignored\\n" > "$3"`,
    "sh",
    `${fixtures}/pipeline-one`,
    `${fixtures}/input ' ;.env`,
    `${fixtures}/pipeline-sort`,
  ]);
  for (const scenario of [
    "read",
    "limited",
    "private-match",
    "private-head",
    "private-grep-tail",
    "grep-file",
    "sort-lines",
  ]) {
    await test([`SD_PIPELINE_CASE=${scenario}`]);
    await checkAccessLogs(run, 1);
    assert.equal(await run.readProtected(prod), expectedProtectedBytes);
  }
}
