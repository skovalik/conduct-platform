// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Lifecycle engine tests. Run: node --experimental-strip-types --test src/lifecycle/lifecycle.test.ts
// Each test works in an isolated temp dir with its own install-state path, so the
// real ~/.conduct-platform is never touched.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install, uninstall, resume, type Payload } from "./lifecycle.ts";
import { readState, writeState } from "./install-state.ts";

const DATE = "2026-06-16";
const REGION = "## Operating Rules\n\nPlan before code. Verify your theories.";

function tmp(): { dir: string; statePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "cp-lifecycle-"));
  return { dir, statePath: join(dir, "install-state.json") };
}

function payload(dir: string, region: string = REGION): Payload {
  return {
    harness: "claude",
    scope: "project",
    root: dir,
    formatVersion: "0.0.0",
    tokenMap: { USER_NAME: "Example" },
    artifacts: [
      { path: join(dir, "CLAUDE.md"), format: "markdown", markdownRegion: region },
      {
        path: join(dir, ".mcp.json"),
        format: "json",
        json: { mcpServers: { recall: { command: "recall", args: [] } } },
        jsonKeyPaths: ["mcpServers.recall"],
      },
    ],
  };
}

test("install into absent files writes region + json and records the commit point", () => {
  const { dir, statePath } = tmp();
  const r = install(payload(dir), DATE, statePath);
  assert.equal(r.conflicts.length, 0);
  assert.ok(readFileSync(join(dir, "CLAUDE.md"), "utf8").includes("Plan before code"));
  const mcp = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
  assert.ok(mcp.mcpServers.recall);
  const { state } = readState(statePath);
  assert.equal(state.installs.length, 1);
  assert.equal(state.installs[0]!.commitPoint, true);
  assert.ok(state.installs[0]!.artifacts.every((a) => a.writtenAndVerified));
  rmSync(dir, { recursive: true, force: true });
});

test("install into a user-owned CLAUDE.md preserves the user's content", () => {
  const { dir, statePath } = tmp();
  writeFileSync(join(dir, "CLAUDE.md"), "# My own notes\n\nKeep me.\n", "utf8");
  install(payload(dir), DATE, statePath);
  const md = readFileSync(join(dir, "CLAUDE.md"), "utf8");
  assert.ok(md.includes("Keep me."), "user content preserved");
  assert.ok(md.includes("Plan before code"), "our region added");
  rmSync(dir, { recursive: true, force: true });
});

test("json merge never clobbers the user's existing servers", () => {
  const { dir, statePath } = tmp();
  writeFileSync(
    join(dir, ".mcp.json"),
    JSON.stringify({ mcpServers: { mine: { command: "x" } } }),
    "utf8",
  );
  install(payload(dir), DATE, statePath);
  const mcp = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
  assert.ok(mcp.mcpServers.mine, "user server preserved");
  assert.ok(mcp.mcpServers.recall, "our server added");
  rmSync(dir, { recursive: true, force: true });
});

test("re-install (update) replaces our region in place, no duplication", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  install(payload(dir, "## Operating Rules\n\nUpdated: verify at runtime."), DATE, statePath);
  const md = readFileSync(join(dir, "CLAUDE.md"), "utf8");
  assert.ok(md.includes("Updated: verify at runtime."));
  assert.ok(
    !md.includes("Plan before code. Verify your theories."),
    "old region replaced, not duplicated",
  );
  rmSync(dir, { recursive: true, force: true });
});

test("uninstall removes our region + keys and preserves the user's", () => {
  const { dir, statePath } = tmp();
  writeFileSync(join(dir, "CLAUDE.md"), "# Mine\n\nKeep me.\n", "utf8");
  writeFileSync(
    join(dir, ".mcp.json"),
    JSON.stringify({ mcpServers: { mine: { command: "x" } } }),
    "utf8",
  );
  install(payload(dir), DATE, statePath);
  const u = uninstall(dir, "claude", {}, statePath);
  assert.equal(u.conflicts.length, 0);
  const md = readFileSync(join(dir, "CLAUDE.md"), "utf8");
  assert.ok(md.includes("Keep me."), "user content kept");
  assert.ok(!md.includes("Plan before code"), "our region gone");
  const mcp = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
  assert.ok(mcp.mcpServers.mine, "user server kept");
  assert.ok(!mcp.mcpServers.recall, "our server gone");
  assert.equal(readState(statePath).state.installs.length, 0, "record removed");
  rmSync(dir, { recursive: true, force: true });
});

test("a user edit inside our region is detected as a conflict on update", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const edited = readFileSync(join(dir, "CLAUDE.md"), "utf8").replace(
    "Plan before code",
    "Plan BEFORE code (my edit)",
  );
  writeFileSync(join(dir, "CLAUDE.md"), edited, "utf8");
  const r = install(payload(dir, "## Operating Rules\n\nNew text."), DATE, statePath);
  assert.ok(r.conflicts.includes(join(dir, "CLAUDE.md")), "edited region flagged");
  rmSync(dir, { recursive: true, force: true });
});

test("resume completes after a simulated crash (commitPoint false)", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const { state } = readState(statePath);
  state.installs[0]!.commitPoint = false; // pretend the commit-point write never happened
  writeState(state, statePath); // a legitimate write: recomputes the fingerprint
  resume(payload(dir), DATE, statePath);
  assert.equal(
    readState(statePath).state.installs[0]!.commitPoint,
    true,
    "resume flipped the commit point",
  );
  rmSync(dir, { recursive: true, force: true });
});

test("uninstall honors an explicit preserve-list", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  uninstall(dir, "claude", { preserve: [join(dir, ".mcp.json")] }, statePath);
  const mcp = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
  assert.ok(mcp.mcpServers.recall, "preserved file left untouched");
  rmSync(dir, { recursive: true, force: true });
});

// install/uninstall/resume must refuse on ReadResult.corrupt rather than
// proceed on an effectively-empty state and overwrite it.

test("install proceeds normally when no state file exists (absent is not corrupt)", () => {
  const { dir, statePath } = tmp();
  assert.ok(!existsSync(statePath), "no state file yet");
  const r = install(payload(dir), DATE, statePath);
  assert.ok(r.record, "install proceeded and returned a record");
  assert.equal(readState(statePath).corrupt, false);
  rmSync(dir, { recursive: true, force: true });
});

test("install proceeds normally over a valid state file (regression guard)", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const r = install(payload(dir, "## Operating Rules\n\nSecond pass."), DATE, statePath);
  assert.ok(r.record, "second install proceeded");
  assert.ok(!r.notes.some((n) => /corrupt/i.test(n)));
  assert.ok(readFileSync(join(dir, "CLAUDE.md"), "utf8").includes("Second pass."));
  rmSync(dir, { recursive: true, force: true });
});

test("a truncated, unparseable state file makes install refuse, with no writes", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath); // a real, valuable prior record
  const before = readFileSync(statePath, "utf8");
  writeFileSync(statePath, before.slice(0, 10), "utf8"); // truncate mid-JSON
  const corruptRaw = readFileSync(statePath, "utf8");

  const otherDir = mkdtempSync(join(tmpdir(), "cp-lifecycle-"));
  const r = install(payload(otherDir, "## Operating Rules\n\nA different install."), DATE, statePath);

  assert.equal(r.record, undefined, "refused: no record produced");
  assert.ok(
    r.notes.some((n) => /corrupt/i.test(n) && n.includes(statePath)),
    "note names the state file and mentions corruption",
  );
  assert.equal(readFileSync(statePath, "utf8"), corruptRaw, "state file untouched (no writeState on refusal)");
  assert.ok(!existsSync(join(otherDir, "CLAUDE.md")), "no artifact write occurred for the refused install");
  rmSync(dir, { recursive: true, force: true });
  rmSync(otherDir, { recursive: true, force: true });
});

test("a hand-edited (fingerprint-mismatched) state file makes install refuse the same way", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const raw = JSON.parse(readFileSync(statePath, "utf8"));
  raw.schemaVersion = 2; // hand edit without recomputing selfFingerprint
  writeFileSync(statePath, JSON.stringify(raw), "utf8");
  const tamperedRaw = readFileSync(statePath, "utf8");

  const r = install(payload(dir, "## Operating Rules\n\nAfter tamper."), DATE, statePath);
  assert.equal(r.record, undefined, "refused: no record produced");
  assert.ok(r.notes.some((n) => /corrupt/i.test(n)));
  assert.equal(readFileSync(statePath, "utf8"), tamperedRaw, "state file untouched");
  rmSync(dir, { recursive: true, force: true });
});

test("resume refuses on a fingerprint-mismatched state file, even when the tampered record looks complete", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath); // commitPoint already true
  const raw = JSON.parse(readFileSync(statePath, "utf8"));
  raw.schemaVersion = 2; // hand edit without recomputing selfFingerprint
  writeFileSync(statePath, JSON.stringify(raw), "utf8");

  const r = resume(payload(dir), DATE, statePath);
  assert.ok(
    !r.notes.includes("already complete"),
    "must not trust a tampered record's commitPoint",
  );
  assert.ok(r.notes.some((n) => /corrupt/i.test(n)));
  rmSync(dir, { recursive: true, force: true });
});

test("uninstall refuses on a corrupt state file instead of reporting nothing to uninstall", () => {
  const { dir, statePath } = tmp();
  writeFileSync(join(dir, "CLAUDE.md"), "# Mine\n\nKeep me.\n", "utf8");
  install(payload(dir), DATE, statePath);
  const before = readFileSync(join(dir, "CLAUDE.md"), "utf8");
  writeFileSync(statePath, "{not json", "utf8");

  const u = uninstall(dir, "claude", {}, statePath);
  assert.ok(
    u.notes.some((n) => /corrupt/i.test(n)),
    "reports corruption rather than a clean 'nothing to uninstall'",
  );
  assert.ok(
    !u.notes.includes("nothing to uninstall (no install record)"),
    "must not mask corruption as an absent record",
  );
  assert.equal(readFileSync(join(dir, "CLAUDE.md"), "utf8"), before, "prior file left untouched");
  rmSync(dir, { recursive: true, force: true });
});
