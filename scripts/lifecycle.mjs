import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { integrationImages, localSettings } from "./local-settings.mjs";
import { createEngineController, readEngine } from "../tests/environment/control.mjs";
import { createTiming } from "../tests/environment/timing.mjs";
import { openReader } from "../tests/environment/reader.mjs";
import { readWorkspaceInput, workspaceMounts } from "../tests/environment/inputs.mjs";

const endpoint = "unix:///var/run/docker.sock";
const projectLabel = "com.docker.compose.project";
const serviceLabel = "com.docker.compose.service";
const projectPattern = /^sd-run-[a-z0-9-]+$/;
const [runnerImage] = integrationImages();
const probe = "src/environment-probe.ts";
const environmentTest = "tests/integration/environment.test.ts";
const contract = "tests/contracts/lifecycle.test.mjs";
const stateFiles = ["docker/images.json", ".run/images.json", ".run/engine.json"];
const root = process.cwd();
let phase;
const timing = createTiming();
const phases = {};
let phaseStarted = performance.now();
function mark(next) {
  const now = performance.now();
  if (phase) phases[phase] = now - phaseStarted;
  phase = next;
  phaseStarted = now;
}
mark("ENGINE");

function digest(content) {
  return createHash("sha256").update(content).digest("hex");
}

function snapshot(destination) {
  const files = [];
  function visit(path, content) {
    files.push([path, digest(content)]);
    if (destination) {
      const target = join(destination, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, { flag: "wx", mode: 0o600 });
    }
  }
  workspaceMounts(root, visit);
  for (const file of stateFiles) visit(file, readWorkspaceInput(file));
  return digest(JSON.stringify(files));
}

function installBarrier(cwd, value, fail = false) {
  writeFileSync(join(cwd, probe), `export const environmentProbe = "${value}";\n`);
  const testFile = join(cwd, environmentTest);
  const source = readWorkspaceInput(environmentTest).toString("utf8");
  const end = /\n\}\);\s*$/;
  if (!end.test(source)) throw new Error("ENVIRONMENT_TEST");
  writeFileSync(
    testFile,
    source.replace(
      end,
      `
  await writeFile("/output/lifecycle-marker", ${JSON.stringify(value)}, { flag: "wx" });
  const deadline = Date.now() + 50_000;
  for (;;) {
    if (Date.now() > deadline) throw new Error("Lifecycle barrier timed out");
    if (await lstat("/output/lifecycle-release").catch((error) => {
      if (error.code !== "ENOENT") throw error;
    })) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (${fail}) assert.fail("Synthetic lifecycle failure");
});
`,
    ),
  );
}

async function lifecycle() {
  localSettings(root).requireRunnerUser();
  const uid = process.getuid();
  const gid = process.getgid();
  if (uid === 0 || gid === 0) throw new Error("PRIVILEGED");
  const user = `${uid}:${gid}`;
  const { id } = readEngine(root);
  const engine = createEngineController(root, timing.docker);
  if (engine.endpoint !== endpoint || (await engine.connect(endpoint)) !== id) {
    throw new Error("ENGINE");
  }
  const docker = engine.docker.bind(engine);
  const imageTags = [runnerImage];
  const prepared = JSON.parse(readWorkspaceInput(".run/images.json")).images;
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "sd-lifecycle-"));
  const children = new Set();
  let interrupted = false;
  function stop() {
    interrupted = true;
    for (const child of children) child.kill("SIGTERM");
  }
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  function copy(name) {
    const cwd = join(directory, name);
    snapshot(cwd);
    return cwd;
  }

  function launch(cwd) {
    if (interrupted) throw new Error("INTERRUPTED");
    const lockSha256 = digest(readFileSync(join(cwd, "pnpm-lock.yaml")));
    const identity = `src/lifecycle-${randomUUID()}.txt`;
    writeFileSync(join(cwd, identity), "", { flag: "wx" });
    let settled = false;
    let child;
    const done = new Promise((resolve) => {
      child = execFile(
        process.execPath,
        ["scripts/integration.mjs", "environment"],
        {
          cwd,
          env: { PATH: "/usr/bin:/bin", HOME: join(directory, "home"), DOCKER_HOST: endpoint },
          timeout: 120_000,
        },
        (error, stdout) => {
          settled = true;
          children.delete(child);
          clearTimeout(killTimer);
          resolve({ exitCode: error ? error.code : 0, signal: error?.signal ?? null, stdout });
        },
      );
    });
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 135_000);
    children.add(child);
    return { child, done, identity, lockSha256, running: () => !settled };
  }

  function filter(project) {
    if (!projectPattern.test(project)) throw new Error("PROJECT");
    return ["--filter", `label=${projectLabel}=${project}`];
  }

  async function inspectRunner(container, identity) {
    if (!/^[a-f0-9]{64}$/.test(container)) throw new Error("CONTAINER");
    const format = [
      "{{.Id}}",
      `{{index .Config.Labels "${projectLabel}"}}`,
      `{{index .Config.Labels "${serviceLabel}"}}`,
      "{{.State.Running}}",
      '{{index .Config.Labels "com.docker.compose.project.working_dir"}}',
      `{{range .Mounts}}{{if and (eq .Type "bind") (eq .Destination "/workspace/${identity}") (not .RW)}}{{.Source}}{{end}}{{end}}`,
    ].join("\n");
    const [id, project, service, running, workdir, source] = (
      await docker(["inspect", "--type", "container", "--format", format, container])
    )
      .trimEnd()
      .split("\n");
    if (id !== container || !projectPattern.test(project) || service !== "test-runner") {
      throw new Error("RUNNER");
    }
    return {
      id,
      project,
      identity,
      source,
      running: running === "true",
      ownsMount: !!workdir && source === join(workdir, "workspace", identity),
    };
  }

  async function exec(runner, argv) {
    const current = await inspectRunner(runner.id, runner.identity);
    if (
      current.project !== runner.project ||
      current.source !== runner.source ||
      !current.ownsMount ||
      !current.running ||
      (await engine.connect(endpoint)) !== id
    ) {
      throw new Error("RUNNER_CHANGED");
    }
    return docker(["exec", "--user", user, runner.id, ...argv]);
  }

  const readers = new Map();

  async function barrier(run) {
    let runner;
    const deadline = Date.now() + 45_000;
    while (run.running() && !interrupted && Date.now() < deadline) {
      if (!runner) {
        const listing = await docker([
          "ps",
          "--no-trunc",
          "--filter",
          "name=sd-run-",
          "--filter",
          `label=${serviceLabel}=test-runner`,
          "--format",
          `{{.ID}} {{.Label "${projectLabel}"}}`,
        ]);
        for (const row of listing.trim().split("\n").filter(Boolean)) {
          const [id, project] = row.split(" ");
          if (!projectPattern.test(project)) continue;
          const candidate = await inspectRunner(id, run.identity).catch(() => null);
          if (candidate?.running && candidate.project === project && candidate.ownsMount) {
            runner = candidate;
            break;
          }
        }
      }
      if (runner) {
        const observed = await observe(runner);
        if (observed) return { runner, observed, images: await runningImages(runner) };
      }
      await delay(100);
    }
    throw new Error("LIFECYCLE_BARRIER");
  }

  async function observe(runner) {
    if (!readers.has(runner.id)) {
      if ((await engine.connect(endpoint)) !== id) throw new Error("ENGINE");
      readers.set(runner.id, openReader(engine.open, runner.id, "test-runner"));
    }
    const { read } = await readers.get(runner.id);
    const value = await read("read", "/output/lifecycle-marker");
    if (!value) return null;
    return {
      value,
      source: await read("read", `/workspace/${probe}`),
      marker: await read("read", "/output/environment.ok"),
      released: Boolean(await read("ready", "/output/lifecycle-release")),
    };
  }

  async function closeReader(id) {
    const reader = readers.get(id);
    readers.delete(id);
    if (reader) await (await reader).close();
  }

  async function resources(project) {
    const labels = filter(project);
    if ((await engine.connect(endpoint)) !== id) throw new Error("ENGINE");
    return Promise.all(
      [
        docker(["ps", "-aq", "--no-trunc", ...labels]),
        docker(["network", "ls", "-q", "--no-trunc", ...labels]),
        docker(["volume", "ls", "-q", ...labels]),
      ].map(async (result) => (await result).trim().split(/\s+/).filter(Boolean).sort()),
    );
  }

  async function inspectImages() {
    return Object.fromEntries(
      await Promise.all(
        imageTags.map(async (tag) => [
          tag,
          (await docker(["image", "inspect", "--format", "{{.Id}}", tag])).trim(),
        ]),
      ),
    );
  }

  async function runningImages(runner) {
    const [containers] = await resources(runner.project);
    const tags = { "test-runner": runnerImage };
    const format = `{{.Id}} {{index .Config.Labels "${projectLabel}"}} {{index .Config.Labels "${serviceLabel}"}} {{.Image}}`;
    return Object.fromEntries(
      await Promise.all(
        containers.map(async (container) => {
          if (!/^[a-f0-9]{64}$/.test(container)) throw new Error("CONTAINER");
          const row = await docker([
            "inspect",
            "--type",
            "container",
            "--format",
            format,
            container,
          ]);
          const [actualId, project, service, image] = row.trim().split(" ");
          if (
            actualId !== container ||
            project !== runner.project ||
            !Object.hasOwn(tags, service) ||
            (service === "test-runner" && actualId !== runner.id)
          ) {
            throw new Error("RUNNER_IMAGE");
          }
          return [tags[service], image];
        }),
      ),
    );
  }

  async function finish(run, observation) {
    if (observation) await closeReader(observation.runner.id);
    const { exitCode, signal, stdout } = await run.done;
    const report = JSON.parse(stdout);
    const remaining = (await resources(report.runId)).map((group) => group.length);
    return {
      ...observation?.observed,
      exitCode,
      signal,
      report,
      remaining,
      lockSha256: run.lockSha256,
      observedProject: observation?.runner.project,
      images: observation?.images ?? (await inspectImages()),
    };
  }

  async function release(observation) {
    await exec(observation.runner, ["touch", "/output/lifecycle-release"]);
  }

  const eventStream = new AbortController();

  function observeCreateEvents(since, until) {
    // Subscribe before starting Compose. The daemon's retrospective history can
    // lose the initial create events while unrelated exec events are arriving.
    return docker(
      [
        "events",
        "--since",
        new Date(since).toISOString(),
        "--until",
        new Date(until).toISOString(),
        "--filter",
        `label=${projectLabel}`,
        "--filter",
        "event=create",
        "--format",
        `{{index .Actor.Attributes "${projectLabel}"}}`,
      ],
      { timeout: 65_000, signal: eventStream.signal },
    ).then(
      (output) => ({ projects: output.trim().split("\n").filter(Boolean) }),
      (error) => ({ error }),
    );
  }

  async function sequential(cwd, value, action = "release") {
    installBarrier(cwd, value, action === "fail");
    const run = launch(cwd);
    const observation = await barrier(run);
    if (action === "interrupt") run.child.kill("SIGTERM");
    else await release(observation);
    return finish(run, observation);
  }

  try {
    mark("COPY");
    mkdirSync(join(directory, "home"), { mode: 0o700 });
    const original = snapshot();
    const cwd = copy("edits");
    mark("BEFORE");
    const before = await sequential(cwd, "before");
    mark("AFTER");
    const since = Date.now();
    const observationEnd = since + 60_000;
    const createEvents = observeCreateEvents(since, observationEnd);
    const after = await sequential(cwd, "after");
    mark("STALE_LOCK");
    const lockfile = join(cwd, "pnpm-lock.yaml");
    writeFileSync(lockfile, "\n# synthetic lifecycle lockfile change\n", { flag: "a" });
    const stale = await finish(launch(cwd));
    stale.reason = stale.report.error;
    if (Date.now() >= observationEnd) throw new Error("EVENT_WINDOW");
    if ((await engine.connect(endpoint)) !== id) throw new Error("ENGINE");

    mark("PARALLEL");
    const left = copy("left");
    const right = copy("right");
    installBarrier(left, "left");
    installBarrier(right, "right");
    const leftRun = launch(left);
    const rightRun = launch(right);
    const [leftBarrier, rightBarrier] = await Promise.all([barrier(leftRun), barrier(rightRun)]);
    const leftResources = await resources(leftBarrier.runner.project);
    const rightResources = await resources(rightBarrier.runner.project);
    await release(leftBarrier);
    const leftResult = await finish(leftRun, leftBarrier);
    const remainingRight = await resources(rightBarrier.runner.project);
    const rightWhileBlocked = {
      observed: await observe(rightBarrier.runner),
      running: rightRun.running(),
      counts: rightResources.map((group) => group.length),
      leftCounts: leftResources.map((group) => group.length),
      sameResources: isDeepStrictEqual(remainingRight, rightResources),
      disjoint: !leftResources.flat().some((resource) => rightResources.flat().includes(resource)),
    };
    await release(rightBarrier);
    const rightResult = await finish(rightRun, rightBarrier);
    mark("INTERRUPT");
    const interruptedRun = await sequential(copy("interrupted"), "interrupted", "interrupt");
    mark("FAILURE");
    const failed = await sequential(copy("failed"), "failed", "fail");

    mark("ASSERTIONS");
    const events = await createEvents;
    if ("error" in events) throw events.error;
    for (const run of [after, stale]) {
      run.createdResources = events.projects.filter(
        (project) => project === run.report.runId,
      ).length;
    }
    if (process.env.SD_TEST_CHECK) {
      for (const [name, entry] of Object.entries({
        before,
        after,
        stale,
        left: leftResult,
        right: rightResult,
        interrupted: interruptedRun,
        failed,
      })) {
        console.log(
          JSON.stringify({ name, timing: entry.report.timing, cleanup: entry.report.cleanup }),
        );
      }
    }
    if ((await engine.connect(endpoint)) !== id || !(await engine.hasImage(runnerImage))) {
      throw new Error("ENGINE_OR_IMAGE");
    }
    const output = await docker(
      [
        "run",
        "--rm",
        "--pull=never",
        "--network=none",
        "--read-only",
        "--user",
        user,
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--env",
        "SD_LIFECYCLE_REPORTS=stdin",
        "-i",
        "--mount",
        `type=bind,source=${join(cwd, contract)},target=/workspace/lifecycle.test.mjs,readonly`,
        prepared[runnerImage],
        "node",
        "--test",
        "--test-reporter=tap",
        "--test-isolation=none",
        "/workspace/lifecycle.test.mjs",
      ],
      {
        input: JSON.stringify({
          before,
          after,
          stale,
          left: leftResult,
          right: rightResult,
          rightWhileBlocked,
          interrupted: interruptedRun,
          failed,
          sourceUnchanged: snapshot() === original,
        }),
      },
    );
    process.stdout.write(output);
  } finally {
    mark("CLEANUP");
    eventStream.abort();
    await Promise.allSettled([...readers.keys()].map(closeReader));
    const active = [...children];
    stop();
    await Promise.all(
      active.map((child) => new Promise((resolve) => child.once("close", resolve))),
    );
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    rmSync(directory, { recursive: true, force: true });
  }
}

try {
  await lifecycle();
} catch (error) {
  console.error(`Lifecycle failed [${phase}]. ${error.message}`);
  process.exitCode = 1;
} finally {
  mark("END");
  if (process.env.SD_TEST_CHECK) console.log(JSON.stringify({ phases, timing: timing.report() }));
}
