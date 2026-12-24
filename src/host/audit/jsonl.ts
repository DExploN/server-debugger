import { Buffer, constants as bufferConstants } from "node:buffer";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { mkdir, open, opendir, type FileHandle } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { getuid, platform } from "node:process";
import { TextDecoder } from "node:util";
import { createAudit } from "../../application/audit";
import type { AuditOptions, Intent, JournalRecord } from "../../application/audit-types";

import { isContainerId } from "../../domain/container";

const { O_APPEND, O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_RDWR } =
  constants;
const safeOpen = O_NOFOLLOW | O_NONBLOCK;
const defaultMaxJournalBytes = 16 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function auditError() {
  return Object.assign(new Error("Audit journal unavailable"), { code: "AUDIT_IO" });
}

function machineId(id: string, chat = false): string {
  const invalid = chat ? /[^a-zA-Z0-9_:-]/ : /[^a-zA-Z0-9_-]/;
  if (typeof id !== "string" || !id || id.length > 200 || invalid.test(id)) {
    throw auditError();
  }
  return id;
}

export function fdPath(directory: FileHandle, name = ""): string {
  // Linux resolves the next component from the already verified directory descriptor.
  return `/proc/self/fd/${directory.fd}${name ? "/" + name : ""}`;
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export async function directoryAt<T>(
  parent: FileHandle,
  name: string,
  kind: "ancestor" | "private" | "create",
  visit: (directory: FileHandle, info: Stats) => Promise<T>,
): Promise<T> {
  const path = fdPath(parent, name);
  if (kind === "create") {
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const directory = await open(path, O_RDONLY | O_DIRECTORY | safeOpen);
  try {
    const info = await directory.stat();
    const uid = getuid?.();
    if (
      kind === "ancestor"
        ? (info.uid !== uid && info.uid !== 0) ||
          ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)
        : info.uid !== uid || (info.mode & 0o022) !== 0
    ) {
      throw auditError();
    }
    if (kind === "create") await parent.sync();
    return await visit(directory, info);
  } finally {
    await directory.close();
  }
}

export async function inProfile<T>(
  profile: string,
  visit: (directory: FileHandle, info: Stats) => Promise<T>,
): Promise<T> {
  function descend(parent: FileHandle, [name, ...rest]: readonly string[]): Promise<T> {
    if (!name) throw auditError();
    return directoryAt(parent, name, rest.length ? "ancestor" : "private", (directory, info) =>
      rest.length ? descend(directory, rest) : visit(directory, info),
    );
  }
  const root = await open("/", O_RDONLY | O_DIRECTORY | safeOpen);
  try {
    return await descend(root, profile.slice(1).split("/"));
  } finally {
    await root.close();
  }
}

async function fileInfo(file: FileHandle): Promise<Stats> {
  const info = await file.stat();
  if (!info.isFile() || info.uid !== getuid?.() || info.nlink !== 1 || info.mode & 0o077) {
    throw auditError();
  }
  return info;
}

async function readBytes(file: FileHandle, size: number): Promise<Buffer> {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
    if (!bytesRead) throw auditError();
    offset += bytesRead;
  }
  if ((await fileInfo(file)).size !== size) throw auditError();
  return bytes;
}

async function profileKey(profile: FileHandle, create = false): Promise<Uint8Array | null> {
  const path = fdPath(profile, ".audit-key");
  let file: FileHandle;
  try {
    file = await open(path, O_RDONLY | safeOpen);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (!create) return null;
    file = await open(path, O_RDWR | O_CREAT | O_EXCL | safeOpen, 0o600);
    try {
      const key = randomBytes(32);
      await file.writeFile(key);
      await file.sync();
      await profile.sync();
      return key;
    } finally {
      await file.close();
    }
  }
  try {
    if ((await fileInfo(file)).size !== 32) throw auditError();
    return await readBytes(file, 32);
  } finally {
    await file.close();
  }
}

function recordMac(key: Uint8Array, record: object): Buffer {
  return createHmac("sha256", key)
    .update("audit-jsonl:v1\0")
    .update(JSON.stringify(record))
    .digest();
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Check = (value: unknown) => boolean;

function string(value: unknown): value is string {
  return typeof value === "string";
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function sequence(value: unknown): boolean {
  return integer(value) && value > 0;
}

function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every(string);
}

function isoTimestamp(value: unknown): boolean {
  if (!string(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function optional(check: Check): Check {
  return (value) => value === undefined || check(value);
}

function checkFields(value: Record<string, unknown>, shape: Record<string, Check>): void {
  if (Object.keys(value).some((key) => !Object.hasOwn(shape, key))) throw auditError();
  for (const [key, check] of Object.entries(shape)) {
    if (!check(value[key])) throw auditError();
  }
}

function checkUniqueKeys(json: string): void {
  // JSON.parse verifies the grammar, where a string followed by a colon is an object key.
  const objects: Set<string>[] = [];
  let stringStart: number | undefined;
  for (const match of json.matchAll(/\\.|"(\s*:)?|[{}]/g)) {
    const [token, colon] = match;
    if (token.startsWith('"')) {
      if (stringStart === undefined) {
        stringStart = match.index;
        continue;
      }
      if (colon) {
        const key = JSON.parse(json.slice(stringStart, match.index + 1)) as string;
        const keys = objects.at(-1);
        if (!keys || keys.has(key)) throw auditError();
        keys.add(key);
      }
      stringStart = undefined;
    } else if (stringStart === undefined) {
      if (token === "{") objects.push(new Set());
      if (token === "}") objects.pop();
    }
  }
}

const mode: Check = (value) => value === "agent" || value === "private" || value === "save";
const status: Check = (value) =>
  value === "ok" ||
  value === "error" ||
  value === "partial" ||
  value === "unknown" ||
  value === "withheld";
const optionalText = optional(string);
const identity = {
  version: (value) => value === 1,
  session: string,
  chatId: string,
  serverId: string,
  id: string,
  key: string,
  fingerprint: string,
  effect: (value) => value === "read" || value === "write" || value === "unknown",
  resourceKeys: (value) => value === null || strings(value),
} satisfies { [Key in keyof Omit<Intent, "kind" | "delivery" | "fields">]: Check };

const display = {
  chat: string,
  target: string,
  text: optionalText,
  truncated: (value: unknown) => typeof value === "boolean",
};

type Transport = Intent["fields"]["type"];
type TransportFields<Type extends Transport> = Omit<
  Extract<Intent["fields"], { type: Type }>,
  keyof typeof display
>;
const transport = {
  SSH: {
    type: (value) => value === "SSH",
    headers: optionalText,
    args: optionalText,
    stdin: optionalText,
    container: optional((value) => {
      if (!object(value)) return false;
      checkFields(value, {
        id: isContainerId,
        operation: (operation) => operation === "logs" || operation === "restart",
      });
      return true;
    }),
  },
  SFTP: {
    type: (value) => value === "SFTP",
    action: (value) => value === "read" || value === "copy",
    paths: optional(strings),
  },
  SQL: {
    type: (value) => value === "SQL",
    dbms: optionalText,
    database: optionalText,
    mode,
  },
} satisfies { [Type in Transport]: { [Key in keyof TransportFields<Type>]-?: Check } };

const outcome = {
  SSH: { code: optional(integer) },
  SFTP: {},
  SQL: { rowCount: optional((value) => integer(value) && value >= 0) },
};

function parseRecord(
  bytes: Buffer,
  key: Uint8Array,
  [session, chatId, serverId]: readonly string[],
  intents: Map<string, Intent>,
): JournalRecord {
  const json = utf8.decode(bytes);
  const parsed: unknown = JSON.parse(json);
  checkUniqueKeys(json);
  if (!object(parsed)) throw auditError();
  const { mac, ...value } = parsed;
  if (
    !string(mac) ||
    mac.length !== 64 ||
    /[^0-9a-f]/.test(mac) ||
    !timingSafeEqual(Buffer.from(mac, "hex"), recordMac(key, value))
  ) {
    throw auditError();
  }
  if (
    value.session !== session ||
    value.chatId !== chatId ||
    value.serverId !== serverId ||
    !string(value.id)
  ) {
    throw auditError();
  }

  if (value.kind === "intent") {
    checkFields(value, {
      ...identity,
      kind: (kind) => kind === "intent",
      delivery: mode,
      fields: object,
    });
    const fields = value.fields;
    if (!object(fields) || intents.has(value.id)) throw auditError();
    const { type } = fields;
    if (type !== "SSH" && type !== "SFTP" && type !== "SQL") throw auditError();
    checkFields(fields, { ...display, ...transport[type] });
    if (type === "SQL" && fields.mode !== value.delivery) throw auditError();
    if (
      type === "SSH" &&
      object(fields.container) &&
      (value.delivery !== "private" ||
        value.effect !== (fields.container.operation === "logs" ? "read" : "write"))
    ) {
      throw auditError();
    }
    const intent = value as unknown as Intent;
    intents.set(intent.id, intent);
    return intent;
  }

  const intent = intents.get(value.id);
  if (
    value.kind !== "final" ||
    !intent ||
    value.key !== intent.key ||
    value.fingerprint !== intent.fingerprint ||
    value.effect !== intent.effect ||
    JSON.stringify(value.resourceKeys) !== JSON.stringify(intent.resourceKeys)
  ) {
    throw auditError();
  }
  const final = { ...identity, kind: (kind: unknown) => kind === "final" };
  if (value.status === "notSent") {
    checkFields(value, {
      ...final,
      status: (state) => state === "notSent",
      seq: optional(sequence),
    });
  } else {
    checkFields(value, { ...final, status, entry: object });
    const entry = value.entry;
    if (
      !object(entry) ||
      entry.session !== session ||
      entry.chatId !== chatId ||
      entry.status !== value.status
    ) {
      throw auditError();
    }
    const type = intent.fields.type;
    const input = { ...display, ...transport[type] };
    checkFields(entry, {
      ...input,
      ...outcome[type],
      version: identity.version,
      session: string,
      chatId: string,
      status,
      seq: sequence,
      at: isoTimestamp,
      completedAt: isoTimestamp,
      stdout: optionalText,
      stderr: optionalText,
      error: optionalText,
    });
    const { truncated, ...intentFields } = intent.fields;
    if (
      (truncated && !entry.truncated) ||
      (intent.delivery !== "agent" &&
        (entry.stdout !== undefined || entry.stderr !== undefined || entry.error !== undefined))
    ) {
      throw auditError();
    }
    const original: Record<string, unknown> = intentFields;
    for (const key of Object.keys(input)) {
      if (key !== "truncated" && JSON.stringify(entry[key]) !== JSON.stringify(original[key])) {
        throw auditError();
      }
    }
  }
  intents.delete(value.id);
  return value as unknown as JournalRecord;
}

interface Partition {
  readonly info: Stats;
  readonly complete: number;
}

type JsonlOptions = AuditOptions & {
  readonly maxJournalBytes?: number;
  readonly writeLine?: (this: void, file: FileHandle, line: string) => Promise<void>;
};

// shortcut: one trusted writer owns the profile, coordinate across processes before sharing it.
export async function openAudit(profile: string, options: JsonlOptions) {
  try {
    const maxBytes = options.maxJournalBytes ?? defaultMaxJournalBytes;
    if (
      platform !== "linux" ||
      !O_NOFOLLOW ||
      !O_NONBLOCK ||
      !O_DIRECTORY ||
      !isAbsolute(profile) ||
      profile === "/" ||
      resolve(profile) !== profile ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 0 ||
      maxBytes > bufferConstants.MAX_LENGTH
    ) {
      throw auditError();
    }
    const sessionId = machineId(options.sessionId);
    const records: JournalRecord[] = [];
    const intentIds = new Set<string>();
    const intentKeys = new Set<string>();
    const sequences = new Map<string, Set<number>>();
    const partitions = new Map<string, Partition>();
    let usedBytes = 0;

    async function scan(parent: FileHandle, ids: string[], key: Uint8Array | null): Promise<void> {
      const entries = await opendir(fdPath(parent));
      for await (const { name } of entries) {
        if (ids.length < 2) {
          await directoryAt(parent, machineId(name, ids.length === 1), "private", (directory) =>
            scan(directory, [...ids, name], key),
          );
          continue;
        }
        if (!name.endsWith(".jsonl")) throw auditError();
        const serverId = machineId(name.slice(0, -".jsonl".length));
        const partition = [...ids, serverId];
        const file = await open(fdPath(parent, name), O_RDONLY | safeOpen);
        try {
          const info = await fileInfo(file);
          usedBytes += info.size;
          if (usedBytes > maxBytes || (info.size && !key)) throw auditError();
          const bytes = await readBytes(file, info.size);
          const intents = new Map<string, Intent>();
          let complete = 0;
          for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, complete)) {
            if (!key) throw auditError();
            const record = parseRecord(bytes.subarray(complete, end), key, partition, intents);
            if (record.kind === "intent") {
              if (intentIds.has(record.id) || intentKeys.has(record.key)) throw auditError();
              intentIds.add(record.id);
              intentKeys.add(record.key);
            } else {
              const seq = record.status === "notSent" ? record.seq : record.entry.seq;
              if (seq !== undefined) {
                let seen = sequences.get(record.session);
                if (!seen) {
                  seen = new Set();
                  sequences.set(record.session, seen);
                }
                if (seen.has(seq)) throw auditError();
                seen.add(seq);
              }
            }
            records.push(record);
            complete = end + 1;
          }
          if (info.size) partitions.set(partition.join("/"), { info, complete });
        } finally {
          await file.close();
        }
      }
    }

    const { key, profileInfo, logsInfo } = await inProfile(
      profile,
      async (directory, profileInfo) => {
        const existingKey = await profileKey(directory);
        const logsInfo = await directoryAt(directory, "logs", "create", async (logs, info) => {
          await scan(logs, [], existingKey);
          return info;
        });
        const key = await profileKey(directory, !existingKey);
        if (!key || (existingKey && !timingSafeEqual(key, existingKey))) throw auditError();
        return { key, profileInfo, logsInfo };
      },
    );

    return createAudit(options, {
      records,
      fingerprint: (value) => createHmac("sha256", key).update(value).digest("hex"),
      async append(record) {
        try {
          const session = machineId(record.session);
          const chatId = machineId(record.chatId, true);
          const serverId = machineId(record.serverId);
          if (session !== sessionId) throw auditError();
          const id = [session, chatId, serverId].join("/");
          const known = partitions.get(id);
          const mac = recordMac(key, record).toString("hex");
          const line = JSON.stringify({ ...record, mac }) + "\n";
          const size = Buffer.byteLength(line);
          const total = usedBytes - (known ? known.info.size - known.complete : 0) + size;
          if (total > maxBytes) throw auditError();

          async function appendAt(
            profileDirectory: FileHandle,
            parent: FileHandle,
            [name, ...rest]: readonly string[],
          ): Promise<void> {
            if (name) {
              await directoryAt(parent, name, "create", (directory) =>
                appendAt(profileDirectory, directory, rest),
              );
              return;
            }
            const currentKey = await profileKey(profileDirectory);
            if (!currentKey || !timingSafeEqual(currentKey, key)) throw auditError();
            const file = await open(
              fdPath(parent, serverId + ".jsonl"),
              O_RDWR | O_APPEND | (known ? 0 : O_CREAT) | safeOpen,
              0o600,
            );
            try {
              const info = await fileInfo(file);
              if (
                known
                  ? !sameFile(info, known.info) || info.size !== known.info.size
                  : info.size !== 0
              ) {
                throw auditError();
              }
              if (!known) await parent.sync();
              const complete = known?.complete ?? 0;
              if (complete < info.size) await file.truncate(complete);
              try {
                if (options.writeLine) await options.writeLine(file, line);
                else await file.writeFile(line);
                await file.sync();
              } catch (error) {
                await file.truncate(complete);
                await file.sync();
                throw error;
              }
              partitions.set(id, { info: await fileInfo(file), complete: complete + size });
            } finally {
              await file.close();
            }
          }

          await inProfile(profile, (directory, info) => {
            if (!sameFile(info, profileInfo)) throw auditError();
            return directoryAt(directory, "logs", "private", (logs, current) => {
              if (!sameFile(current, logsInfo)) throw auditError();
              return appendAt(directory, logs, [session, chatId]);
            });
          });
          usedBytes = total;
        } catch {
          throw auditError();
        }
      },
    });
  } catch {
    throw auditError();
  }
}
