// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Exit-code mapping tests. Run: node --experimental-strip-types --test src/cli-exit-code.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { exitCodeFor } from "./cli-exit-code.ts";
import type { SetupReport } from "./setup/orchestrate.ts";

function report(partial: Partial<SetupReport>): SetupReport {
  return {
    verb: "install",
    offers: [],
    usedFallback: false,
    onboarding: { discoverability: "", guidedRun: "", ruleOffer: "" },
    notes: [],
    errors: [],
    ...partial,
  };
}

const opWith = (conflicts: string[]) => ({ conflicts, collisions: [], notes: [] });

test("plain success exits 0", () => {
  assert.equal(exitCodeFor(report({ op: opWith([]), verify: { checks: [], allPass: true } })), 0);
});

test("a failed gate exits 1, and wins over conflicts", () => {
  assert.equal(exitCodeFor(report({ op: opWith([]), verify: { checks: [], allPass: false } })), 1);
  assert.equal(
    exitCodeFor(report({ op: opWith(["/x/AGENTS.md"]), verify: { checks: [], allPass: false } })),
    1,
    "a rolled-back install never reads as a partial success",
  );
});

test("conflict-skips alone exit 3 (the gate passed; the JSON names the paths)", () => {
  assert.equal(
    exitCodeFor(report({ op: opWith(["/x/.mcp.json"]), verify: { checks: [], allPass: true } })),
    3,
  );
});

test("a refusal exits 4 and is checked FIRST", () => {
  assert.equal(exitCodeFor(report({ errors: ["corrupt state"] })), 4);
  assert.equal(
    exitCodeFor(
      report({ errors: ["corrupt state"], verify: { checks: [], allPass: false }, op: opWith(["x"]) }),
    ),
    4,
    "even a report that somehow carries a verify must read as refused, not rolled back",
  );
});

test("verbs without a verify map correctly (rules 0; uninstall with conflicts 3)", () => {
  assert.equal(exitCodeFor(report({ verb: "rules" })), 0);
  assert.equal(exitCodeFor(report({ verb: "uninstall", op: opWith([]) })), 0);
  assert.equal(exitCodeFor(report({ verb: "uninstall", op: opWith(["/x/settings.json"]) })), 3);
});
