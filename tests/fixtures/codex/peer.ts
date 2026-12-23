import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { PassThrough, Writable } from "node:stream";

const lines = readFileSync(new URL("./frames.jsonl", import.meta.url), "utf8")
  .trimEnd()
  .split("\n");

function fixtureLine(index: number) {
  const line = lines[index];
  if (line === undefined) throw new Error(`Missing Codex fixture line ${index + 1}`);
  return `${line}\n`;
}

export const initializeReply = fixtureLine(0);
export const numericCall = fixtureLine(1);
export const stringCall = fixtureLine(2);
export const agentDelta = fixtureLine(3);

export const initialize = {
  id: 0,
  method: "initialize",
  params: {
    clientInfo: { name: "server_debugger", title: null, version: "test" },
    capabilities: { experimentalApi: true, requestAttestation: false },
  },
} as const;

export const accountRead = {
  id: 1,
  method: "account/read",
  params: { refreshToken: false },
} as const;
export const accountResult = {
  account: null,
  userId: null,
  requiresOpenaiAuth: true,
  workspaceRouting: null,
};

export function createPeer() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const output: Buffer[] = [];
  let blockedWrite: (() => void) | undefined;
  let holdWrites = false;
  let reply: string | undefined;

  const stdin = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, callback) {
      output.push(chunk);
      if (reply !== undefined) {
        const response = reply;
        reply = undefined;
        stdout.write(response);
      }
      if (holdWrites) blockedWrite = callback;
      else callback();
    },
  });

  return {
    io: { stdin, stdout, stderr },
    send(chunk: string | Buffer) {
      stdout.write(chunk);
    },
    sendFrame(frame: object) {
      stdout.write(`${JSON.stringify(frame)}\n`);
    },
    eof() {
      stdout.end();
    },
    replyOnWrite(line: string) {
      reply = line;
    },
    frames(): unknown[] {
      const text = Buffer.concat(output).toString("utf8");
      if (text.length === 0) return [];
      if (!text.endsWith("\n")) throw new Error("Client did not terminate its frame with LF");
      return text
        .slice(0, -1)
        .split("\n")
        .map((line): unknown => JSON.parse(line));
    },
    holdWrites() {
      holdWrites = true;
    },
    releaseWrites() {
      holdWrites = false;
      const callback = blockedWrite;
      blockedWrite = undefined;
      callback?.();
    },
    dispose() {
      stdin.destroy();
      stdout.destroy();
      stderr.destroy();
      const callback = blockedWrite;
      blockedWrite = undefined;
      callback?.();
    },
  };
}

// Cross the stream event boundary without sleeping or advancing request timers.
export function settleIO() {
  return setImmediate();
}
