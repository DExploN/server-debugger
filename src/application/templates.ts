import { templateKey } from "../domain/action";
import type { Template, TemplateKey } from "../domain/action";

export { templateKey };
export type { Template, TemplateKey };

export function reviewTemplate(template: Template, save: (key: TemplateKey) => void) {
  const key = templateKey(template);
  return {
    key,
    allowTemplate(approvedKey: TemplateKey): void {
      if (approvedKey !== key) {
        throw new Error("Approval does not match the shown template");
      }
      save(key);
    },
  };
}
