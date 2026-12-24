import type { FileHandle } from "node:fs/promises";

export function failJournalWrite(kind: "intent" | "final") {
  let failures = 0;
  return {
    get failures() {
      return failures;
    },
    async writeLine(file: FileHandle, line: string) {
      const record = JSON.parse(line) as { kind: string };
      if (record.kind === kind && failures === 0) {
        failures++;
        throw new Error("Synthetic journal write failure");
      }
      await file.writeFile(line);
    },
  };
}
