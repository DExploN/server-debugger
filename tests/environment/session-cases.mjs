import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "./ssh.mjs";

const stages = ["server-1", "server-2"];
const path = "/home/tester/work";
export async function sessionIsolation({ exec }) {
  return Promise.all(
    stages.map(async (service) => (await exec(service, ["cat", `${path}/acceptance`])).trim()),
  );
}

export async function runSessionCases(run, test) {
  const marker = `sd-${randomUUID()}`;
  await writeFile(run, "server-1", `${path}/acceptance`, `${marker}\n`);
  await writeFile(run, "server-2", `${path}/acceptance`, `${marker}\n`);
  await writeFile(
    run,
    "server-1",
    "/home/tester/fixtures/session-stderr",
    `${marker}-private-stderr\n`,
  );
  assert.deepEqual(await sessionIsolation(run), [marker, marker]);

  await test([`SD_SESSION_MARKER=${marker}`], [`${marker}-private-stderr`]);
  assert.deepEqual(await sessionIsolation(run), [marker, marker]);
  const operatorReport = JSON.parse(
    await run.observe("test-runner", "read", "/output/sessions.json"),
  );
  assert.deepEqual(operatorReport, {
    status: "ok",
    chronology: [
      [1, "SSH"],
      [2, "SFTP"],
      [3, "SSH"],
    ],
  });
  return marker;
}
