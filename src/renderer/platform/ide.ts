import { isSessionView } from "../../contracts/session";
import type { Ide } from "../../contracts/session";

declare global {
  interface Window {
    ide: Ide;
  }
}

export const ide: Ide = {
  async snapshot() {
    const value: unknown = await window.ide.snapshot();
    if (!isSessionView(value)) throw new Error("Invalid session snapshot");
    return value;
  },
  onChange(callback) {
    return window.ide.onChange(callback);
  },
};
