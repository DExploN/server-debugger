import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const root = "/home/tester/config-compare";
const file = `${root}/nginx [test] 'config'.bin`;
const original = { "server-1": "66 0 10 254", "server-2": "65 0 10 255" };
const octets = { "server-1": "\\102\\000\\012\\376", "server-2": "\\101\\000\\012\\377" };
const external = "67 0 10 253";
export const sftpCases = ["cancel", "stale-source", "stale-destination", "direction", "allow"];
export const sftpMarker = "FULL_FILE_MARKER";

const write = (exec, node, bytes) =>
  exec(node, ["sh", "-ec", 'umask 077; printf "%b" "$1" > "$2"', "sh", bytes, file]);

export async function runSftpCases(exec, test) {
  for (const node of Object.keys(original)) {
    await exec(node, ["install", "-d", "-m", "0700", root]);
    await exec(node, [
      "sh",
      "-ec",
      'umask 077; printf "%s" "$2" > "$1/private"; head -c 131073 /dev/zero > "$1/large"; head -c 131072 /dev/zero > "$1/limit"; cp "$1/private" "$1/unreadable"; chmod 000 "$1/unreadable"; cp "$1/private" "$1/locked"; chmod 400 "$1/locked"',
      "sh",
      root,
      `${sftpMarker}_${node}`,
    ]);
  }

  for (const scenario of sftpCases) {
    for (const [node, bytes] of Object.entries(octets)) await write(exec, node, bytes);
    const stale =
      scenario === "stale-source"
        ? "server-2"
        : scenario === "stale-destination"
          ? "server-1"
          : undefined;
    const running = test([`SD_SFTP_CASE=${scenario}`], `sftp-${scenario}`);
    if (stale) {
      const deadline = Date.now() + 15_000;
      const mutate = async () => {
        for (;;) {
          const ready = await exec("test-runner", [
            "sh",
            "-c",
            'if test -f "$1"; then printf ready; fi',
            "sh",
            `/output/${scenario}.approval`,
          ]);
          if (ready === "ready") break;
          assert.ok(Date.now() < deadline, "SFTP write approval was never published");
          await delay(50);
        }
        await write(exec, stale, "\\103\\000\\012\\375");
        await exec("test-runner", ["touch", `/output/${scenario}.ready`]);
      };
      const results = await Promise.allSettled([running, mutate()]);
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
      }
    } else {
      await running;
    }

    for (const [node, initial] of Object.entries(original)) {
      const bytes = (await exec(node, ["od", "-An", "-v", "-tu1", "--", file]))
        .trim()
        .replace(/\s+/g, " ");
      const expected =
        scenario === "allow" ? original["server-2"] : node === stale ? external : initial;
      assert.equal(bytes, expected, `${scenario}: ${node} bytes`);
      assert.equal(await exec(node, ["find", root, "-name", ".sd-*", "-print"]), "");
    }
  }
}
