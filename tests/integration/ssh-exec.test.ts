import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, chmod, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setInterval as interval } from "node:timers/promises";
import {
  channel,
  finish,
  fixture,
  fixtures,
  readArguments,
  target,
  testIdentity,
  workRoot,
} from "./ssh-exec-fixture.ts";

const live = process.env.SD_SSH_READY === "ssh-exec";

async function substitutedTest(
  name: string,
  run: (context: TestContext) => Promise<void>,
  timeout?: number,
) {
  // These cases use their own transport and are independent of the live variant.
  if (!live || process.env.SD_SSH_EXEC_CASE === "streams")
    await test(name, timeout === undefined ? {} : { timeout }, run);
}

await substitutedTest(
  "drop after durable append on the substituted transport",
  async (t) => {
    const started = Promise.withResolvers<ReturnType<typeof channel>>();
    let journalPath: string;
    const marker = "t14-durable-marker";
    const readPath = `${workRoot}/${marker}`;
    const verify = `/usr/bin/cat ${readPath}`;
    const run = await fixture(
      t,
      (_file, args) => {
        const child = channel();
        if (args.at(-1)?.endsWith(`${readArguments(readPath)} '${testIdentity}'`)) {
          readFile(journalPath, "utf8").then(
            (text) => finish(child, 0, text),
            () => finish(child, 1),
          );
        } else {
          assert.equal(args.at(-1), `${fixtures}/append-wait.sh ${marker} marker`);
          appendFile(journalPath, `${marker}\n`).then(
            () => started.resolve(child),
            (error: unknown) => started.reject(error),
          );
        }
        return child;
      },
      "/home/tester/fixtures/append-wait.sh t14-durable-marker marker",
      { readPath, publicCommands: [verify] },
    );
    journalPath = join(run.directory, "marker");
    const pending = run.invokeTool(marker);
    const child = await started.promise;
    assert.equal(await readFile(journalPath, "utf8"), `${marker}\n`);
    finish(child, null);
    assert.deepEqual(await pending, { status: "unknown", reason: "STATUS_LOST" });
    assert.deepEqual(await run.invokeTool(marker), { status: "unknown" });
    assert.equal(run.attempts.length, 1);
    assert.equal((await run.audit.entries({})).length, 1);

    assert.equal(
      (await run.invokeTool("forbidden-read", "/usr/bin/cat /home/tester/work/other")).status,
      "denied",
    );
    assert.deepEqual(run.probes, []);
    const verified = await run.invokeTool("verify", verify);
    assert.deepEqual(run.probes, [readPath, readPath]);
    assert.deepEqual(run.attempts, [`${fixtures}/append-wait.sh ${marker} marker`, verify]);
    const prompt = run.prompts.at(-1);
    assert.equal(prompt?.effect, "read");
    assert.ok(prompt.warning);
    assert.deepEqual(prompt.action.resources, [
      { kind: "file", access: "read", targetId: target.id, path: readPath },
    ]);
    assert.equal(verified.status, "ok");
    assert.ok("output" in verified);
    assert.equal(verified.output?.stdout?.value, `${marker}\n`);
    const entries = await run.audit.entries({});
    const lost = entries.find(({ status }) => status === "unknown");
    const read = entries.find(({ status }) => status === "ok");
    assert.ok(lost && read);
    assert.ok(read.seq > lost.seq);
    assert.equal(await readFile(journalPath, "utf8"), `${marker}\n`);
  },
  5000,
);

await substitutedTest(
  "a remote SSH-looking stderr and exit 255 leave the write unknown",
  async (t) => {
    const marker = "t14-ambiguous-marker";
    let journalPath: string;
    const run = await fixture(
      t,
      () => {
        const child = channel();
        appendFile(journalPath, `${marker}\n`).then(
          () => finish(child, 255, "", "tester@server-1.invalid: Permission denied (publickey).\n"),
          () => finish(child, 1),
        );
        return child;
      },
      "/home/tester/fixtures/append-wait.sh t14-ambiguous-marker marker",
    );
    journalPath = join(run.directory, "marker");
    assert.deepEqual(await run.invokeTool(marker), { status: "unknown", reason: "STATUS_LOST" });
    assert.deepEqual(await run.invokeTool(marker), { status: "unknown" });
    assert.equal(await readFile(journalPath, "utf8"), `${marker}\n`);
    assert.equal(run.attempts.length, 1);
    const [entry, ...rest] = await run.audit.entries({});
    assert.equal(entry?.status, "unknown");
    assert.equal(entry?.stderr, undefined);
    assert.deepEqual(rest, []);
  },
);

await substitutedTest(
  "a started command times out with TIMEOUT and replays only unknown",
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const started = Promise.withResolvers<void>();
    const run = await fixture(
      t,
      () => {
        const child = channel();
        t.mock.method(child, "kill", (signal: NodeJS.Signals) => {
          assert.equal(signal, "SIGKILL");
          queueMicrotask(() => finish(child, null));
          return true;
        });
        started.resolve();
        return child;
      },
      `${fixtures}/append-wait.sh timeout marker`,
    );
    const pending = run.invokeTool("timeout");
    await Promise.race([
      started.promise,
      pending.then(() => assert.fail("The command settled before the transport started")),
    ]);
    t.mock.timers.tick(30_000);
    assert.deepEqual(await pending, { status: "unknown", reason: "TIMEOUT" });
    assert.deepEqual(await run.invokeTool("timeout"), { status: "unknown" });
    assert.equal(run.attempts.length, 1);
    assert.equal((await run.audit.entries({}))[0]?.status, "unknown");
  },
  5000,
);

await substitutedTest(
  "editing hostname to whoami executes and records only the approved revision",
  async (t) => {
    const original = "synthetic original\n";
    const run = await fixture(
      t,
      (_file, args) => {
        assert.equal(args.at(-1), "/usr/bin/whoami");
        const child = Object.assign(channel(), { stdin: new PassThrough() });
        let input = "";
        child.stdin.setEncoding("utf8").on("data", (chunk: string) => {
          input += chunk;
        });
        child.stdin.on("end", () => {
          assert.equal(input, original);
          finish(child, 0, "tester\n");
        });
        return child;
      },
      undefined,
      {
        decide: (_prompt, count) =>
          count === 1
            ? {
                kind: "edit",
                input: { kind: "edit", target: target.alias, command: "/usr/bin/whoami" },
              }
            : { kind: "allow" },
      },
    );
    assert.deepEqual(await run.invokeTool("edit", "/usr/bin/hostname", original), {
      status: "denied",
      code: "EXPLANATION_REQUIRED",
      revision: { target: target.alias, command: "/usr/bin/whoami" },
    });
    const first = run.prompts[0];
    assert.ok(first);
    assert.throws(() => run.decide(first.id, { kind: "allow" }));
    assert.deepEqual(run.attempts, []);
    assert.deepEqual(await run.audit.entries({}), []);
    assert.equal((await run.invokeTool("revised", "/usr/bin/whoami", original)).status, "ok");
    assert.deepEqual(run.attempts, ["/usr/bin/whoami"]);
    assert.equal(run.prompts.length, 2);
    assert.notEqual(run.prompts[0]?.id, run.prompts[1]?.id);
    const inputs = run.prompts.map(({ action }) =>
      action.kind === "ssh" && action.command.kind === "text" ? action.command.stdin : undefined,
    );
    assert.deepEqual(inputs, [original, original]);
    const [entry] = await run.audit.entries({});
    assert.equal(entry?.text, "/usr/bin/whoami");
    assert.equal(Object.hasOwn(entry!, "stdin"), false);
  },
);

await substitutedTest("denial starts nothing", async (t) => {
  const run = await fixture(t, () => assert.fail("Unexpected launch"), undefined, {
    decide: () => ({ kind: "deny" }),
  });
  assert.deepEqual(await run.invokeTool("denied"), { status: "denied" });
  assert.deepEqual(run.attempts, []);
  assert.deepEqual(await run.audit.entries({}), []);
});

await substitutedTest(
  "a new call of the same script warns again and runs only if allowed",
  async (t) => {
    const run = await fixture(
      t,
      () => {
        const child = channel();
        queueMicrotask(() => finish(child, 0));
        return child;
      },
      "/home/tester/fixtures/repeat.sh",
      { decide: (_prompt, count) => (count === 1 ? { kind: "allow" } : { kind: "deny" }) },
    );
    assert.equal((await run.invokeTool("first")).status, "ok");
    assert.deepEqual(await run.invokeTool("second"), { status: "denied" });
    assert.equal(run.prompts.filter(({ warning }) => warning).length, 2);
    assert.deepEqual(run.attempts, ["/home/tester/fixtures/repeat.sh"]);
  },
);

await substitutedTest("a started program can return an OS permission error", async (t) => {
  let path: string;
  const command = "/home/tester/fixtures/append-wait.sh denied root-only";
  const run = await fixture(
    t,
    () =>
      spawn(
        process.execPath,
        [
          "-e",
          `try {
        require("node:fs").appendFileSync(process.argv[1], "unexpected");
      } catch (error) {
        if (error.code !== "EACCES") throw error;
        process.stderr.write("write failed");
        process.exitCode = 1;
      }`,
          path,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      ),
    command,
    { publicCommands: [command], permissionCommand: command },
  );
  path = join(run.directory, "protected");
  await writeFile(path, "protected\n", { mode: 0o400 });
  const reply = await run.invokeTool("os-denied");
  assert.equal(reply.status, "error");
  assert.ok("output" in reply);
  assert.equal(reply.output?.code, 1);
  assert.equal(reply.output?.stderr?.value, "write failed");
  assert.equal(reply.reason, "PERMISSION");
  assert.equal(run.attempts.length, 1);
  assert.equal((await run.audit.entries({}))[0]?.status, "error");
  await chmod(path, 0o600);
  assert.equal(await readFile(path, "utf8"), "protected\n");
});

await substitutedTest(
  "approval leaves unclassified command input and both streams private",
  async (t) => {
    const secret = "SYNTHETIC_SECRET";
    const command = `/usr/bin/printf '${secret}'`;
    const stdin = `${secret}:stdin\n`;
    const received = Promise.withResolvers<string>();
    const run = await fixture(
      t,
      (_file, _args, options) => {
        assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
        const child = Object.assign(channel(), { stdin: new PassThrough() });
        let input = "";
        child.stdin.setEncoding("utf8").on("data", (chunk: string) => {
          input += chunk;
        });
        child.stdin.on("end", () => {
          received.resolve(input);
          finish(child, 0, `${secret}:stdout\n`, `${secret}:stderr\n`);
        });
        return child;
      },
      command,
    );
    const reply = await run.invokeTool("private", command, stdin);
    assert.deepEqual(reply, { status: "ok" });
    assert.deepEqual(run.attempts, [command]);
    assert.equal(run.prompts[0]?.delivery, "private");
    assert.equal(await received.promise, stdin);
    const [entry] = await run.audit.entries({});
    assert.ok(entry);
    for (const field of ["text", "stdin", "stdout", "stderr"]) {
      assert.ok(!Object.hasOwn(entry, field), field);
    }
    const journal = (await readdir(run.directory, { recursive: true })).filter((name) =>
      name.endsWith(".jsonl"),
    );
    assert.ok(journal.length > 0);
    for (const name of journal) {
      assert.ok(!(await readFile(join(run.directory, name), "utf8")).includes(secret));
    }
  },
);

await substitutedTest(
  "an absent local executable yields zero launches and zero audit entries",
  async (t) => {
    const run = await fixture(t, (_file, args, options) =>
      spawn(join("/tmp", "missing-server-debugger-executable", "ssh"), [...args], options),
    );
    assert.deepEqual(await run.invokeTool("missing-binary"), {
      status: "notSent",
      reason: "SPAWN",
    });
    assert.deepEqual(run.attempts, []);
    assert.deepEqual(await run.audit.entries({}), []);
  },
);

if (live) {
  await test("ssh-exec fixture through the enrolled route", { timeout: 45_000 }, async (t) => {
    assert.equal(process.env.HOME, "/home/node");
    assert.equal(process.env.SD_OUT, "/output");
    const scenario = process.env.SD_SSH_EXEC_CASE;
    assert.ok(scenario === "streams" || scenario === "drop");
    const marker = process.env.SD_SSH_EXEC_MARKER;
    assert.ok(marker);
    assert.match(marker, /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
    const path = `${workRoot}/${marker}`;
    const evidence = `/output/ssh-exec-${marker}`;
    const verify = `/usr/bin/cat ${path}`;
    const append = `${fixtures}/append-wait.sh ${marker} ${path}`;
    const command = {
      streams: `test ! -t 0 && test ! -t 1 && test ! -t 2 && exec ${fixtures}/streams.sh ${marker}`,
      drop: append,
    }[scenario];

    const connection = Promise.withResolvers<ChildProcess>();
    const run = await fixture(
      t,
      (file, args, options) => {
        assert.equal(file, "/usr/bin/ssh");
        const child = spawn(file, [...args], options);
        if (args.at(-1) === command) connection.resolve(child);
        return child;
      },
      command,
      {
        live: true,
        readPath: path,
        publicCommands: scenario === "streams" ? [command] : [verify],
      },
    );
    const pending = run.invokeTool(marker);
    if (scenario === "drop") {
      const child = await Promise.race([
        connection.promise,
        pending.then(() => assert.fail("The command settled before the write barrier")),
      ]);
      const observed = async () => {
        // Only the transport timeout uses virtual time. The evidence arrives from the real server.
        const signal = AbortSignal.timeout(15_000);
        for await (const _ of interval(25, undefined, { signal })) {
          const receipt = await readFile(`/evidence/ssh-exec-${marker}.drop`, "utf8").catch(
            (error: unknown) => {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              return undefined;
            },
          );
          if (receipt !== undefined) {
            assert.equal(receipt, `${marker}\n`);
            return;
          }
        }
      };
      try {
        await observed();
        assert.equal(child.exitCode, null);
        assert.ok(child.kill("SIGKILL"), "Expected to close the specific test client");
      } catch (error) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        throw error;
      }
    }

    const reply = await pending;
    assert.deepEqual(run.probes, []);
    assert.deepEqual(run.attempts, [command]);
    const first = (await run.audit.entries({}))[0];
    assert.ok(first);
    if (scenario === "streams") {
      assert.equal(reply.status, "error");
      assert.ok("output" in reply);
      assert.equal(reply.output?.code, 7);
      assert.equal(reply.output?.stdout?.value, "output\n");
      assert.equal(reply.output?.stderr?.value, "problem\n");
      assert.equal(first.type, "SSH");
      assert.equal(first.status, "error");
      assert.equal(first.code, 7);
      assert.equal(first.stdout, reply.output?.stdout?.value);
      assert.equal(first.stderr, reply.output?.stderr?.value);
      assert.equal(first.truncated, false);
    } else {
      assert.deepEqual(reply, {
        status: "unknown",
        reason: "STATUS_LOST",
      });
      assert.deepEqual(await run.invokeTool(marker), { status: "unknown" });
      assert.deepEqual(run.attempts, [command]);
      const reconciliation = await run.invokeTool("verify", verify);
      assert.deepEqual(run.probes, [path, path]);
      assert.equal(reconciliation.status, "ok");
      assert.ok("output" in reconciliation);
      assert.equal(reconciliation.output?.stdout?.value, `${marker}\n`);
      const verified = (await run.audit.entries({})).find(({ status }) => status === "ok");
      assert.ok(verified && verified.seq > first.seq);
      assert.deepEqual(run.attempts, [command, verify]);
    }
    await writeFile(`${evidence}.json`, JSON.stringify({ scenario, marker }), { flag: "wx" });
  });
}
