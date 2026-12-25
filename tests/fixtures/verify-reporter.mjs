export default async function* report(events) {
  const cases = [];
  for await (const { type, data } of events) {
    if ((type !== "test:pass" && type !== "test:fail") || data.details?.type === "suite") continue;
    cases.push({
      id: JSON.stringify([data.file?.replace(/^\/workspace\//, ""), data.name]),
      ...(process.env.SD_TEST_CHECK && { durationMs: data.details?.duration_ms }),
      status: data.skip ? "skip" : type === "test:pass" && !data.todo ? "pass" : "fail",
    });
  }
  yield JSON.stringify(cases);
}
