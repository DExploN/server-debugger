import { resolve } from "node:path";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  outputDir: resolve(process.env.SD_OUT ?? ".run", "playwright"),
});
