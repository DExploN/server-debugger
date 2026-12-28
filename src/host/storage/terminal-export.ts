import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { getuid } from "node:process";
import { stripVTControlCharacters } from "node:util";
import type { TerminalSnapshot } from "../../application/terminal";
import type { TerminalEntry } from "../../contracts/terminal";

export function terminalTimestamp(at: number) {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function plain(text: string) {
  const strings =
    // eslint-disable-next-line no-control-regex -- Match ANSI control strings, including OSC and DCS.
    /(?:\x1b[P\]X^_]|[\x90\x98\x9d-\x9f])(?:[^\x1b\x07\x9c]|\x1b(?!\\))*(?:\x1b\\|\x07|\x9c|$)/gu;
  // eslint-disable-next-line no-control-regex -- Remove residual ANSI escape and C1 controls.
  return stripVTControlCharacters(text.replace(strings, "")).replace(/[\x1b\x80-\x9f]/gu, "");
}

function commandText(command: string) {
  return JSON.stringify(command).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    character
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
}

function formatOperation(entries: TerminalEntry[], server: string, at: number) {
  const { operation } = entries[0]!;
  let dispatch;
  let outcome;
  let progress;
  const stdin: string[] = [];
  const output: { stream: string; parts: string[]; bytes?: number }[] = [];
  const binary = new Map<string, (typeof output)[number]>();
  for (const { event } of entries) {
    switch (event.kind) {
      case "sent":
        dispatch = event.dispatch;
        break;
      case "stdin":
        stdin.push(event.text);
        break;
      case "output": {
        if (event.text === null) break;
        const last = output.at(-1);
        if (last?.stream === event.stream && last.bytes === undefined) last.parts.push(event.text);
        else output.push({ stream: event.stream, parts: [event.text] });
        break;
      }
      case "binary": {
        let record = binary.get(event.stream);
        if (!record) {
          record = { stream: event.stream, parts: [] };
          binary.set(event.stream, record);
          output.push(record);
        }
        record.bytes = event.bytes;
        break;
      }
      case "progress":
        progress = event;
        break;
      case "finish":
        outcome = event.outcome;
        break;
    }
  }
  const time = terminalTimestamp(operation.sent?.at ?? operation.startedAt).slice(-8);
  const command = dispatch
    ? dispatch.kind === "ssh"
      ? `${server}:~$ ${commandText(dispatch.command)}`
      : `sftp> ${dispatch.direction === "read" ? "get" : "put"} ${plain(dispatch.path)}${dispatch.peerPath !== null ? ` · ${plain(dispatch.peerPath)}` : ""}`
    : operation.sent
      ? "[Начало операции вытеснено]"
      : outcome?.delivery === "not-sent"
        ? "[Команда не отправлена]"
        : "[Отправка не подтверждена]";
  const lines = [`[${time}] ${command}\n`];
  if (stdin.length) {
    const input = plain(stdin.join(""));
    lines.push(`[stdin]\n${input}${input && !input.endsWith("\n") ? "\n" : ""}[/stdin]\n`);
  }
  for (const { stream, bytes, parts } of output) {
    if (bytes !== undefined) {
      lines.push(`[${stream} · Бинарные данные · ${bytes} байт]\n`);
      continue;
    }
    const text = plain(parts.join(""));
    if (stream === "stderr") lines.push("[stderr]\n");
    lines.push(text, text.endsWith("\n") ? "" : "\n");
    if (stream === "stderr") lines.push("[/stderr]\n");
  }
  if (progress) {
    const { bytes, total } = progress;
    lines.push(`[SFTP · ${bytes}${total === null ? "" : ` / ${total}`} байт]\n`);
  }
  const status =
    outcome?.exitCode != null ? `exit ${outcome.exitCode}` : (outcome?.status ?? "running");
  const duration = outcome?.durationMs ?? Math.max(0, at - operation.startedAt);
  lines.push(`[${status} | ${duration} ms${outcome?.reason ? ` | ${outcome.reason}` : ""}]\n`);
  return lines.join("");
}

export function formatTerminalExport(snapshot: TerminalSnapshot, serverId: string, at: number) {
  const operations = new Map<number, TerminalEntry[]>();
  for (const entry of snapshot.entries) {
    let entries = operations.get(entry.operation.id);
    if (!entries) operations.set(entry.operation.id, (entries = []));
    entries.push(entry);
  }
  const ordered = [...operations.values()].sort(([left], [right]) => {
    const a = left!.operation;
    const b = right!.operation;
    return (a.sent?.order ?? Infinity) - (b.sent?.order ?? Infinity) || a.id - b.id;
  });
  const server = plain(serverId);
  const contents = [
    `Server: ${server}\nChat: ${plain(snapshot.title)}\nExported: ${terminalTimestamp(at)}\n`,
  ];
  if (snapshot.droppedThrough) contents.push("[Начало истории вытеснено]\n");
  for (const entries of ordered) contents.push("\n", formatOperation(entries, server, at));
  return contents.join("");
}

export async function writeTerminalExport(
  path: string,
  text: string,
  signal: AbortSignal,
  current: () => boolean,
) {
  if (!isAbsolute(path) || path !== join(dirname(path), basename(path)))
    throw new Error("Invalid export path");
  const parent = dirname(path);
  const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY;
  const directory = openSync(parent, directoryFlags);
  try {
    const pinned = `/proc/self/fd/${directory}`;
    const destination = join(pinned, basename(path));
    const original = lstatSync(destination, { throwIfNoEntry: false, bigint: true });
    if (original && !original.isFile()) throw new Error("Expected a regular export destination");
    const temporary = mkdtempSync(join(pinned, ".terminal-export-"));
    const staging = openSync(temporary, directoryFlags | constants.O_NOFOLLOW);
    try {
      const stage = fstatSync(staging, { bigint: true });
      if (stage.uid !== BigInt(getuid!()) || (stage.mode & 0o077n) !== 0n)
        throw new Error("Expected a private export directory");
      const file = `/proc/self/fd/${staging}/journal.txt`;
      let created = false;
      try {
        const handle = await open(file, "wx", 0o600);
        created = true;
        try {
          await writeFile(handle, text, { encoding: "utf8", signal });
          await handle.sync();
        } finally {
          await handle.close();
        }

        // Keep the last authorization check and the atomic publish in the same turn.
        if (signal.aborted || !current()) return;
        const opened = fstatSync(directory, { bigint: true });
        const selected = statSync(parent, { bigint: true });
        if (opened.dev !== selected.dev || opened.ino !== selected.ino)
          throw new Error("Export directory changed");
        if (!original) {
          linkSync(file, destination);
        } else {
          const latest = lstatSync(destination, { bigint: true });
          if (
            latest.dev !== original.dev ||
            latest.ino !== original.ino ||
            latest.ctimeNs !== original.ctimeNs ||
            latest.mtimeNs !== original.mtimeNs
          )
            throw new Error("Export destination changed");
          renameSync(file, destination);
        }
      } finally {
        if (created) rmSync(file, { force: true });
        const named = lstatSync(temporary, { throwIfNoEntry: false, bigint: true });
        if (named?.dev === stage.dev && named.ino === stage.ino) rmdirSync(temporary);
      }
    } finally {
      closeSync(staging);
    }
  } finally {
    closeSync(directory);
  }
}
