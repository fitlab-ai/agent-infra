import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { read } from "../../helpers.ts";

const TIERS = ["unit", "integration", "e2e"] as const;

function listTestFiles(): string[] {
  const result: string[] = [];
  function walk(dir: string) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (full.endsWith(".test.ts")) {
        result.push(full);
      }
    }
  }
  walk("tests");
  return result;
}

void test("every test file lives under a tier directory", () => {
  for (const f of listTestFiles()) {
    const ok = TIERS.some((tier) => f.startsWith(path.join("tests", tier) + path.sep));
    assert.ok(ok, `test file ${f} is not under tests/{unit,integration,e2e}/`);
  }
});

void test("test:smoke script targets unit tier only", () => {
  const pkg = JSON.parse(read("package.json"));
  const smoke = pkg.scripts["test:smoke"];
  assert.match(smoke, /tests\/unit\/\*\*\/\*\.test\.ts/);
  assert.ok(!/tests\/integration|tests\/e2e/.test(smoke),
    "test:smoke must not include integration/e2e globs");
});

void test("test:smoke:fast script targets the same unit tier without a build", () => {
  const pkg = JSON.parse(read("package.json"));
  const fastSmoke = pkg.scripts["test:smoke:fast"];
  assert.match(fastSmoke, /--skip-build/);
  assert.match(fastSmoke, /tests\/unit\/\*\*\/\*\.test\.ts/);
  assert.ok(!/tests\/integration|tests\/e2e/.test(fastSmoke),
    "test:smoke:fast must not include integration/e2e globs");
});

void test("platform smoke scripts target only the migrated integration boundary", () => {
  const pkg = JSON.parse(read("package.json"));
  for (const name of ["test:platform-smoke", "test:platform-smoke:fast"]) {
    const script = pkg.scripts[name];
    assert.match(script, /tests\/integration\/platform-smoke\/\*\*\/\*\.test\.ts/);
    assert.ok(!/tests\/unit|tests\/e2e/.test(script),
      `${name} must not include unit/e2e globs`);
  }
});

void test("test:core script targets unit and integration tiers", () => {
  const pkg = JSON.parse(read("package.json"));
  const core = pkg.scripts["test:core"];
  assert.match(core, /tests\/unit\/\*\*\/\*\.test\.ts/);
  assert.match(core, /tests\/integration\/\*\*\/\*\.test\.ts/);
  assert.ok(!/tests\/e2e/.test(core),
    "test:core must not include e2e glob");
});

void test("test script targets all tiers", () => {
  const pkg = JSON.parse(read("package.json"));
  const full = pkg.scripts.test;
  const allTiers = /tests\/\*\*\/\*\.test\.ts/.test(full)
    || (/tests\/unit\//.test(full) && /tests\/integration\//.test(full) && /tests\/e2e\//.test(full));
  assert.ok(allTiers, "test script must include all three tiers (or tests/**)");
});
