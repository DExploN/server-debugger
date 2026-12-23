interface Revision {
  readonly revision: string;
}

export interface Lease<T> {
  readonly value: T;
  release(this: void): void;
}

export type RefreshResult = "published" | "unchanged" | "superseded";

export function createRefresh<T extends Revision>(
  dispose: (value: T) => void = () => {},
  equivalent: (left: T, right: T) => boolean = (left, right) => left.revision === right.revision,
) {
  interface Entry {
    readonly value: T;
    users: number;
    retired: boolean;
  }

  const active = new Map<string, Entry>();
  const generations = new Map<string, object>();
  const listeners = new Set<() => void>();

  function retire(entry: Entry | undefined) {
    if (!entry) return;
    entry.retired = true;
    if (entry.users === 0) dispose(entry.value);
  }

  function publish(id: string, value: T): RefreshResult {
    const previous = active.get(id);
    if (previous && equivalent(previous.value, value)) {
      if (previous.value !== value) dispose(value);
      return "unchanged";
    }
    active.set(id, { value, users: 0, retired: false });
    retire(previous);
    for (const notify of listeners) notify();
    return "published";
  }

  return {
    get: (id: string) => active.get(id)?.value,
    values: () => [...active.values()].map(({ value }) => value),
    publish,
    subscribe(this: void, notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    invalidate(this: void, id: string) {
      generations.delete(id);
    },
    remove(this: void, id: string) {
      generations.delete(id);
      const entry = active.get(id);
      if (!active.delete(id)) return;
      retire(entry);
      for (const notify of listeners) notify();
    },
    async refresh(
      id: string,
      prepare: () => Promise<T>,
      stillPresent: () => Promise<boolean>,
    ): Promise<RefreshResult> {
      const generation = {};
      generations.set(id, generation);
      let candidate: T | undefined;
      try {
        candidate = await prepare();
        if (generations.get(id) !== generation || !(await stillPresent())) return "superseded";
        if (generations.get(id) !== generation) return "superseded";
        const value = candidate;
        candidate = undefined;
        return publish(id, value);
      } catch (error) {
        if (generations.get(id) !== generation) return "superseded";
        throw error;
      } finally {
        if (generations.get(id) === generation) generations.delete(id);
        if (candidate) dispose(candidate);
      }
    },
    acquire(id: string, revision: string): Lease<T> | undefined {
      const entry = active.get(id);
      if (!entry || entry.value.revision !== revision) return;
      entry.users++;
      let released = false;
      return {
        value: entry.value,
        release(this: void) {
          if (released) return;
          released = true;
          if (--entry.users === 0 && entry.retired) dispose(entry.value);
        },
      };
    },
  };
}
