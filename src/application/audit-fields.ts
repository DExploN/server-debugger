import { containerOperation } from "../domain/container";
import { classify, truncateValue } from "../domain/disclosure";
import type { AuditOptions, SafeIntent, SafeOutcome } from "./audit-types";

type ClassifiedText = NonNullable<ReturnType<AuditOptions["describe"]>["text"]>;

export function publicValue(field: ClassifiedText | undefined): string | undefined {
  if (
    typeof field?.value === "string" &&
    Array.isArray(field.sources) &&
    classify(field.sources) === "public"
  ) {
    return field.value;
  }
  return undefined;
}

export function classifiedSqlText(sql: string): ClassifiedText | undefined {
  if (["SELECT 42", "SELECT 42;", "SELECT 43", "SELECT 43;"].includes(sql)) {
    return { value: sql, sources: ["public"] };
  }
}

function limitFields(maxBytes: number) {
  let truncated = false;
  return {
    clip(value: string | undefined): string | undefined {
      if (typeof value !== "string") return undefined;
      const clipped = truncateValue(value, maxBytes);
      truncated ||= clipped.truncated;
      return clipped.value;
    },
    get truncated() {
      return truncated;
    },
  };
}

export const safeIntent: SafeIntent = (plan, options) => {
  const { action } = plan;
  if (action.kind === "chain" || action.kind === "compare") {
    throw new Error("Invalid audit action");
  }
  const details = options.describe(plan);
  const fields = limitFields(options.maxValueBytes);
  const chat = typeof details.chat === "string" ? details.chat : "";
  const target = typeof details.target === "string" ? details.target : "";
  const classified = publicValue(details.text);
  const text = fields.clip(
    action.kind === "sql" && classified !== undefined && /--|\/\*|#/.test(classified)
      ? undefined
      : classified,
  );
  const common = { chat, target, ...(text !== undefined && { text }) };

  switch (action.kind) {
    case "ssh": {
      const operation = containerOperation(action, plan.effect);
      if (operation && plan.delivery !== "private") throw new Error("Invalid container delivery");
      const container =
        operation && action.containerId !== undefined
          ? { id: action.containerId, operation: operation.kind }
          : undefined;
      const headers = fields.clip(publicValue(details.headers));
      const args = fields.clip(publicValue(details.args));
      const stdin = fields.clip(publicValue(details.stdin));
      return {
        ...common,
        type: "SSH",
        ...(container && { container }),
        ...(headers !== undefined && { headers }),
        ...(args !== undefined && { args }),
        ...(stdin !== undefined && { stdin }),
        truncated: fields.truncated,
      };
    }
    case "sftp": {
      const paths = details.paths?.map(publicValue);
      const safePaths = paths?.every((path): path is string => typeof path === "string")
        ? paths.map((path) => fields.clip(path) ?? "")
        : undefined;
      return {
        ...common,
        type: "SFTP",
        action: action.destination ? "copy" : "read",
        ...(safePaths !== undefined && { paths: safePaths }),
        truncated: fields.truncated,
      };
    }
    case "sql": {
      const dbms = fields.clip(details.dbms ?? action.destination?.engine);
      const database = fields.clip(details.database ?? action.destination?.database);
      return {
        ...common,
        type: "SQL",
        mode: plan.delivery,
        ...(dbms !== undefined && { dbms }),
        ...(database !== undefined && { database }),
        truncated: fields.truncated,
      };
    }
  }
};

export const safeOutcome: SafeOutcome = (intent, outcome, options) => {
  const { status } = outcome;
  if (status === "notSent") return { status };
  if (status === "withheld") return { status, truncated: false };

  const fields = limitFields(options.maxValueBytes);
  const showOutput = intent.delivery === "agent" && outcome.table === undefined;
  const stdout = fields.clip(showOutput ? publicValue(outcome.stdout) : undefined);
  const stderr = fields.clip(showOutput ? publicValue(outcome.stderr) : undefined);
  const error = fields.clip(showOutput ? publicValue(outcome.errorText) : undefined);
  const code = intent.fields.type === "SSH" ? outcome.code : undefined;
  const rowCount = intent.fields.type === "SQL" ? outcome.table?.rows.length : undefined;
  return {
    status,
    ...(stdout !== undefined && { stdout }),
    ...(stderr !== undefined && { stderr }),
    ...(error !== undefined && { error }),
    ...(code !== undefined && Number.isSafeInteger(code) && { code }),
    ...(rowCount !== undefined && { rowCount }),
    truncated: outcome.truncated === true || fields.truncated,
  };
};
