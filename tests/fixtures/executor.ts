import type { Outcome } from "../../src/application/audit-types";
import type { Plan } from "../../src/domain/action";
import { gate } from "./gate";

export function controlledExecutor() {
  const completion = gate();
  const starts: Plan[] = [];
  let outcome: Outcome = { status: "ok" };
  return {
    starts,
    entered: completion.entered,
    start(plan: Plan): Promise<Outcome> {
      starts.push(plan);
      return completion.wait().then(() => outcome);
    },
    complete(value: Outcome = { status: "ok" }) {
      outcome = value;
      completion.release();
    },
  };
}
