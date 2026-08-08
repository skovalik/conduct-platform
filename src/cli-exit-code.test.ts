// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Run: node --experimental-strip-types --test src/cli-exit-code.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { exitCodeFor } from "./cli-exit-code.ts";
import type { SetupReport } from "./setup/orchestrate.ts";
import type { OpResult } from "./lifecycle/lifecycle.ts";

// A report has more required fields than exitCodeFor reads; fill the rest with
// inert values so each test only sets what's under test.
function report(partial: Pick<SetupReport, "verify" | "op">): SetupReport {
  return {
    verb: "install",
    offers: [],
    usedFallback: false,
    onboarding: { discoverability: "", guidedRun: "", ruleOffer: "" },
    notes: [],
    ...partial,
  };
}

function op(conflicts: string[]): OpResult {
  return { conflicts, collisions: [], notes: [] };
}

test("clean install: gate passes, no conflicts -> 0", () => {
  const r = report({ verify: { checks: [], allPass: true }, op: op([]) });
  assert.equal(exitCodeFor(r), 0);
});

test("gate failure -> 1", () => {
  const r = report({ verify: { checks: [], allPass: false }, op: op([]) });
  assert.equal(exitCodeFor(r), 1);
});

test("conflicts present, gate passed -> 3", () => {
  const r = report({
    verify: { checks: [], allPass: true },
    op: op(["AGENTS.md"]),
  });
  assert.equal(exitCodeFor(r), 3);
});

test("both gate failure and conflicts -> 1 (gate wins)", () => {
  const r = report({
    verify: { checks: [], allPass: false },
    op: op(["AGENTS.md"]),
  });
  assert.equal(exitCodeFor(r), 1);
});

test("verb with no op (rules) and no verify -> 0", () => {
  const r = report({ verify: undefined, op: undefined });
  assert.equal(exitCodeFor(r), 0);
});

test("verb with an op but no verify (uninstall/rollback), no conflicts -> 0", () => {
  const r = report({ verify: undefined, op: op([]) });
  assert.equal(exitCodeFor(r), 0);
});

test("verb with an op but no verify (uninstall/rollback), conflicts present -> 3", () => {
  const r = report({ verify: undefined, op: op(["mcp.json"]) });
  assert.equal(exitCodeFor(r), 3);
});
