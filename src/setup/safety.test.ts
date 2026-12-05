// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// The safety offer catalog. Run: node --experimental-strip-types --test src/setup/safety.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import * as safety from "./safety.ts";
import type { ElementOutcome, OwnedElements } from "../lifecycle/types.ts";

const { ruleFileAskRules, installedRulePaths, safetyFragment, safetyNoteLines, GIT_ASK_RULES, ENV_DENY_RULES, ATTRIBUTION_HIDE } =
  safety;

function outcome(path: string, o: Partial<ElementOutcome> = {}): ElementOutcome {
  return { file: ".claude/settings.json", path, added: [], dropped: [], found: [], userRemoved: [], collision: false, ...o };
}
function owned(path: string, values: unknown[]): OwnedElements {
  return { path, values, declined: [], createdArray: true };
}

test("GIT_ASK_RULES: the 16 rules in order, Bash then PowerShell", () => {
  const bash = [
    "Bash(git push *)",
    "Bash(git reset --hard *)",
    "Bash(git clean *)",
    "Bash(git -C * push *)",
    "Bash(git -C * push)",
    "Bash(git -C * reset --hard *)",
    "Bash(git -C * reset --hard)",
    "Bash(git -C * clean *)",
  ];
  assert.deepEqual([...GIT_ASK_RULES], [...bash, ...bash.map((r) => r.replace(/^Bash\(/, "PowerShell("))]);
  assert.deepEqual([...ENV_DENY_RULES], ["Read(**/.env)", "Read(**/.env.*)"]);
  assert.deepEqual(ATTRIBUTION_HIDE, { commit: "", pr: "", sessionUrl: false });
});

test("ruleFileAskRules: root markdown, one glob per corpus prefix and .claude folder, state excluded", () => {
  assert.deepEqual(
    ruleFileAskRules([
      "CLAUDE.md",
      "AGENTS.md",
      "memory/MEMORY.md",
      "memory/feedback_a.md",
      "memory/feedback_b.md",
      "memory/user_c.md",
      "memory/sessions/2026-01-01-x.md",
      "memory/sessions/2026-01-01_x.md",
      "memory/wiki/example-concept.md",
      "memory/wiki/a_b.md",
      ".claude/agents/cold-reviewer.md",
      ".claude/commands/save.md",
    ]),
    [
      "Edit(/.claude/agents/*.md)",
      "Edit(/.claude/commands/*.md)",
      "Edit(/.claude/settings.json)",
      "Edit(/AGENTS.md)",
      "Edit(/CLAUDE.md)",
      "Edit(/memory/feedback_*.md)",
      "Edit(/memory/user_*.md)",
    ],
  );
});

test("ruleFileAskRules: the enterprise corpus adds its own prefix", () => {
  assert.deepEqual(
    ruleFileAskRules(["AGENTS.md", "memory/enterprise_data-boundary.md", "memory/enterprise_disclosure-sheet.md", "memory/user_a.md"]),
    ["Edit(/.claude/settings.json)", "Edit(/AGENTS.md)", "Edit(/memory/enterprise_*.md)", "Edit(/memory/user_*.md)"],
  );
});

test("ruleFileAskRules: nothing installed still asks on the settings file", () => {
  assert.deepEqual(ruleFileAskRules([]), ["Edit(/.claude/settings.json)"]);
});

test("installedRulePaths: a prior CLAUDE.md still on disk stays in the set", () => {
  assert.deepEqual(installedRulePaths(["AGENTS.md"], ["CLAUDE.md", "AGENTS.md"], () => true), ["AGENTS.md", "CLAUDE.md"]);
  assert.deepEqual(installedRulePaths(["AGENTS.md"], ["CLAUDE.md", "AGENTS.md"], () => false), ["AGENTS.md"]);
});

test("safetyFragment: nothing chosen gives {}", () => {
  assert.deepEqual(safetyFragment({}, ["AGENTS.md"]), {});
  assert.deepEqual(safetyFragment({ ruleFileAsk: false, gitAsk: false, envDeny: false }, ["AGENTS.md"]), {});
});

test("safetyFragment: every item chosen gives the exact arrays and attribution object", () => {
  const installed = ["AGENTS.md", "memory/feedback_a.md"];
  const f = safetyFragment({ attribution: "hide", ruleFileAsk: true, gitAsk: true, envDeny: true }, installed);
  assert.deepEqual(f, {
    attribution: { commit: "", pr: "", sessionUrl: false },
    permissions: {
      ask: [...ruleFileAskRules(installed), ...GIT_ASK_RULES],
      deny: [...ENV_DENY_RULES],
    },
  });
});

test("safetyFragment: one array item gives only its own path", () => {
  assert.deepEqual(safetyFragment({ envDeny: true }, ["AGENTS.md"]), { permissions: { deny: [...ENV_DENY_RULES] } });
  assert.deepEqual(safetyFragment({ attribution: "hide" }, ["AGENTS.md"]), { attribution: { ...ATTRIBUTION_HIDE } });
});

test("safetyFragment: never emits attribution false", () => {
  const sels: safety.SafetySelection[] = [
    {},
    { attribution: "hide" },
    { attribution: "hide", ruleFileAsk: true, gitAsk: true, envDeny: true },
    { ruleFileAsk: true },
  ];
  for (const s of sels) {
    const f = safetyFragment(s, ["AGENTS.md"]) as Record<string, unknown>;
    assert.notEqual(typeof f["attribution"], "boolean");
  }
});

test("safetyNoteLines lists each item's added rules and counts its found ones", () => {
  const installed = ["AGENTS.md"];
  const sel = { ruleFileAsk: true, gitAsk: true };
  const gitAdded = GIT_ASK_RULES.slice(1);
  const ruleRules = ruleFileAskRules(installed);
  const lines = safetyNoteLines(
    sel,
    installed,
    [outcome("permissions.ask", { added: [...gitAdded, ...ruleRules], found: ["Bash(git push *)"] })],
    [owned("permissions.ask", [...gitAdded, ...ruleRules])],
  );
  assert.deepEqual(lines, [
    `safety: ruleFileAsk: ${ruleRules.length} of ${ruleRules.length} rule(s) in place; added now: ${ruleRules.join(", ")}`,
    `safety: gitAsk: 16 of 16 rule(s) in place; added now: ${gitAdded.join(", ")}; 1 already yours`,
  ]);
});

test("safetyNoteLines reports a steady state as in place, with no added list", () => {
  const lines = safetyNoteLines({ gitAsk: true }, [], [outcome("permissions.ask")], [owned("permissions.ask", [...GIT_ASK_RULES])]);
  assert.deepEqual(lines, ["safety: gitAsk: 16 of 16 rule(s) in place"]);
});

test("safetyNoteLines writes nothing for an item whose path has no outcome", () => {
  assert.deepEqual(safetyNoteLines({ gitAsk: true, envDeny: true }, [], [], []), []);
  assert.deepEqual(
    safetyNoteLines({ gitAsk: true, envDeny: true }, [], [outcome("permissions.deny", { added: [...ENV_DENY_RULES] })], [
      owned("permissions.deny", [...ENV_DENY_RULES]),
    ]),
    [`safety: envDeny: 2 of 2 rule(s) in place; added now: ${ENV_DENY_RULES.join(", ")}`],
  );
});

test("safetyNoteLines marks an item not applied on a collision, with no other sentence", () => {
  const lines = safetyNoteLines({ envDeny: true }, [], [outcome("permissions.deny", { collision: true })], []);
  assert.deepEqual(lines, ["safety: envDeny: not applied"]);
});

test("safetyNoteLines writes no line for dropped or userRemoved", () => {
  const values = GIT_ASK_RULES.filter((r) => r !== "Bash(git clean *)");
  const lines = safetyNoteLines(
    { gitAsk: true },
    [],
    [outcome("permissions.ask", { userRemoved: ["Bash(git clean *)"], dropped: ["Edit(/AGENTS.md)"] })],
    [owned("permissions.ask", values)],
  );
  assert.deepEqual(lines, ["safety: gitAsk: 15 of 16 rule(s) in place"]);
});

test("safetyNoteLines: attribution alone gives no array line", () => {
  assert.deepEqual(safetyNoteLines({ attribution: "hide" }, [], [], []), []);
});
