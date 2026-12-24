// Intervals share an origin and can overlap. Only elapsedMs is wall time.
export function createTiming(now = () => performance.now()) {
  const started = now();
  const elapsed = () => Math.round(now() - started);
  const intervals = [];
  const operations = new Map();
  return {
    async measure(phase, work, scenario, caseId, variant) {
      const interval = {
        phase,
        ...(scenario && { scenario }),
        ...(caseId && { caseId }),
        ...(variant && { variant }),
        startMs: elapsed(),
        endMs: 0,
      };
      intervals.push(interval);
      try {
        return await work();
      } finally {
        interval.endMs = elapsed();
      }
    },
    docker: (operation) => {
      operations.set(operation, (operations.get(operation) ?? 0) + 1);
    },
    report() {
      return { elapsedMs: elapsed(), intervals, docker: Object.fromEntries(operations) };
    },
  };
}
