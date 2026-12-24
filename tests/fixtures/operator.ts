import { setTimeout as delay } from "node:timers/promises";
import type { ApprovalPrompt, Decision } from "../../src/contracts/approval";

export function createOperator() {
  let next = Promise.withResolvers<ApprovalPrompt>();
  const prompts: ApprovalPrompt[] = [];
  return {
    prompts,
    publish(prompt: ApprovalPrompt) {
      prompts.push(prompt);
      next.resolve(prompt);
    },
    async prompt() {
      const missing = new Error(`Missing approval after ${prompts.length} prompts`);
      const prompt = await Promise.race([
        next.promise,
        delay(5_000, undefined, { ref: false }).then(() => {
          throw missing;
        }),
      ]);
      next = Promise.withResolvers<ApprovalPrompt>();
      return prompt;
    },
    async answer(decide: (id: string, decision: Decision) => unknown, decision: Decision) {
      const prompt = await this.prompt();
      decide(prompt.id, decision);
      return prompt;
    },
  };
}
