import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { getuid } from "node:process";
import { reviewTemplate } from "../../application/templates";
import type { Template, TemplateKey } from "../../application/templates";

function isKeyArgument(value: unknown): boolean {
  if (typeof value === "string") return true;
  if (!Array.isArray(value)) return false;

  const [parameter, type, min, max] = value;
  if (typeof parameter !== "string" || !parameter) return false;
  if (type === "path") return value.length === 2;
  return (
    type === "integer" &&
    value.length === 4 &&
    typeof min === "number" &&
    typeof max === "number" &&
    Number.isSafeInteger(min) &&
    Number.isSafeInteger(max) &&
    min <= max
  );
}

function isInputKey(input: unknown): boolean {
  if (!Array.isArray(input) || input.length > 64) return false;
  let previous = "";
  for (const field of input as unknown[]) {
    if (!Array.isArray(field)) return false;
    const [name, type, required, min, max] = field as unknown[];
    if (typeof name !== "string" || name <= previous || typeof required !== "boolean") return false;
    previous = name;
    if (type === "boolean" && field.length === 3) continue;
    if (
      field.length !== 5 ||
      typeof min !== "number" ||
      typeof max !== "number" ||
      !Number.isFinite(min) ||
      !Number.isFinite(max) ||
      min > max ||
      (type !== "number" &&
        (type !== "string" ||
          min < 0 ||
          max > 65_536 ||
          !Number.isInteger(min) ||
          !Number.isInteger(max)))
    )
      return false;
  }
  return true;
}

function isReadTemplateKey(key: unknown): key is TemplateKey {
  if (typeof key !== "string") return false;
  let value: unknown;
  try {
    value = JSON.parse(key);
  } catch {
    return false;
  }
  if (!Array.isArray(value) || value.length < 4 || value.length > 6) return false;

  const [utilityId, executable, args, effect, input, edition] = value as unknown[];
  return (
    typeof utilityId === "string" &&
    typeof executable === "string" &&
    Array.isArray(args) &&
    args.every(isKeyArgument) &&
    effect === "read" &&
    (value.length === 4 || isInputKey(input)) &&
    (value.length < 6 ||
      (typeof edition === "string" && /^(stock|local)\/[0-9a-f]{64}$/.test(edition))) &&
    JSON.stringify(value) === key
  );
}

function checkDirectory(directory: string, uid: number, privateDirectory = true): void {
  const parent = dirname(directory);
  if (parent !== directory) checkDirectory(parent, uid, false);

  const info = lstatSync(directory);
  const restricted = privateDirectory
    ? info.uid === uid && (info.mode & 0o777) === 0o700
    : (info.uid === uid || info.uid === 0) &&
      ((info.mode & 0o022) === 0 || (info.mode & 0o1000) !== 0);
  if (!info.isDirectory() || !restricted) {
    throw new Error(`Unsafe template grants directory: ${directory}`);
  }
}

function readSnapshot(file: string, uid: number): string | undefined {
  checkDirectory(dirname(file), uid);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile() || entry.uid !== uid || entry.nlink !== 1 || (entry.mode & 0o777) !== 0o600) {
    throw new Error("Unsafe template grants file");
  }

  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino ||
      opened.uid !== entry.uid ||
      opened.mode !== entry.mode ||
      opened.nlink !== entry.nlink
    ) {
      throw new Error("Template grants file changed while opening");
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function serializeGrants(keys: readonly TemplateKey[]): string {
  return JSON.stringify({ version: 1, keys });
}

function parseGrants(snapshot: string | undefined): TemplateKey[] | null {
  if (snapshot === undefined) return [];
  let data: unknown;
  try {
    data = JSON.parse(snapshot);
  } catch {
    return null;
  }
  if (
    typeof data !== "object" ||
    data === null ||
    !("version" in data) ||
    data.version !== 1 ||
    !("keys" in data) ||
    !Array.isArray(data.keys) ||
    !data.keys.every(isReadTemplateKey) ||
    new Set(data.keys).size !== data.keys.length ||
    serializeGrants(data.keys) !== snapshot
  ) {
    return null;
  }
  return data.keys;
}

// shortcut: one trusted application process owns the profile, coordinate writes before sharing it.
export async function openTemplateGrants(privateFile: string) {
  const uid = getuid?.();
  if (
    uid === undefined ||
    !constants.O_NOFOLLOW ||
    !constants.O_NONBLOCK ||
    !isAbsolute(privateFile) ||
    privateFile !== resolve(privateFile) ||
    privateFile.split(sep).some((part) => part.toLowerCase() === "plugins")
  ) {
    throw new Error("Expected a template grants path in the private profile outside plugins");
  }
  const file = privateFile;
  const directory = dirname(file);
  checkDirectory(directory, uid);

  const saveTemplate = (shownKey: TemplateKey): void => {
    if (!isReadTemplateKey(shownKey)) {
      throw new Error("Expected the approved read template key");
    }
    const snapshot = readSnapshot(file, uid);
    const keys = parseGrants(snapshot);
    if (!keys) {
      throw new Error("Cannot update an unreadable template grants registry");
    }
    if (keys.includes(shownKey)) return;

    const temporaryDirectory = mkdtempSync(join(directory, ".template-grants-"));
    const temporaryFile = join(temporaryDirectory, "grants.json");
    try {
      writeFileSync(temporaryFile, serializeGrants([...keys, shownKey]), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      if (readSnapshot(file, uid) !== snapshot) {
        throw new Error("Template grants registry changed before replacement");
      }
      renameSync(temporaryFile, file);
    } finally {
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  };

  return {
    seed(template: Template) {
      try {
        const keys = parseGrants(readSnapshot(file, uid));
        if (
          !keys ||
          keys.some((key) => {
            const fields = JSON.parse(key) as unknown[];
            return (
              fields[0] === template.utilityId &&
              typeof fields[5] === "string" &&
              fields[5].startsWith("stock/")
            );
          })
        )
          return;
        saveTemplate(reviewTemplate(template, saveTemplate).key);
      } catch {
        // A damaged profile grants no automatic execution.
      }
    },
    has(this: void, key: TemplateKey): boolean {
      try {
        return parseGrants(readSnapshot(file, uid))?.includes(key) ?? false;
      } catch {
        return false;
      }
    },
    review(template: Template) {
      return reviewTemplate(template, saveTemplate);
    },
  };
}
