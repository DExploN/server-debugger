import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkImports } from "../../scripts/check-imports.mjs";

const fixtureRoot = fileURLToPath(new URL("../fixtures/imports/", import.meta.url));

await test("a standalone file in an unknown layer cannot import main", () => {
  const main = join(fixtureRoot, "main/bootstrap.ts");
  const unreachable = join(fixtureRoot, "shared/unreachable.ts");

  assert.deepEqual(checkImports([main]), []);
  assert.match(
    checkImports([unreachable]).join("\n"),
    /^Unknown source layer: shared\/unreachable\.ts$/m,
  );
});
