import type { QueueView } from "../../contracts/queue.js";

type Message = Readonly<{ id: string; position: number; text: string }>;
type Entry = Message & { readonly status: "waiting" | "sending" | "unknown" };
type Address = Readonly<{ connection: object; threadId: string }>;
type Turn = Address & { readonly turnId: string };
type Attempt = Address & {
  readonly attemptId: string;
  readonly turn: Turn | undefined;
  readonly messages: readonly Message[];
};
type Delivery =
  | { status: "accepted"; turnId: string }
  | { status: "unsent"; reason: "paused" | "ended" | "error" }
  | { status: "unknown" };

type Limits = {
  maxLength: number;
  maxMessages: number;
  fitsHistory(messages: readonly Message[]): boolean;
  fitsInput(texts: readonly string[]): boolean;
};

function sameAddress(a: Address, b: Address) {
  return a.connection === b.connection && a.threadId === b.threadId;
}

export function createMessageQueue(limits: Limits, nextId: () => string) {
  let entries: readonly Entry[] = [];
  let position = 0;
  let token = nextId();
  let attempt: Attempt | undefined;
  let turn: Turn | undefined;
  let awaitingEnd = false;
  let edit: Readonly<{ id: string; document: object }> | undefined;
  let stopping: object | undefined;
  let manual = false;
  let changedTargets = false;
  let failed = false;
  let closing = false;

  function validate(messages: readonly Message[]) {
    if (messages.some(({ text }) => !text.trim())) return "Введите непустое сообщение.";
    if (messages.some(({ text }) => text.length > limits.maxLength))
      return "Сообщение слишком длинное.";
    if (messages.length > limits.maxMessages) return "Слишком много сообщений в очереди.";
    if (!limits.fitsHistory(messages)) return "Сообщения не помещаются в историю.";
    if (!limits.fitsInput(messages.map(({ text }) => text)))
      return "Пакет превышает ограничение ввода агента.";
  }

  function replace(next: Entry[]) {
    token = nextId();
    entries = next;
    if (!entries.length) {
      manual = !!stopping;
      changedTargets = failed = false;
    }
  }

  function clearEdit() {
    token = nextId();
    edit = undefined;
  }

  function unresolved() {
    return entries.some(({ status }) => status === "unknown");
  }

  function blocked() {
    return (
      closing ||
      stopping ||
      manual ||
      changedTargets ||
      failed ||
      edit ||
      awaitingEnd ||
      unresolved()
    );
  }

  return {
    view(requestId: string, ready: boolean, error?: string): QueueView {
      return {
        entries,
        token,
        requestId,
        attempt: attempt ? { id: attempt.attemptId, kind: attempt.turn ? "steer" : "start" } : null,
        editing: edit?.id ?? null,
        error: error ?? null,
        ready,
        awaitingEnd,
        stopping: !!stopping,
        manual,
        changedTargets,
        failed,
        closing,
        canStop: !stopping && !!(turn || attempt),
        canResume:
          ready &&
          (manual || changedTargets || failed) &&
          !stopping &&
          !closing &&
          !edit &&
          entries.length > 0 &&
          !unresolved(),
      };
    },

    snapshot() {
      return {
        entries,
        token,
        edit,
        attempt,
        turn,
        awaitingEnd,
        editing: edit?.id,
        stopping: !!stopping,
        manual,
        changedTargets,
        failed,
        closing,
      };
    },

    enqueue(text: string) {
      const message = { id: nextId(), position: position + 1, text, status: "waiting" } as const;
      // Keep even the in-flight prefix in the budget until acceptance is certain.
      const next = [...entries, message];
      const error = validate(next);
      if (error) return { error };
      position++;
      replace(next);
      if (!stopping) manual = false;
      return { message };
    },

    beginEdit(id: string, document: object) {
      if (edit || !entries.some((m) => m.id === id && m.status === "waiting")) return;
      token = nextId();
      edit = { id, document };
      return edit;
    },

    save(token: NonNullable<typeof edit>, text: string) {
      if (token !== edit) return "Правка уже завершена.";
      const next = entries.map((m) => (m.id === token.id ? { ...m, text } : m));
      const error = validate(next);
      if (error) return error;
      replace(next);
      edit = undefined;
    },

    cancel(token: NonNullable<typeof edit>) {
      if (token === edit) clearEdit();
    },

    revoke(document: object) {
      if (edit?.document === document) clearEdit();
    },

    remove(id: string) {
      if (!entries.some((m) => m.id === id && m.status !== "sending")) return false;
      if (edit?.id === id) edit = undefined;
      replace(entries.filter((m) => m.id !== id));
      return true;
    },

    retry(id: string) {
      const message = entries.find((m) => m.id === id);
      if (message?.status !== "unknown") return false;
      replace(entries.map((m) => (m === message ? { ...m, status: "waiting" } : m)));
      return true;
    },

    begin(address: Address) {
      if (attempt || !entries.length || blocked() || (turn && !sameAddress(turn, address))) return;
      const error = validate(entries);
      if (error) return { error };
      const messages = entries.map(({ id, position, text }) => ({ id, position, text }));
      attempt = { ...address, attemptId: nextId(), turn, messages };
      replace(entries.map((m) => ({ ...m, status: "sending" })));
      return { attempt };
    },

    canWrite(current: Attempt, address: Address) {
      return (
        current === attempt && sameAddress(current, address) && current.turn === turn && !blocked()
      );
    },

    settle(current: Attempt, result: Delivery): readonly Message[] {
      if (current !== attempt) return [];
      attempt = undefined;
      if (
        result.status === "accepted" &&
        (!current.turn || current.turn.turnId === result.turnId)
      ) {
        if (!current.turn) {
          turn = {
            connection: current.connection,
            threadId: current.threadId,
            turnId: result.turnId,
          };
        }
        replace(entries.slice(current.messages.length));
        return current.messages;
      }

      const unknown = result.status !== "unsent";
      if (unknown || result.reason === "error" || (result.reason === "ended" && !current.turn))
        failed = true;
      if (!unknown && result.reason === "ended" && current.turn && current.turn === turn)
        awaitingEnd = true;
      replace(
        entries.map((m) =>
          m.status === "sending" ? { ...m, status: unknown ? "unknown" : "waiting" } : m,
        ),
      );
      return [];
    },

    attachTurn(address: Address, turnId: string) {
      if (!turn && !attempt) {
        token = nextId();
        turn = { ...address, turnId };
      }
    },

    finish(current: Turn, outcome: "completed" | "interrupted" | "failed") {
      if (current !== turn) return;
      token = nextId();
      turn = undefined;
      awaitingEnd = false;
      if (outcome === "failed" || (outcome === "interrupted" && !manual)) failed = !!entries.length;
    },

    fail() {
      token = nextId();
      failed = !!entries.length;
    },

    stop() {
      if (stopping || (!attempt && !turn)) return;
      manual = true;
      token = nextId();
      stopping = {};
      return stopping;
    },

    stopped(stopToken: object, unsentFor?: Turn) {
      if (stopToken !== stopping) return false;
      if (unsentFor ? unsentFor !== turn : attempt || turn) return false;
      token = nextId();
      stopping = undefined;
      if (!entries.length) manual = false;
      return true;
    },

    targetsChanged() {
      token = nextId();
      changedTargets = !!entries.length;
    },

    setClosing(value: boolean) {
      token = nextId();
      closing = value;
    },

    resume(ready: boolean) {
      if (!ready || stopping || closing || edit || unresolved() || !entries.length) return false;
      token = nextId();
      manual = changedTargets = failed = false;
      return true;
    },
  };
}
