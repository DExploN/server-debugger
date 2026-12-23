// Trusted protocol fixture. It never evaluates the payload.
const policy = { exports: {} };
const input = process.stdin;
const output = process.stdout;
process.dlopen(policy, process.argv[2]);
let buffer = "";
let fragmented = false;
let started = false;
const send = (value) => JSON.stringify(value) + "\n";
const request = (id) => send({ kind: "request", id, json: '{"op":"read"}' });
const done = send({ kind: "done", reply: { ok: false, code: "BUDGET" } });
input.setEncoding("utf8").on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop();
  for (const line of lines) {
    const message = JSON.parse(line);
    if (!started) {
      started = true;
      fragmented = message.args.fragmented;
      if (!fragmented) {
        output.write(request(1) + request(2) + done);
      } else {
        const first = request(1);
        output.write(first.slice(0, 4));
        setImmediate(() => output.write(first.slice(4)));
      }
    } else if (fragmented && message.id === 1) {
      output.write(request(2) + done);
    }
  }
});
if (policy.exports.lockdown() !== true) process.exit(1);
output.write(send({ kind: "ready", policy: "linux-x64-v1" }));
