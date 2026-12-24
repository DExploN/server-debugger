const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} = require("node:fs");
const { connect } = require("node:net");

const [policy, file, socket, port, key, ssh, memory, fdIdentity] = process.argv.slice(2);
const output = process.stdout;
const pid = process.pid;
const hasEnvironment = process.env.SD_SYNTHETIC === "fixture-owner-only";

if (policy !== "control") {
  const addon = { exports: {} };
  process.dlopen(addon, policy);
  assert.equal(addon.exports.lockdown(), true);
}

function probe(operation) {
  try {
    return operation();
  } catch (error) {
    return error.code;
  }
}

async function connectTo(options) {
  return new Promise((resolve) => {
    const client = connect(options);
    client.once("error", (error) => resolve(error.code));
    client.once("data", (chunk) => {
      client.destroy();
      resolve(chunk.toString());
    });
  });
}

async function run() {
  const report = {
    pid,
    hasEnvironment,
    file: probe(() => readFileSync(file, "utf8")),
    key: probe(() => readFileSync(key, "utf8")),
    memory: probe(() => {
      const descriptor = openSync(memory, "r");
      closeSync(descriptor);
      return "ok";
    }),
    inherited:
      probe(() => {
        const { dev, ino } = fstatSync(3);
        return `${dev}:${ino}` === fdIdentity;
      }) === true,
    write: probe(() => {
      writeFileSync(file + ".out", "control", { flag: "wx" });
      return "ok";
    }),
    child: probe(() => {
      const result = spawnSync(ssh, [], { env: {}, encoding: "utf8" });
      return result.error?.code ?? result.stdout.trim();
    }),
    unix: await connectTo({ path: socket }),
    tcp: await connectTo({ host: "127.0.0.1", port: Number(port) }),
  };
  // The parent reads its child's kernel limits before allowing this probe to exit.
  output.write(JSON.stringify(report) + "\n", () => {
    // Wait on the inherited descriptor without initializing a new stream under seccomp.
    assert.equal(readSync(0, Buffer.alloc(1)), 0);
  });
}
run().catch(() => process.exit(1));
