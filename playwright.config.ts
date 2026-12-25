import { resolve } from "node:path";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  workers: 2,
  projects: [
    { name: "desktop", testIgnore: ["**/artifact.spec.ts", "**/ssh-window.spec.ts"] },
    { name: "artifact", testMatch: "**/artifact.spec.ts" },
    { name: "ssh-window", testMatch: "**/ssh-window.spec.ts" },
  ],
  testDir: "tests/e2e",
  outputDir: resolve(process.env.SD_OUT ?? ".run", "playwright"),
});
