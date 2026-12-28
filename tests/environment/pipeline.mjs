import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { checkAccessLogs, expectedProtectedBytes } from "./seed.mjs";

const prod = "server-1";
const fixtures = "/home/tester/fixtures";

export async function runPipelineCases(run, test) {
  await run.exec(prod, [
    "sh",
    "-ec",
    `umask 077; printf "PRIVATE_INTERMEDIATE\\none earlier\\none\\n" > "$1"; /usr/bin/perl -e 'print "match | > first\\nmiss\\nmatch | > third\\n", "match | > outside\\n" x 10000' > "$2"; test "$(wc -c < "$2")" -gt 131072`,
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
    "grep-file",
    "checked",
    "symfony",
  ]) {
    if (scenario === "checked") {
      const code = await run.exec(prod, [
        "sh",
        "-c",
        `
        set -e
        umask 077
        cd "$1"
        printf "%s\\n" "a b* ' ;" > literal-directory
        printf "%s\\n" "literal path matched" > "prefix-a b* ' ;-suffix"
        ln -s /dev/null special-file-link
        test ! -e absent-input
        set +e
        cat -- absent-input 2>/dev/null | head -n 1
        printf '%s' "$?"
      `,
        "sh",
        fixtures,
      ]);
      assert.equal(code, "0");
    }
    if (scenario === "symfony") {
      const input = await readFile(
        new URL("../fixtures/remote/symfony-docker.pl", import.meta.url),
        "utf8",
      );
      await run.exec(
        prod,
        ["sh", "-ec", 'umask 077; cat > "$1"; chmod 700 "$1"', "sh", `${fixtures}/docker`],
        { input },
      );
    }
    await test([`SD_PIPELINE_CASE=${scenario}`]);
    await checkAccessLogs(run, run.nodes);
    for (const service of [prod, "server-2"]) {
      assert.equal(await run.readProtected(service), expectedProtectedBytes);
    }
  }
}
