import { setTimeout as delay } from "node:timers/promises";

export async function waitReady(probe, { timeout, signal, code, now = () => performance.now() }) {
  const end = now() + timeout;
  const deadline = AbortSignal.timeout(timeout);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const check = () => {
    signal?.throwIfAborted();
    if (deadline.aborted || now() >= end) throw Object.assign(new Error(code), { code });
  };
  try {
    for (;;) {
      check();
      const value = await probe(stop);
      check();
      if (value) return value;
      await delay(Math.min(50, Math.max(0, end - now())), undefined, { signal: stop });
    }
  } catch (error) {
    check();
    throw error;
  }
}
