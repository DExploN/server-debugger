import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    passWithNoTests: false,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          exclude: [...configDefaults.exclude, "tests/contracts/codex-isolation.test.ts"],
          include: [
            "tests/unit/**/*.test.ts",
            "tests/contracts/**/*.test.ts",
            "plugins/hostname/tests/hostname.test.ts",
          ],
        },
      },
      {
        extends: true,
        test: {
          name: "codex-isolation",
          include: ["tests/contracts/codex-isolation.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "ui",
          include: ["tests/ui/**/*.test.tsx"],
          environment: "jsdom",
          setupFiles: ["tests/fixtures/ui-setup.ts"],
        },
      },
    ],
  },
});
