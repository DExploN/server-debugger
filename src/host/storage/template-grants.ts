import { openPrivateSnapshot } from "./private-snapshot";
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

export async function openTemplateGrants(privateFile: string) {
  const { read, replace } = openPrivateSnapshot(privateFile);

  const saveTemplate = (shownKey: TemplateKey): void => {
    if (!isReadTemplateKey(shownKey)) {
      throw new Error("Expected the approved read template key");
    }
    const snapshot = read();
    const keys = parseGrants(snapshot);
    if (!keys) {
      throw new Error("Cannot update an unreadable template grants registry");
    }
    if (keys.includes(shownKey)) return;

    replace(snapshot, serializeGrants([...keys, shownKey]));
  };

  return {
    seed(template: Template) {
      try {
        const keys = parseGrants(read());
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
        return parseGrants(read())?.includes(key) ?? false;
      } catch {
        return false;
      }
    },
    review(template: Template) {
      return reviewTemplate(template, saveTemplate);
    },
  };
}
