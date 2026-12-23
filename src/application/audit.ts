import { containerOperation } from "../domain/container";
import type { AuditEntry } from "../contracts/audit";
import type { Plan } from "../domain/action";
import { safeIntent, safeOutcome } from "./audit-fields";
import type {
  Audit,
  AuditOptions,
  AuditStore,
  FinalRecord,
  Intent,
  JournalRecord,
} from "./audit-types";

function auditIoError() {
  return Object.assign(new Error("Audit journal write failed"), { code: "AUDIT_IO" });
}

function orderedFields(_key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function orderedInput(this: Record<string, unknown>, key: string, value: unknown): unknown {
  const original = this[key];
  if (Array.isArray(original)) {
    if (Object.keys(original).length !== original.length)
      throw new TypeError("Invalid input array");
    return value;
  }
  if (
    original &&
    typeof original === "object" &&
    Object.getPrototypeOf(original) === Object.prototype
  ) {
    return orderedFields(key, value);
  }
  if (
    original === null ||
    typeof original === "string" ||
    typeof original === "boolean" ||
    (typeof original === "number" && Number.isFinite(original) && !Object.is(original, -0))
  ) {
    return value;
  }
  throw new TypeError("Expected JSON action input");
}

export function snapshotInput(input: unknown): unknown {
  return JSON.parse(JSON.stringify(input, orderedInput));
}

function conflictKeys({ action, effect }: Plan, store: AuditStore): Intent["resourceKeys"] {
  if (action.kind === "ssh" && containerOperation(action, effect)) {
    return [
      store.fingerprint(JSON.stringify(["container", action.targetIds[0], action.containerId])),
    ];
  }
  const resources = action.resources.filter(
    (item) =>
      effect === "read" ||
      action.kind === "sftp" ||
      item.kind === "database" ||
      item.access === "write",
  );
  if (effect === "unknown" || (effect === "write" && !resources.length)) return null;
  return [
    ...new Set(
      resources.map((item) =>
        store.fingerprint(
          JSON.stringify([
            "resource",
            item.kind,
            item.targetId,
            item.kind === "file"
              ? item.path
              : action.kind === "sql" && action.destination
                ? [
                    action.destination.engine,
                    action.destination.service,
                    action.destination.port,
                    action.destination.database,
                  ]
                : item.connectionId,
          ]),
        ),
      ),
    ),
  ].sort();
}

export function createAudit(options: AuditOptions, store: AuditStore): Audit {
  const records = new Map<string, JournalRecord>();
  const pending = new Map<string, Intent>();
  const ready = new Map<Intent, { seq: number; at: string } | null>();
  let seq = 0;
  let failed = false;
  let tail = Promise.resolve();

  for (const record of store.records) {
    records.set(record.key, record);
    if (record.kind === "intent") {
      pending.set(record.id, record);
    } else {
      if (record.status !== "unknown") pending.delete(record.id);
      if (record.session === options.sessionId) {
        seq = Math.max(seq, (record.status === "notSent" ? record.seq : record.entry.seq) ?? 0);
      }
    }
  }

  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = tail.then(work);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function append(record: JournalRecord): Promise<void> {
    try {
      await store.append(record);
    } catch {
      failed = true;
      throw auditIoError();
    }
  }

  function assertCanStart(intent: Intent): void {
    if (failed) throw auditIoError();
    if (ready.get(intent) !== null) throw new Error("Audit intent cannot be sent");
  }

  return {
    fingerprint(utilityVersion, input) {
      return store.fingerprint(JSON.stringify(["request", utilityVersion, input], orderedInput));
    },

    resourceKeys(plan) {
      return conflictKeys(plan, store);
    },

    async prepare(plan, identity) {
      if (failed) throw auditIoError();
      const { sessionId: session, chatId } = plan.scope;
      const { kind, targetIds } = plan.action;
      const serverId =
        plan.action.kind === "sftp"
          ? (plan.action.destination ?? plan.action.source).targetId
          : targetIds[0];
      if (session !== options.sessionId || !serverId || kind === "chain" || kind === "compare") {
        throw new Error("Invalid audit scope or action");
      }

      const key = identity?.key ?? JSON.stringify([session, chatId, plan.callId]);
      const fingerprint =
        identity?.fingerprint ??
        store.fingerprint(
          JSON.stringify(
            ["plan", plan.utilityVersion, plan.action, plan.effect, plan.delivery],
            orderedFields,
          ),
        );
      const intent: Intent = {
        kind: "intent",
        version: 1,
        id: key,
        key,
        session,
        chatId,
        serverId,
        fingerprint,
        effect: plan.effect,
        delivery: plan.delivery,
        resourceKeys: conflictKeys(plan, store),
        fields: safeIntent(plan, options),
      };
      return enqueue(async () => {
        if (failed) throw auditIoError();
        const previous = records.get(key);
        if (previous) {
          const code = previous.fingerprint === fingerprint ? "AUDIT_DUPLICATE" : "ID_REUSED";
          throw Object.assign(new Error("Audit key is already reserved"), { code });
        }
        await append(intent);
        records.set(key, intent);
        pending.set(intent.id, intent);
        ready.set(intent, null);
        return intent;
      });
    },

    assertCanStart,

    sent(intent) {
      assertCanStart(intent);
      const at = new Date(options.now()).toISOString();
      ready.set(intent, { seq: ++seq, at });
      return seq;
    },

    async finish(intent, outcome) {
      const dispatch = ready.get(intent);
      if (dispatch === undefined) throw new Error("Audit intent cannot be finished");
      const { id, key, session, chatId, serverId, fingerprint, effect, resourceKeys } = intent;
      const identity = {
        kind: "final",
        version: 1,
        id,
        key,
        session,
        chatId,
        serverId,
        fingerprint,
        effect,
        resourceKeys,
      } as const;
      let record: FinalRecord;
      if (outcome.status === "notSent") {
        record = { ...identity, status: "notSent", ...(dispatch && { seq: dispatch.seq }) };
      } else {
        if (!dispatch) throw new Error("Audit intent has no dispatch");
        const safe = safeOutcome(intent, outcome, options);
        if (safe.status === "notSent") throw new Error("Invalid audit outcome");
        const entry: AuditEntry = {
          ...intent.fields,
          ...safe,
          ...dispatch,
          version: 1,
          session,
          chatId,
          completedAt: new Date(options.now()).toISOString(),
          truncated: intent.fields.truncated || safe.truncated,
        };
        record = { ...identity, status: entry.status, entry };
      }
      ready.delete(intent);
      records.set(key, record);
      await enqueue(async () => {
        await append(record);
        if (record.status !== "unknown") pending.delete(id);
      });
    },

    async entries({ chatId, serverId }) {
      const entries: AuditEntry[] = [];
      for (const record of records.values()) {
        if (
          record.kind === "final" &&
          record.status !== "notSent" &&
          record.session === options.sessionId &&
          (chatId === undefined || record.chatId === chatId) &&
          (serverId === undefined || record.serverId === serverId)
        ) {
          entries.push(record.entry);
        }
      }
      return entries.sort((a, b) => a.seq - b.seq);
    },

    async unresolved() {
      return [...pending.values()];
    },

    async lookup(key) {
      return records.get(key) ?? null;
    },
  };
}
