// Intervals share an origin and can overlap. Only elapsedMs is wall time.
export function createTiming(now = () => performance.now(), profile = false) {
  const started = now();
  const elapsed = () => Math.round(now() - started);
  const intervals = [];
  const cases = [];
  const operations = new Map();
  let dockerCalls = 0;
  return {
    async measure(phase, work, scenario, caseId, variant) {
      const callsAtStart = dockerCalls;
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
        if (profile) interval.dockerCalls = dockerCalls - callsAtStart;
      }
    },
    cases,
    docker: (operation) => {
      dockerCalls++;
      operations.set(operation, (operations.get(operation) ?? 0) + 1);
    },
    report() {
      return {
        elapsedMs: elapsed(),
        intervals,
        ...(cases.length && { cases }),
        docker: Object.fromEntries(operations),
      };
    },
  };
}
