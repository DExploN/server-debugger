import type { FormPrompt, FormSpec, FormValues, Scalar } from "../../contracts/sdk";
import { hasFields } from "../fields";
import type { ActionGuard } from "../ports";
import type { createResults } from "../results";
import type { Scope } from "../session";
import { sdkScalar } from "./sdk-input";

declare function setTimeout(callback: () => void, delay: number): unknown;
declare function clearTimeout(timer: unknown): void;

export interface FormPorts {
  onCancelApproval?(scope: Scope, cancel: () => void): () => void;
  binding(scope: Scope): object | undefined;
  publish(
    scope: Scope,
    prompt: FormPrompt,
    reply: (values: unknown) => boolean,
    cancel: () => void,
  ): void | Promise<void>;
  dismiss(scope: Scope, id: string): void;
  readonly timeoutMs: number;
  readonly maxPending: number;
  now(): number;
}

interface FormOwner {
  readonly scope: Scope;
  readonly callId: string;
  readonly toolId: string;
  readonly revision: string;
  readonly guard: ActionGuard;
}

function checkValues(schema: FormSpec, raw: unknown): Record<string, Scalar> | undefined {
  if (!raw || typeof raw !== "object") return;
  const keys = Reflect.ownKeys(raw);
  if (
    keys.length > schema.fields.length ||
    !keys.every((key) => typeof key === "string") ||
    !hasFields(raw, ...keys)
  )
    return;

  const values: Record<string, Scalar> = Object.create(null) as Record<string, Scalar>;
  for (const { id, type, required } of schema.fields) {
    if (!Object.hasOwn(raw, id)) {
      if (required) return;
      continue;
    }
    const value: unknown = raw[id];
    if (
      !sdkScalar(value) ||
      typeof value !== (type === "text" ? "string" : type) ||
      (typeof value === "string" && value.length > 4096)
    )
      return;
    values[id] = value;
  }
  if (Object.keys(values).length === keys.length) return values;
}

let nextPrompt = 0;

export function createForms(
  ports: FormPorts,
  results: Pick<ReturnType<typeof createResults>, "save">,
  onChange: (scope: Scope, notify: () => void) => () => void,
) {
  if (
    !Number.isSafeInteger(ports.maxPending) ||
    ports.maxPending < 1 ||
    !Number.isSafeInteger(ports.timeoutMs) ||
    ports.timeoutMs < 1 ||
    ports.timeoutMs > 2147483647
  )
    throw new RangeError("Invalid form limits");

  const pending = new Map<
    string,
    {
      binding: object;
      current(): boolean;
      finish(answer?: Record<string, Scalar>): void;
      schema: FormSpec;
    }
  >();

  async function requestForm(
    owner: FormOwner,
    schema: FormSpec,
    kind: FormPrompt["kind"],
  ): Promise<FormValues | undefined> {
    const { scope, guard, callId, toolId, revision } = owner;
    if (!guard.current() || pending.size >= ports.maxPending) return;
    const binding = ports.binding(scope);
    if (!binding) return;
    const id = `form-${++nextPrompt}`;
    const deadline = ports.now() + ports.timeoutMs;
    const current = () =>
      guard.current() && ports.now() < deadline && ports.binding(scope) === binding;
    const answer = Promise.withResolvers<Record<string, Scalar> | undefined>();
    let unsubscribe: (() => void) | undefined;
    let unsubscribeBinding: (() => void) | undefined;
    let unsubscribeApproval: (() => void) | undefined;
    let published = false;
    const timer = setTimeout(() => finish(), ports.timeoutMs);

    function finish(values?: Record<string, Scalar>) {
      if (!pending.delete(id)) return;
      clearTimeout(timer);
      unsubscribe?.();
      unsubscribeBinding?.();
      unsubscribeApproval?.();
      answer.resolve(values);
      if (published) {
        try {
          ports.dismiss(scope, id);
        } catch {
          // The owner is already settled even if the presentation disappeared.
        }
      }
    }

    pending.set(id, { binding, current, finish, schema });
    try {
      unsubscribeApproval = ports.onCancelApproval?.(scope, () => finish());
      unsubscribe = guard.subscribe(() => finish());
      if (pending.has(id)) {
        unsubscribeBinding = onChange(scope, () => {
          if (!current()) finish();
        });
        if (!pending.has(id)) unsubscribeBinding();
      }
      if (!pending.has(id)) unsubscribe();
      else if (current()) {
        published = true;
        Promise.resolve(
          ports.publish(
            scope,
            Object.freeze({ id, callId, toolId, revision, kind, schema }),
            (values) => answerForm(id, binding, values),
            () => finish(),
          ),
        ).catch(() => finish());
      } else finish();
    } catch {
      finish();
    }

    const submitted = await answer.promise;
    if (!submitted || !current()) return;
    const visible: Record<string, Scalar> = Object.create(null) as Record<string, Scalar>;
    const privateFields = schema.fields.filter(({ id, privacy }) => {
      const value = submitted[id];
      if (value === undefined) return false;
      if (privacy === "public") visible[id] = value;
      return privacy === "private";
    });
    const privateResultId = privateFields.length
      ? results.save(
          scope,
          {
            columns: privateFields.map(({ id }, index) => ({ id: index, heading: id })),
            rows: [
              {
                id: 0,
                cells: privateFields.map(({ id }) => ({
                  value: String(submitted[id]),
                  sources: ["private"],
                })),
              },
            ],
          },
          "private",
        )
      : undefined;
    return Object.freeze({
      values: Object.freeze(visible),
      ...(privateResultId && { privateResultId }),
    });
  }

  function answerForm(id: string, binding: object, values: unknown): boolean {
    const form = pending.get(id);
    if (!form || form.binding !== binding) return false;
    try {
      if (form.current()) {
        const checked = checkValues(form.schema, values);
        if (!checked || !form.current()) return false;
        form.finish(checked);
        return true;
      }
    } catch {
      // A malformed reply or lost operator binding must not escape to the caller.
    }
    form.finish();
    return false;
  }

  return {
    requestForm,
    answer: answerForm,
    cancel(this: void, id: string, binding: object): void {
      const form = pending.get(id);
      if (form?.binding === binding) form.finish();
    },
  };
}
