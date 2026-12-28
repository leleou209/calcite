/**
 * Static architecture gate [AG-07]: zero stray `*.test.ts` files directly inside `tests/`.
 *
 * All unit and integration tests must live under nested unit directories
 * (e.g. `tests/unit/u01/`, `tests/unit/gates/`, `tests/integration/u05/`)
 * so test ownership and discovery stay explicit and deterministic.
 */
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const TESTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

test("[AG-07] tests/ root contains zero stray *.test.ts files", () => {
  const entries = readdirSync(TESTS_DIR, { withFileTypes: true });
  const stray = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => `tests/${entry.name}`)
    .sort((a, b) => a.localeCompare(b));

  assert.equal(
    stray.length,
    0,
    [
      `[AG-07] Found ${stray.length} stray test file(s) directly inside tests/:`,
      ...stray.map((f) => `  - ${f}`),
      "Fix: move each file into tests/unit/uXX/, tests/unit/gates/, or tests/integration/uXX/",
      "and update its relative imports (e.g. ../apps/... -> ../../../apps/...).",
    ].join("\n"),
  );
});
