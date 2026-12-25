import { addAbortListener } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { run } from "./integration.mjs";
import { integrationImages, localSettings } from "./local-settings.mjs";
import { checkEngine, createEngineController, readEngine } from "../tests/environment/control.mjs";
import { createTiming } from "../tests/environment/timing.mjs";
import { readWorkspaceInput, workspaceMounts } from "../tests/environment/inputs.mjs";

const contract = "tests/contracts/ssh-ready.test.mjs";
const [runnerImage] = integrationImages();
const ssh = ["ssh", "-F", "/home/node/.ssh/config", "-T", "test-prod"];

function gate() {
  let resolve;
  const promise = new Promise((open) => {
    resolve = open;
  });
  return { promise, resolve };
}

function start() {
  const ready = gate();
  const release = gate();
  const done = run(["ready-one"], {
    async onReady(context) {
      ready.resolve(context);
      const listener = addAbortListener(context.signal, release.resolve);
      try {
        await release.promise;
      } finally {
        listener[Symbol.dispose]();
      }
    },
  });
  return {
    ready: Promise.race([
      ready.promise,
      done.then(({ stage, error }) => {
        throw new Error(`ready-one exited before onReady [${stage}: ${error}]`);
      }),
    ]),
    release: release.resolve,
    done,
  };
}

async function observeParallel() {
  const deadline = gate();
  const expired = Symbol("expired");
  const timer = setTimeout(() => deadline.resolve(expired), 120_000);
  async function wait(operation) {
    const result = await Promise.race([deadline.promise, operation]);
    if (result === expired) throw new Error("SSH barrier timed out");
    return result;
  }
  const first = start();
  const second = start();

  try {
    const [left, right] = await wait(Promise.all([first.ready, second.ready]));
    const markers = [randomUUID(), randomUUID()];
    const paths = markers.map((marker) => `/home/tester/work/parallel-${marker}`);
    for (const [index, { exec }] of [left, right].entries()) {
      await exec("test-runner", [...ssh, `umask 077; set -C; cat > ${paths[index]}`], {
        input: `${markers[index]}\n`,
      });
    }

    async function read({ exec, observe }, own, other) {
      const ownBytes = await observe("server-1", "read", own);
      const otherBytes = await observe("server-1", "read", other);
      if (ownBytes === null || otherBytes !== null)
        throw new Error("SSH isolation evidence mismatch");
      return {
        own: await exec("test-runner", [...ssh, `cat ${own}`]),
        other: await exec("test-runner", [
          ...ssh,
          `if test -e ${other} || test -L ${other}; then echo present; else echo absent; fi`,
        ]),
      };
    }

    const before = [await read(left, paths[0], paths[1]), await read(right, paths[1], paths[0])];
    first.release();
    const firstReport = await wait(first.done);
    if (
      firstReport.exitCode !== 0 ||
      firstReport.cleanup.error ||
      firstReport.cleanup.remaining.length
    ) {
      throw new Error(
        `First ready-one did not complete cleanup [${firstReport.error ?? firstReport.cleanup.error}]`,
      );
    }
    const after = await read(right, paths[1], paths[0]);
    second.release();
    const secondReport = await wait(second.done);

    return {
      markers,
      before,
      after,
      readyIds: [left.runId, right.runId],
      reports: [firstReport, secondReport],
    };
  } finally {
    clearTimeout(timer);
    first.release();
    second.release();
    await Promise.allSettled([first.done, second.done]);
  }
}

function snapshot(root) {
  const digest = createHash("sha256");
  workspaceMounts(root, (path, bytes) =>
    digest.update(JSON.stringify([path, bytes.length])).update(bytes),
  );
  return digest.digest("hex");
}

async function main() {
  const uid = process.getuid();
  const gid = process.getgid();
  if (uid === 0 || gid === 0) throw new Error("PRIVILEGED");
  const root = process.cwd();
  localSettings(root).requireRunnerUser();
  const { endpoint, id } = readEngine(root);
  const timing = createTiming();
  const engine = createEngineController(root, timing.docker);
  const verifyEngine = () => checkEngine({ endpoint, id }, engine, [runnerImage]);

  await timing.measure("preflight", verifyEngine);
  const original = snapshot(root);
  const observations = await timing.measure("parallel", observeParallel);
  let failedRun;
  const failure = await timing.measure("failed-observer", () =>
    run(["environment"], {
      onReady({ runId }) {
        failedRun = runId;
        throw Object.assign(new Error("Synthetic observation failure"), { code: "ASSERT" });
      },
    }),
  );
  await timing.measure("postflight", verifyEngine);
  readWorkspaceInput(contract);
  const prepared = JSON.parse(readWorkspaceInput(".run/images.json")).images;
  const output = await engine.docker(
    [
      "run",
      "--rm",
      "--pull=never",
      "--network=none",
      "--read-only",
      "--user",
      `${uid}:${gid}`,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--env",
      "SD_SSH_PARALLEL_REPORTS=stdin",
      "-i",
      "--mount",
      `type=bind,source=${join(root, contract)},target=/workspace/ssh-ready.test.mjs,readonly`,
      prepared[runnerImage],
      "node",
      "--test",
      "--test-reporter=tap",
      "--test-isolation=none",
      "/workspace/ssh-ready.test.mjs",
    ],
    {
      input: JSON.stringify({
        ...observations,
        failedRun,
        failure,
        sourceUnchanged: original === snapshot(root),
      }),
    },
  );
  process.stdout.write(output);
  if (process.env.SD_TEST_CHECK) {
    console.log(
      JSON.stringify({
        timing: timing.report(),
        runs: [...observations.reports, failure].map(({ timing, cleanup }) => ({
          timing,
          cleanup,
        })),
      }),
    );
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(error.stdout ?? "");
  console.error(
    ["ENGINE", "IMAGE", "LOCK_MISMATCH"].includes(error.code)
      ? error.message
      : error.code
        ? `SSH parallel check failed [${error.code}].`
        : error.message,
  );
  process.exitCode = 1;
}
