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
  mkdirSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install, uninstall, type Payload } from "./lifecycle.ts";
import { readState, writeState, SCHEMA_VERSION } from "./install-state.ts";
import { parse as parseToml } from "smol-toml";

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

test("a re-run install completes a simulated crash (the path resume routes through)", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  // Through readState/writeState so the fingerprint stays valid: this fixture
  // represents a legitimate interrupted write, not a hand-tampered file (which
  // the corrupt-state guard now correctly refuses).
  const crash = readState(statePath);
  crash.state.installs[0]!.commitPoint = false; // pretend the commit-point write never happened
  writeState(crash.state, statePath);
  install(payload(dir), DATE, statePath);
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

test("uninstall deletes files the install created and prunes emptied directories", () => {
  const { dir, statePath } = tmp();
  const agent = join(dir, ".claude", "agents", "helper.md");
  const p: Payload = {
    ...payload(dir),
    artifacts: [
      ...payload(dir).artifacts,
      { path: agent, format: "markdown", markdownRegion: "# helper" },
    ],
  };
  install(p, DATE, statePath);
  uninstall(dir, "claude", {}, statePath);
  assert.ok(!existsSync(join(dir, "CLAUDE.md")), "created markdown file deleted, no husk");
  assert.ok(!existsSync(join(dir, ".mcp.json")), "created json file deleted, no husk");
  assert.ok(!existsSync(agent), "created nested file deleted");
  assert.ok(!existsSync(join(dir, ".claude")), "emptied directories pruned");
  assert.ok(existsSync(dir), "the install root itself is never removed");
  rmSync(dir, { recursive: true, force: true });
});

test("uninstall keeps a merged-into user file and leaves no owned husk inside it", () => {
  const { dir, statePath } = tmp();
  writeFileSync(
    join(dir, ".mcp.json"),
    JSON.stringify({ mcpServers: { mine: { command: "x" } } }),
    "utf8",
  );
  const p = payload(dir);
  // Give our server an empty env, the exact husk shape the first user reported.
  p.artifacts[1]!.json = { mcpServers: { recall: { command: "recall", args: [], env: {} } } };
  install(p, DATE, statePath);
  uninstall(dir, "claude", {}, statePath);
  const mcp = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
  assert.ok(mcp.mcpServers.mine, "user server kept");
  assert.equal(mcp.mcpServers.recall, undefined, "our entry fully gone, env husk included");
  rmSync(dir, { recursive: true, force: true });
});

test("created-file deletion survives an update in between (created carries forward)", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  install(payload(dir, "## Operating Rules\n\nUpdated."), DATE, statePath);
  uninstall(dir, "claude", {}, statePath);
  assert.ok(!existsSync(join(dir, "CLAUDE.md")), "still deleted after an update");
  rmSync(dir, { recursive: true, force: true });
});

test("uninstall never deletes a file when `created` is absent (record predates the field)", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const { state } = readState(statePath);
  for (const a of state.installs[0]!.artifacts) delete a.created; // age the record
  writeState(state, statePath);
  uninstall(dir, "claude", {}, statePath);
  assert.ok(existsSync(join(dir, "CLAUDE.md")), "markdown file kept as an empty husk, not deleted");
  assert.ok(existsSync(join(dir, ".mcp.json")), "json file kept as an empty husk, not deleted");
  rmSync(dir, { recursive: true, force: true });
});

test("update repairs a shipped-wrong owned json value the user never touched", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath); // ships command "recall"
  const fixed = payload(dir);
  fixed.artifacts[1]!.json = { mcpServers: { recall: { command: "recall-mcp", args: [] } } };
  const r = install(fixed, DATE, statePath);
  const mcp = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
  assert.equal(mcp.mcpServers.recall.command, "recall-mcp", "owned value repaired in place");
  assert.equal(r.collisions.length, 0, "a repair of our own prior write is not a collision");
  assert.ok(r.notes.some((n) => /repaired 1 owned/.test(n)), "repair reported honestly");
  rmSync(dir, { recursive: true, force: true });
});

test("update preserves a user-edited owned json value and reports the collision", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const edited = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
  edited.mcpServers.recall.command = "my-fork";
  writeFileSync(join(dir, ".mcp.json"), JSON.stringify(edited), "utf8");
  const fixed = payload(dir);
  fixed.artifacts[1]!.json = { mcpServers: { recall: { command: "recall-mcp", args: [] } } };
  const r = install(fixed, DATE, statePath);
  const mcp = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
  assert.equal(mcp.mcpServers.recall.command, "my-fork", "the user's edit wins");
  assert.ok(r.collisions.includes("mcpServers.recall.command"), "and is reported as theirs");
  rmSync(dir, { recursive: true, force: true });
});

test("a record from before recorded values stays add-only and says so", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const aged = readState(statePath);
  for (const a of aged.state.installs[0]!.artifacts) delete a.region.recordedJson; // a v1-era record
  writeState(aged.state, statePath); // valid fingerprint: an old record, not tampering
  const fixed = payload(dir);
  fixed.artifacts[1]!.json = { mcpServers: { recall: { command: "recall-mcp", args: [] } } };
  const r = install(fixed, DATE, statePath);
  const mcp = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
  assert.equal(mcp.mcpServers.recall.command, "recall", "no attribution, no overwrite");
  assert.ok(r.notes.some((n) => /predates recorded values/.test(n)), "the limit is named");
  rmSync(dir, { recursive: true, force: true });
});

// --- item 0: persistent-outcome record shape (hardening pass, commit A) ---

test("writeState stamps the current schema version on every write", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const declared = JSON.parse(readFileSync(statePath, "utf8")).schemaVersion;
  assert.equal(declared, SCHEMA_VERSION, "fresh state declares the current version");
  const { state } = readState(statePath);
  state.schemaVersion = 2; // simulate a file upgraded from an older era
  writeState(state, statePath);
  const restamped = JSON.parse(readFileSync(statePath, "utf8")).schemaVersion;
  assert.equal(restamped, SCHEMA_VERSION, "write restamps an old declared version");
  rmSync(dir, { recursive: true, force: true });
});

test("update conflict carries the prior entry forward with an install-direction flag", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  // User edits our region so the update cannot find the recorded text.
  const md = readFileSync(join(dir, "CLAUDE.md"), "utf8");
  writeFileSync(join(dir, "CLAUDE.md"), md.replace("Plan before code", "MY OWN EDIT"), "utf8");
  const r = install(payload(dir), DATE, statePath);
  assert.equal(r.conflicts.length, 1, "the edited artifact conflicts");
  const rec = readState(statePath).state.installs[0]!;
  const carried = rec.artifacts.find((a) => a.path.endsWith("CLAUDE.md"))!;
  assert.equal(carried.standingConflict, "install", "flagged with direction");
  assert.equal(carried.region.recordedText, REGION.trimEnd(), "prior ownership data intact");
  const other = rec.artifacts.find((a) => a.path.endsWith(".mcp.json"))!;
  assert.equal(other.standingConflict, undefined, "clean artifact carries no flag");
  assert.equal(rec.commitPoint, true, "the run still commits");
  rmSync(dir, { recursive: true, force: true });
});

test("conflicted uninstall retains only the unresolved entry; a repaired re-run finishes", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const md = readFileSync(join(dir, "CLAUDE.md"), "utf8");
  writeFileSync(join(dir, "CLAUDE.md"), md.replace("Plan before code", "MY OWN EDIT"), "utf8");
  const r1 = uninstall(dir, "claude", {}, statePath);
  assert.equal(r1.conflicts.length, 1, "edited region refuses removal");
  const st1 = readState(statePath).state;
  assert.equal(st1.installs.length, 1, "record retained while a conflict stands");
  assert.equal(st1.installs[0]!.artifacts.length, 1, "resolved entries dropped at retention");
  assert.equal(st1.installs[0]!.artifacts[0]!.standingConflict, "uninstall");
  assert.ok(r1.notes.some((n) => /record retained/.test(n)), "retention is named");
  // Repair: restore the recorded region text, then re-run uninstall.
  const edited = readFileSync(join(dir, "CLAUDE.md"), "utf8");
  writeFileSync(join(dir, "CLAUDE.md"), edited.replace("MY OWN EDIT", "Plan before code"), "utf8");
  const r2 = uninstall(dir, "claude", {}, statePath);
  assert.equal(r2.conflicts.length, 0, "repaired region removes cleanly");
  assert.equal(readState(statePath).state.installs.length, 0, "record dropped once resolved");
  rmSync(dir, { recursive: true, force: true });
});

test("a crash after ledger-open leaves the prior entries on disk for resume", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const before = readState(statePath).state.installs[0]!;
  assert.equal(before.artifacts.length, 2);
  // Simulate the ledger-open write of a second run crashing before any artifact
  // processes: seed exactly what install() writes at open (prior entries carried,
  // commitPoint false), then check the on-disk record still holds the ownership
  // data resume needs.
  const { state } = readState(statePath);
  state.installs[0] = { ...before, artifacts: before.artifacts.map((a) => ({ ...a })), commitPoint: false };
  writeState(state, statePath);
  const onDisk = readState(statePath).state.installs[0]!;
  assert.equal(onDisk.artifacts.length, 2, "prior entries survive the open write");
  assert.ok(onDisk.artifacts.every((a) => a.region.hash), "ownership data intact");
  const r = install(payload(dir), DATE, statePath);
  assert.equal(r.conflicts.length, 0, "resume completes the interrupted update");
  assert.equal(readState(statePath).state.installs[0]!.commitPoint, true);
  rmSync(dir, { recursive: true, force: true });
});

// --- item 1: parse-failure = conflict at the lifecycle level (hardening pass, commit B) ---

test("PR1 repro: a trailing comma no longer wipes the user's settings; it conflicts", () => {
  const { dir, statePath } = tmp();
  const malformed =
    '{\n  "permissions": { "allow": ["Bash(git *)"] },\n  "hooks": { "PreToolUse": ["some-hook"] },\n}';
  writeFileSync(join(dir, ".mcp.json"), malformed, "utf8");
  const r = install(payload(dir), DATE, statePath);
  assert.ok(r.conflicts.includes(join(dir, ".mcp.json")), "parse failure is a conflict");
  assert.equal(
    readFileSync(join(dir, ".mcp.json"), "utf8"),
    malformed,
    "user file byte-identical (the old path wiped it to just our keys)",
  );
  const rec = readState(statePath).state.installs[0]!;
  const entry = rec.artifacts.find((a) => a.path.endsWith(".mcp.json"))!;
  assert.equal(entry.standingConflict, "install", "first-install conflict entry, flagged");
  assert.equal(entry.writtenAndVerified, false, "never written");
  assert.deepEqual(entry.region.keyPaths, [], "owns nothing");
  assert.equal(entry.region.recordedJson, undefined, "no recordedJson synthesized for an unapplied merge");
  assert.equal(rec.commitPoint, true, "the run still commits; the conflict is standing, not fatal");
  rmSync(dir, { recursive: true, force: true });
});

test("update over a file the user broke carries the prior entry forward intact", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const before = readState(statePath).state.installs[0]!;
  const priorEntry = before.artifacts.find((a) => a.path.endsWith(".mcp.json"))!;
  writeFileSync(join(dir, ".mcp.json"), '{"mcpServers": {,}', "utf8"); // user breaks it
  const r = install(payload(dir), DATE, statePath);
  assert.equal(r.conflicts.length, 1);
  const entry = readState(statePath)
    .state.installs[0]!.artifacts.find((a) => a.path.endsWith(".mcp.json"))!;
  assert.equal(entry.standingConflict, "install");
  assert.deepEqual(entry.region.keyPaths, priorEntry.region.keyPaths, "prior ownership carried");
  assert.deepEqual(entry.region.recordedJson, priorEntry.region.recordedJson, "recorded values carried");
  rmSync(dir, { recursive: true, force: true });
});

test("uninstall over a broken file retains the flagged entry instead of forgetting it", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  writeFileSync(join(dir, ".mcp.json"), '{"mcpServers": {,}', "utf8");
  const r = uninstall(dir, "claude", {}, statePath);
  assert.ok(r.conflicts.includes(join(dir, ".mcp.json")));
  const st = readState(statePath).state;
  assert.equal(st.installs.length, 1, "record retained");
  const entry = st.installs[0]!.artifacts.find((a) => a.path.endsWith(".mcp.json"))!;
  assert.equal(entry.standingConflict, "uninstall", "uninstall-direction flag");
  assert.ok(entry.region.keyPaths!.length > 0, "ownership data retained for the repaired retry");
  rmSync(dir, { recursive: true, force: true });
});

// --- items 2+3: ownership from merge results + divergence (hardening pass, commit C) ---

function settingsPayload(dir: string): Payload {
  return {
    harness: "claude",
    scope: "project",
    root: dir,
    formatVersion: "0.0.0",
    tokenMap: {},
    artifacts: [
      {
        path: join(dir, "settings.json"),
        format: "json",
        json: { hooks: { SessionStart: ["conduct-launcher"] } },
        jsonKeyPaths: ["hooks.SessionStart"],
      },
    ],
  };
}

test("PR2 repro: a collided key is never recorded as ours, and uninstall keeps the user's value", () => {
  const { dir, statePath } = tmp();
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({ hooks: { SessionStart: ["users-own-hook"] } }, null, 2),
    "utf8",
  );
  const r = install(settingsPayload(dir), DATE, statePath);
  assert.ok(r.collisions.includes("hooks.SessionStart"), "collision reported");
  const rec = readState(statePath).state.installs[0]!;
  assert.deepEqual(rec.artifacts[0]!.region.keyPaths, [], "collided key disowned in the record");
  const u = uninstall(dir, "claude", {}, statePath);
  assert.equal(u.conflicts.length, 0);
  const after = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
  assert.deepEqual(after.hooks.SessionStart, ["users-own-hook"], "user's hook SURVIVES uninstall");
  assert.equal(readState(statePath).state.installs.length, 0, "record drops cleanly");
  rmSync(dir, { recursive: true, force: true });
});

test("a collision on an ancestor disowns the leaves beneath it", () => {
  const { dir, statePath } = tmp();
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ hooks: 5 }), "utf8");
  install(settingsPayload(dir), DATE, statePath);
  const rec = readState(statePath).state.installs[0]!;
  assert.deepEqual(rec.artifacts[0]!.region.keyPaths, [], "leaf under a collided parent disowned");
  const before = readFileSync(join(dir, "settings.json"), "utf8");
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), before, "file never rewritten");
  rmSync(dir, { recursive: true, force: true });
});

test("re-install keeps ownership (equal values are not collisions)", () => {
  const { dir, statePath } = tmp();
  install(settingsPayload(dir), DATE, statePath);
  install(settingsPayload(dir), DATE, statePath);
  const rec = readState(statePath).state.installs[0]!;
  assert.deepEqual(rec.artifacts[0]!.region.keyPaths, ["hooks.SessionStart"], "still ours after re-install");
  rmSync(dir, { recursive: true, force: true });
});

test("uninstall leaves a diverged owned value in place, flagged; repaired retry finishes", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const pristine = readFileSync(join(dir, ".mcp.json"), "utf8");
  const edited = JSON.parse(pristine);
  edited.mcpServers.recall.command = "users-replacement";
  writeFileSync(join(dir, ".mcp.json"), JSON.stringify(edited, null, 2), "utf8");
  const u1 = uninstall(dir, "claude", {}, statePath);
  assert.ok(u1.conflicts.includes(join(dir, ".mcp.json")), "divergence is a conflict");
  assert.ok(
    JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8")).mcpServers.recall,
    "diverged value left in place",
  );
  const st = readState(statePath).state;
  assert.equal(st.installs[0]!.artifacts[0]!.standingConflict, "uninstall");
  writeFileSync(join(dir, ".mcp.json"), pristine, "utf8"); // repair: restore what we wrote
  const u2 = uninstall(dir, "claude", {}, statePath);
  assert.equal(u2.conflicts.length, 0, "repaired value removes cleanly");
  assert.equal(readState(statePath).state.installs.length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("uninstall leaves a diverged owned TOML value in place, flagged; repaired retry finishes", () => {
  const { dir, statePath } = tmp();
  const p: Payload = {
    harness: "codex",
    scope: "project",
    root: dir,
    formatVersion: "0.0.0",
    tokenMap: { USER_NAME: "Example" },
    artifacts: [
      {
        path: join(dir, "config.toml"),
        format: "toml",
        json: { mcp_servers: { recall: { command: "recall", args: [] } } },
        jsonKeyPaths: ["mcp_servers.recall"],
      },
    ],
  };
  install(p, DATE, statePath);
  const pristine = readFileSync(join(dir, "config.toml"), "utf8");
  const edited = pristine.replace('command = "recall"', 'command = "users-replacement"');
  writeFileSync(join(dir, "config.toml"), edited, "utf8");
  const u1 = uninstall(dir, "codex", {}, statePath);
  assert.ok(u1.conflicts.includes(join(dir, "config.toml")), "divergence is a conflict");
  assert.ok(
    readFileSync(join(dir, "config.toml"), "utf8").includes("users-replacement"),
    "diverged value left in place",
  );
  const st = readState(statePath).state;
  assert.equal(st.installs[0]!.artifacts[0]!.standingConflict, "uninstall");
  writeFileSync(join(dir, "config.toml"), pristine, "utf8"); // repair: restore what we wrote
  const u2 = uninstall(dir, "codex", {}, statePath);
  assert.equal(u2.conflicts.length, 0, "repaired value removes cleanly");
  assert.equal(readState(statePath).state.installs.length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("a legacy record without recorded values refuses attribution; update-then-uninstall repairs", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const { state } = readState(statePath);
  for (const a of state.installs[0]!.artifacts) delete a.region.recordedJson; // age the record
  writeState(state, statePath);
  const u1 = uninstall(dir, "claude", {}, statePath);
  assert.ok(
    u1.notes.some((n) => /predates recorded values.*run update first/.test(n)),
    "repair path named",
  );
  assert.equal(readState(statePath).state.installs.length, 1, "record retained");
  install(payload(dir), DATE, statePath); // update mints recorded values
  const u2 = uninstall(dir, "claude", {}, statePath);
  assert.equal(u2.conflicts.length, 0, "attributable after update; uninstall completes");
  assert.equal(readState(statePath).state.installs.length, 0);
  rmSync(dir, { recursive: true, force: true });
});

// --- item 4: corrupt-state refusals at the lifecycle level (hardening pass, commit D) ---

test("every lifecycle verb refuses a corrupt state and writes nothing", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const valid = readFileSync(statePath, "utf8");
  // Flavor 1: fingerprint mismatch (still parses; stale commitPoint readable).
  writeFileSync(statePath, valid.replace(/"selfFingerprint": "[0-9a-f]+"/, '"selfFingerprint": "deadbeef"'), "utf8");
  const tampered = readFileSync(statePath, "utf8");
  for (const run of [
    () => install(payload(dir), DATE, statePath),
    () => uninstall(dir, "claude", {}, statePath),
    () => install(payload(dir), DATE, statePath), // resume routes through install; see "resume refuses a corrupt install state" in orchestrate.test.ts
  ]) {
    const r = run();
    assert.ok(r.refused, "refused: " + JSON.stringify(r.notes));
    assert.ok(!r.notes.includes("already complete"), "stale commitPoint never trusted");
    assert.equal(readFileSync(statePath, "utf8"), tampered, "state file untouched by the refusal");
  }
  // Flavor 2: parse failure (the dangerous empty-state fallback).
  writeFileSync(statePath, valid + "trailing garbage", "utf8");
  const r2 = install(payload(dir), DATE, statePath);
  assert.ok(r2.refused);
  assert.ok(/could not be validated/.test(r2.refused!), "recovery note present");
  rmSync(dir, { recursive: true, force: true });
});

// --- item 5: backup wiring (hardening pass, commit E) ---

test("backups are keyed by relative path; same-named files in different subdirs both survive", () => {
  const { dir, statePath } = tmp();
  const backupDir = join(dir, "_backups");
  const p: Payload = {
    ...payload(dir),
    artifacts: [
      { path: join(dir, "memory", "sessions", "x.md"), format: "markdown", markdownRegion: "# session x" },
      { path: join(dir, "memory", "wiki", "x.md"), format: "markdown", markdownRegion: "# wiki x" },
    ],
  };
  install(p, DATE, statePath);
  const r = uninstall(dir, "claude", { backupDir }, statePath);
  assert.equal(
    readFileSync(join(backupDir, "memory", "sessions", "x.md"), "utf8").includes("session x"),
    true,
    "first same-named file backed up under its own path",
  );
  assert.equal(
    readFileSync(join(backupDir, "memory", "wiki", "x.md"), "utf8").includes("wiki x"),
    true,
    "second same-named file did not overwrite it (the basename collision is dead)",
  );
  assert.ok(r.notes.some((n) => /restore with:.*cpSync.*--/.test(n)), "argv-passing restore command in notes");
  rmSync(dir, { recursive: true, force: true });
});

test("a no-op uninstall creates no backup dir; a broken backup path never blocks removal", () => {
  const { dir, statePath } = tmp();
  const backupDir = join(dir, "_backups");
  const r0 = uninstall(dir, "claude", { backupDir }, statePath);
  assert.ok(r0.notes.some((n) => /nothing to uninstall/.test(n)));
  assert.ok(!existsSync(backupDir), "no stray backup dir on a no-op");
  install(payload(dir), DATE, statePath);
  const fileAsDir = join(dir, "_backups2");
  writeFileSync(fileAsDir, "i am a file, not a dir", "utf8"); // mkdir under it will fail
  const r = uninstall(dir, "claude", { backupDir: fileAsDir }, statePath);
  assert.ok(!existsSync(join(dir, "CLAUDE.md")), "removal proceeded despite backup failure");
  assert.ok(r.notes.some((n) => /could not be backed up.*best-effort/.test(n)), "failure named");
  rmSync(dir, { recursive: true, force: true });
});

test("backup content round-trips byte-identical through the restore copy", () => {
  const { dir, statePath } = tmp();
  const backupDir = join(dir, "_backups");
  writeFileSync(join(dir, "CLAUDE.md"), "# Mine\n\nKeep me.\n", "utf8");
  install(payload(dir), DATE, statePath);
  const preUninstall = readFileSync(join(dir, "CLAUDE.md"), "utf8");
  uninstall(dir, "claude", { backupDir }, statePath);
  assert.equal(
    readFileSync(join(backupDir, "CLAUDE.md"), "utf8"),
    preUninstall,
    "backup is byte-identical to the pre-uninstall file",
  );
  rmSync(dir, { recursive: true, force: true });
});

// --- item 4: an update keeps ownership of owned keys it stops shipping (carry),
// and the enterprise removal (removeOwned) takes out entries for blocked servers ---

const SERVERS = {
  recall: { command: "recall-mcp", args: [] },
  serena: { command: "uvx", args: ["serena"] },
};

function mcpPayload(dir: string, names: Array<keyof typeof SERVERS>, extra: Partial<Payload> = {}): Payload {
  const mcpServers: Record<string, unknown> = {};
  for (const n of names) mcpServers[n] = SERVERS[n];
  return {
    harness: "codex",
    scope: "project",
    root: dir,
    formatVersion: "0.0.0",
    tokenMap: {},
    artifacts: [
      {
        path: join(dir, ".mcp.json"),
        format: "json",
        json: { mcpServers },
        jsonKeyPaths: names.map((n) => `mcpServers.${n}`),
      },
    ],
    ...extra,
  };
}

function entryFor(statePath: string, path: string) {
  return readState(statePath).state.installs[0]!.artifacts.find((a) => a.path === path);
}

function readJson(path: string): { mcpServers?: Record<string, { command?: string }> } {
  return JSON.parse(readFileSync(path, "utf8"));
}

test("update keeps ownership of an owned key the new payload no longer carries", () => {
  const { dir, statePath } = tmp();
  const mcp = join(dir, ".mcp.json");
  install(mcpPayload(dir, ["recall", "serena"]), DATE, statePath);
  const r = install(mcpPayload(dir, ["recall"]), DATE, statePath);
  const e = entryFor(statePath, mcp)!;
  assert.deepEqual([...e.region.keyPaths!].sort(), ["mcpServers.recall", "mcpServers.serena"], "serena stays owned");
  assert.deepEqual(
    (e.region.recordedJson as { mcpServers: Record<string, unknown> }).mcpServers["serena"],
    SERVERS.serena,
    "its prior value is recorded",
  );
  assert.ok(
    r.notes.some((n) => n === `carried 1 owned key(s) no longer shipped in ${mcp}; uninstall still removes them: mcpServers.serena`),
    JSON.stringify(r.notes),
  );
  uninstall(dir, "codex", {}, statePath);
  assert.ok(!existsSync(mcp), "uninstall removes the carried key with the rest, and the created file goes");
  rmSync(dir, { recursive: true, force: true });
});

test("update does not carry a dropped key the user changed", () => {
  const { dir, statePath } = tmp();
  const mcp = join(dir, ".mcp.json");
  install(mcpPayload(dir, ["recall", "serena"]), DATE, statePath);
  const onDisk = readJson(mcp);
  onDisk.mcpServers!["serena"]!.command = "my-serena";
  writeFileSync(mcp, JSON.stringify(onDisk, null, 2) + "\n", "utf8");
  install(mcpPayload(dir, ["recall"]), DATE, statePath);
  assert.ok(!entryFor(statePath, mcp)!.region.keyPaths!.includes("mcpServers.serena"), "the user's value is not ours");
  uninstall(dir, "codex", {}, statePath);
  assert.equal(readJson(mcp).mcpServers!["serena"]!.command, "my-serena", "uninstall keeps the user's entry");
  rmSync(dir, { recursive: true, force: true });
});

test("a collision on an ancestor disowns a carried key", () => {
  const { dir, statePath } = tmp();
  const cfg = join(dir, "cfg.json");
  const p = (json: Record<string, unknown>, keyPaths: string[]): Payload => ({
    harness: "codex", scope: "project", root: dir, formatVersion: "0.0.0", tokenMap: {},
    artifacts: [{ path: cfg, format: "json", json, jsonKeyPaths: keyPaths }],
  });
  install(p({ a: { b: 1 } }, ["a.b"]), DATE, statePath);
  writeFileSync(cfg, JSON.stringify({ a: { b: 1, c: 2 } }), "utf8"); // the user adds a sibling under a
  install(p({ a: 5 }, ["a"]), DATE, statePath); // collides on a, the ancestor of the dropped a.b
  assert.deepEqual(entryFor(statePath, cfg)!.region.keyPaths, [], "a.b is disowned by the collision on a");
  rmSync(dir, { recursive: true, force: true });
});

test("a record without recordedJson carries nothing and says so", () => {
  const { dir, statePath } = tmp();
  const mcp = join(dir, ".mcp.json");
  install(mcpPayload(dir, ["recall", "serena"]), DATE, statePath);
  const aged = readState(statePath);
  for (const a of aged.state.installs[0]!.artifacts) delete a.region.recordedJson;
  writeState(aged.state, statePath);
  const r = install(mcpPayload(dir, ["recall"]), DATE, statePath);
  assert.ok(!entryFor(statePath, mcp)!.region.keyPaths!.includes("mcpServers.serena"), "nothing carried");
  assert.ok(
    r.notes.some((n) => n === `cannot carry owned keys from a record that predates recorded values (${mcp}); uninstall + install to repair`),
    JSON.stringify(r.notes),
  );
  rmSync(dir, { recursive: true, force: true });
});

test("the merge note never reports a negative disowned count", () => {
  const { dir, statePath } = tmp();
  install(mcpPayload(dir, ["recall", "serena"]), DATE, statePath);
  const r = install(mcpPayload(dir, ["recall"]), DATE, statePath);
  assert.ok(!r.notes.some((n) => /collided key/.test(n)), "no collided count at all: " + JSON.stringify(r.notes));
  rmSync(dir, { recursive: true, force: true });
});

type Removed = Array<{ path: string; key: string; outcome: string }>;

test("removeOwned deletes a listed key from a config still in the payload and keeps the rest", () => {
  const { dir, statePath } = tmp();
  const mcp = join(dir, ".mcp.json");
  install(mcpPayload(dir, ["recall", "serena"]), DATE, statePath);
  const r = install(
    mcpPayload(dir, ["recall"], { removeOwned: [{ path: mcp, keyPaths: ["mcpServers.serena"] }] } as Partial<Payload>),
    DATE,
    statePath,
  );
  assert.deepEqual(Object.keys(readJson(mcp).mcpServers!), ["recall"], "serena removed, recall kept");
  assert.deepEqual((r as { removed?: Removed }).removed, [{ path: mcp, key: "mcpServers.serena", outcome: "removed" }]);
  assert.deepEqual(entryFor(statePath, mcp)!.region.keyPaths, ["mcpServers.recall"]);
  assert.ok(!r.notes.some((n) => /^carried /.test(n)), "a key listed for removal is never carried: " + JSON.stringify(r.notes));
  rmSync(dir, { recursive: true, force: true });
});

test("removeOwned leaves a key the user changed, unowned, and reports it as left", () => {
  const { dir, statePath } = tmp();
  const mcp = join(dir, ".mcp.json");
  install(mcpPayload(dir, ["recall", "serena"]), DATE, statePath);
  const onDisk = readJson(mcp);
  onDisk.mcpServers!["serena"]!.command = "my-serena";
  writeFileSync(mcp, JSON.stringify(onDisk, null, 2) + "\n", "utf8");
  const r = install(
    mcpPayload(dir, ["recall"], { removeOwned: [{ path: mcp, keyPaths: ["mcpServers.serena"] }] } as Partial<Payload>),
    DATE,
    statePath,
  );
  assert.equal(readJson(mcp).mcpServers!["serena"]!.command, "my-serena", "the user's entry stays");
  assert.ok(!entryFor(statePath, mcp)!.region.keyPaths!.includes("mcpServers.serena"), "and is not owned");
  assert.deepEqual((r as { removed?: Removed }).removed, [{ path: mcp, key: "mcpServers.serena", outcome: "left" }]);
  rmSync(dir, { recursive: true, force: true });
});

test("removeOwned deletes a file it empties only when conduct created it", () => {
  // Created by conduct: the emptied file goes, with its record entry.
  const a = tmp();
  const mcpA = join(a.dir, ".mcp.json");
  install(mcpPayload(a.dir, ["serena"]), DATE, a.statePath);
  install(
    { ...mcpPayload(a.dir, []), artifacts: [], removeOwned: [{ path: mcpA, keyPaths: ["mcpServers.serena"] }] } as Payload,
    DATE,
    a.statePath,
  );
  assert.ok(!existsSync(mcpA), "the created file is gone");
  assert.equal(entryFor(a.statePath, mcpA), undefined, "and so is its entry");
  rmSync(a.dir, { recursive: true, force: true });

  // The user's own file: written back, never deleted.
  const b = tmp();
  const mcpB = join(b.dir, ".mcp.json");
  writeFileSync(mcpB, "{}\n", "utf8");
  install(mcpPayload(b.dir, ["serena"]), DATE, b.statePath);
  install(
    { ...mcpPayload(b.dir, []), artifacts: [], removeOwned: [{ path: mcpB, keyPaths: ["mcpServers.serena"] }] } as Payload,
    DATE,
    b.statePath,
  );
  assert.ok(existsSync(mcpB), "the user's file stays");
  assert.equal(readJson(mcpB).mcpServers, undefined, "without serena");
  rmSync(b.dir, { recursive: true, force: true });
});

test("removeOwned reports an absent key as `absent` and leaves an unparseable file alone", () => {
  // Both configs leave the payload, so their entries are the seeded ones.
  const { dir, statePath } = tmp();
  const mcp = join(dir, ".mcp.json");
  const other = join(dir, "other.json");
  const p = mcpPayload(dir, ["serena"]);
  p.artifacts.push({ ...p.artifacts[0]!, path: other });
  install(p, DATE, statePath);
  writeFileSync(mcp, '{"mcpServers": {}}\n', "utf8"); // the user removed serena by hand
  writeFileSync(other, "{,}", "utf8"); // the user broke this one
  const r = install(
    {
      ...mcpPayload(dir, []),
      artifacts: [],
      removeOwned: [
        { path: mcp, keyPaths: ["mcpServers.serena"] },
        { path: other, keyPaths: ["mcpServers.serena"] },
      ],
    } as Payload,
    DATE,
    statePath,
  );
  assert.deepEqual((r as { removed?: Removed }).removed, [
    { path: mcp, key: "mcpServers.serena", outcome: "absent" },
    { path: other, key: "mcpServers.serena", outcome: "unparseable" },
  ]);
  assert.deepEqual(entryFor(statePath, mcp)!.region.keyPaths, [], "an absent key leaves the record");
  assert.equal(readFileSync(other, "utf8"), "{,}", "the unparseable file is untouched");
  assert.deepEqual(entryFor(statePath, other)!.region.keyPaths, ["mcpServers.serena"], "and so is its entry");
  rmSync(dir, { recursive: true, force: true });
});

// ---------- F1 and F2: markdown round trips (the smoke test's F1 and F2) ----------

const STUB = "@./AGENTS.md\n";

// The one payload helper for every markdown test below. A test that targets a
// file other than CLAUDE.md passes its path as the fourth argument.
function mdPayload(
  dir: string,
  region: string = REGION,
  harness = "claude",
  path = join(dir, "CLAUDE.md"),
): Payload {
  return {
    harness,
    scope: "project",
    root: dir,
    formatVersion: "0.0.0",
    tokenMap: {},
    artifacts: [{ path, format: "markdown", markdownRegion: region }],
  };
}

// Make the record look like one from before separators were recorded. Read
// through a cast, so the red run fails on its assertion, not on a type.
function dropSeparator(statePath: string): void {
  const { state } = readState(statePath);
  for (const inst of state.installs) {
    for (const a of inst.artifacts) delete (a.region as { separator?: string }).separator;
  }
  writeState(state, statePath);
}

test("F1: an update with unchanged text leaves an owned markdown file byte-identical", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "AGENTS.md");
  const T = "# Rules\n\nVerify.\n";
  install(mdPayload(dir, T, "claude", p), DATE, statePath);
  const first = readFileSync(p, "utf8");
  const u1 = install(mdPayload(dir, T, "claude", p), DATE, statePath);
  assert.equal(readFileSync(p, "utf8"), first, "update 1");
  install(mdPayload(dir, T, "claude", p), DATE, statePath);
  assert.equal(readFileSync(p, "utf8"), first, "update 2");
  assert.ok(u1.notes.some((n) => /unchanged markdown region/.test(n)), JSON.stringify(u1.notes));
  rmSync(dir, { recursive: true, force: true });
});

test("F1: an update with new text replaces the region without growing the file", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "AGENTS.md");
  install(mdPayload(dir, "# Rules\n\nVerify.\n", "claude", p), DATE, statePath);
  install(mdPayload(dir, "# Rules\n\nVerify at runtime.\n", "claude", p), DATE, statePath);
  assert.equal(readFileSync(p, "utf8"), "# Rules\n\nVerify at runtime.\n");
  rmSync(dir, { recursive: true, force: true });
});

for (const [label, seed] of [
  ["one final newline", "# Mine\n\nMy notes.\n"],
  ["its own run of blank lines", "# Mine\n\n\n\nSpaced.\n"],
  ["no final newline", "# Mine, no final newline"],
  ["blank lines at the end", "# Mine\n\nEnds wide.\n\n\n"],
  ["CRLF line endings", "# Mine\r\nMy notes.\r\n"],
] as const) {
  test(`F2: uninstall restores a user's file byte for byte (${label})`, () => {
    const { dir, statePath } = tmp();
    const p = join(dir, "CLAUDE.md");
    writeFileSync(p, seed, "utf8");
    install(mdPayload(dir, STUB), DATE, statePath);
    const u = uninstall(dir, "claude", {}, statePath);
    assert.deepEqual(u.conflicts, []);
    assert.equal(readFileSync(p, "utf8"), seed);
    rmSync(dir, { recursive: true, force: true });
  });
}

test("F2: an update keeps the recorded separator, so uninstall still restores the file", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  const seed = "# Mine\n\nMy notes.\n";
  writeFileSync(p, seed, "utf8");
  install(mdPayload(dir, "## Rules\n\nOne.\n"), DATE, statePath);
  install(mdPayload(dir, "## Rules\n\nTwo.\n"), DATE, statePath);
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), seed);
  rmSync(dir, { recursive: true, force: true });
});

test("F2: a record from before separators still restores a file that ended in one newline", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  const seed = "# Mine\n\nMy notes.\n";
  writeFileSync(p, seed, "utf8");
  install(mdPayload(dir, STUB), DATE, statePath);
  writeFileSync(p, "# Mine\n\nMy notes.\n\n@./AGENTS.md\n", "utf8"); // the old insert's bytes
  dropSeparator(statePath);
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), seed);
  rmSync(dir, { recursive: true, force: true });
});

test("F2: a file F1 already grew, under a record from before separators, comes back as it was", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  const seed = "# Mine\n\nMy notes.\n";
  const R = "## Rules\n\nVerify.\n";
  writeFileSync(p, seed, "utf8");
  install(mdPayload(dir, R), DATE, statePath);
  // What ef878d1's install and two updates leave behind.
  writeFileSync(p, "# Mine\n\nMy notes.\n\n## Rules\n\nVerify.\n\n\n", "utf8");
  dropSeparator(statePath);
  install(mdPayload(dir, R), DATE, statePath); // one update on the fixed version
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), seed);
  rmSync(dir, { recursive: true, force: true });
});

test("F2: uninstall keeps the user's own newline when the user removed conduct's blank line", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, "A\n", "utf8");
  install(mdPayload(dir, "B\n"), DATE, statePath);
  writeFileSync(p, "A\nB\n", "utf8");
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), "A\n");
  rmSync(dir, { recursive: true, force: true });
});

test("F2: a CRLF file that ends in a blank line gets no extra line on insert", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, "A\r\n\r\n", "utf8");
  install(mdPayload(dir, "B\n"), DATE, statePath);
  assert.equal(readFileSync(p, "utf8"), "A\r\n\r\nB\n");
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), "A\r\n\r\n");
  rmSync(dir, { recursive: true, force: true });
});

test("F2: removing a region at the start of a file leaves no leading blank line", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  install(mdPayload(dir, "RA\n"), DATE, statePath);
  writeFileSync(p, "RA\n\nMy notes.\n", "utf8"); // the user appends below our region
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), "My notes.\n");
  rmSync(dir, { recursive: true, force: true });
});

test("F2: an LF install converted to CRLF afterwards leaves no lone carriage return", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, "# Mine\nMy notes.\n", "utf8");
  install(mdPayload(dir, STUB), DATE, statePath);
  writeFileSync(p, readFileSync(p, "utf8").replace(/\r?\n/g, "\r\n"), "utf8"); // as git autocrlf would
  uninstall(dir, "claude", {}, statePath);
  const after = readFileSync(p, "utf8");
  assert.ok(!/\r(?!\n)/.test(after), "no lone CR: " + JSON.stringify(after));
  assert.equal(after, "# Mine\r\nMy notes.\r\n");
  rmSync(dir, { recursive: true, force: true });
});

test("F2: a CRLF file with no final line break gets a CRLF separator", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, "A\r\nB", "utf8");
  install(mdPayload(dir, "C\n"), DATE, statePath);
  assert.equal(readFileSync(p, "utf8"), "A\r\nB\r\n\r\nC\n");
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), "A\r\nB");
  rmSync(dir, { recursive: true, force: true });
});

test("F2: a record from before separators keeps a CRLF file's line endings", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  const seed = "# Mine\r\nMy notes.\r\n";
  writeFileSync(p, seed, "utf8");
  install(mdPayload(dir, STUB), DATE, statePath);
  writeFileSync(p, "# Mine\r\nMy notes.\n\n@./AGENTS.md\n", "utf8"); // the old insert's bytes over a CRLF file
  dropSeparator(statePath);
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), seed);
  rmSync(dir, { recursive: true, force: true });
});

// ---------- F3: a config entry a collision made the user's (the smoke test's F3) ----------

function cfgPayload(
  dir: string,
  path: string,
  format: "json" | "toml",
  json: Record<string, unknown>,
  keyPaths: string[],
): Payload {
  return {
    harness: "claude",
    scope: "project",
    root: dir,
    formatVersion: "0.0.0",
    tokenMap: {},
    artifacts: [{ path, format, json, jsonKeyPaths: keyPaths }],
  };
}

const OURS = { mcpServers: { recall: { type: "stdio", command: "recall-mcp", args: [], env: {} } } };

test("F3: install never edits into the user's own server entry; both verbs leave the file byte-identical", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, ".mcp.json");
  const seed = JSON.stringify({ mcpServers: { recall: { command: "recall-mcp", args: ["--mine"] } } }, null, 4) + "\n";
  writeFileSync(p, seed, "utf8");
  const r = install(cfgPayload(dir, p, "json", OURS, ["mcpServers.recall"]), DATE, statePath);
  assert.equal(readFileSync(p, "utf8"), seed, "byte-identical after install");
  assert.deepEqual(r.collisions, ["mcpServers.recall.args"]);
  const about = r.notes.filter((n) => n.includes(".mcp.json"));
  assert.equal(about.length, 1, "one note for the file: " + JSON.stringify(r.notes));
  assert.match(about[0]!, /merged 0 json key\(s\), 1 collided key\(s\) stay the user's/);
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), seed, "byte-identical after uninstall");
  rmSync(dir, { recursive: true, force: true });
});

test("F3: the same in .codex/config.toml, with an inline table before plain keys", () => {
  const { dir, statePath } = tmp();
  mkdirSync(join(dir, ".codex"));
  const p = join(dir, ".codex", "config.toml");
  const seed = '# my config\n[mcp_servers.recall]\nenv = { A = "1" }\ncommand = "recall-mcp"\nargs = ["--mine"]\n';
  writeFileSync(p, seed, "utf8");
  const ours = { mcp_servers: { recall: { command: "recall-mcp", args: [], env: {}, startup_timeout_sec: 30 } } };
  install(cfgPayload(dir, p, "toml", ours, ["mcp_servers.recall"]), DATE, statePath);
  assert.equal(readFileSync(p, "utf8"), seed, "byte-identical after install, comment kept");
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), seed, "byte-identical after uninstall");
  rmSync(dir, { recursive: true, force: true });
});

test("F3: beside a server conduct adds, the user's colliding entry is put back unchanged (JSON)", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, ".mcp.json");
  const mine = { command: "recall-mcp", args: ["--mine"] };
  const seed = JSON.stringify({ mcpServers: { recall: mine } }, null, 4) + "\n";
  writeFileSync(p, seed, "utf8");
  const ours = { mcpServers: { ...OURS.mcpServers, serena: { command: "serena" } } };
  install(cfgPayload(dir, p, "json", ours, ["mcpServers.recall", "mcpServers.serena"]), DATE, statePath);
  const mid = JSON.parse(readFileSync(p, "utf8"));
  assert.deepEqual(mid.mcpServers.recall, mine, "the user's entry is untouched");
  assert.deepEqual(mid.mcpServers.serena, { command: "serena" }, "conduct's server is added");
  assert.deepEqual(readState(statePath).state.installs[0]!.artifacts[0]!.region.keyPaths, ["mcpServers.serena"]);
  uninstall(dir, "claude", {}, statePath);
  assert.deepEqual(JSON.parse(readFileSync(p, "utf8")), { mcpServers: { recall: mine } });
  rmSync(dir, { recursive: true, force: true });
});

test("F3: beside a server conduct adds, the user's colliding entry is put back unchanged (TOML, dates kept)", () => {
  const { dir, statePath } = tmp();
  mkdirSync(join(dir, ".codex"));
  const p = join(dir, ".codex", "config.toml");
  const seed = '[mcp_servers.recall]\ncommand = "recall-mcp"\nargs = ["--mine"]\nsince = 1979-05-27\nat = 07:32:00\n';
  writeFileSync(p, seed, "utf8");
  const ours = { mcp_servers: { recall: { command: "recall-mcp", args: [], env: {} }, serena: { command: "serena" } } };
  install(cfgPayload(dir, p, "toml", ours, ["mcp_servers.recall", "mcp_servers.serena"]), DATE, statePath);
  // Compare values, not text: smol-toml writes a local time back as
  // 07:32:00.000 on any re-serialization. Each date is normalized to its
  // constructor name and ISO string, so a TomlDate turned plain Date shows.
  const norm = (o: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(o).map(([k, v]) => [k, v instanceof Date ? v.constructor.name + ":" + v.toISOString() : v]),
    );
  const userEntry = (text: string) =>
    norm((parseToml(text) as { mcp_servers: { recall: Record<string, unknown> } }).mcp_servers.recall);
  const mid = readFileSync(p, "utf8");
  assert.deepEqual(userEntry(mid), userEntry(seed), "the user's entry is untouched, dates included: " + JSON.stringify(mid));
  assert.ok(mid.includes("[mcp_servers.serena]"), "conduct's server is added");
  uninstall(dir, "claude", {}, statePath);
  const after = readFileSync(p, "utf8");
  assert.ok(!after.includes("serena"), "conduct's server is removed");
  assert.deepEqual(userEntry(after), userEntry(seed));
  rmSync(dir, { recursive: true, force: true });
});

test("F3: an update with nothing new leaves a config file's bytes alone", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, ".mcp.json");
  install(cfgPayload(dir, p, "json", OURS, ["mcpServers.recall"]), DATE, statePath);
  const reformatted = JSON.stringify(JSON.parse(readFileSync(p, "utf8")), null, 4) + "\n"; // the user re-indents it
  writeFileSync(p, reformatted, "utf8");
  install(cfgPayload(dir, p, "json", OURS, ["mcpServers.recall"]), DATE, statePath);
  assert.equal(readFileSync(p, "utf8"), reformatted);
  rmSync(dir, { recursive: true, force: true });
});

test("guard: a server conduct wired is still repaired on update", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, ".mcp.json");
  install(cfgPayload(dir, p, "json", { mcpServers: { recall: { command: "old" } } }, ["mcpServers.recall"]), DATE, statePath);
  const r = install(
    cfgPayload(dir, p, "json", { mcpServers: { recall: { command: "new" } } }, ["mcpServers.recall"]),
    DATE,
    statePath,
  );
  assert.deepEqual(JSON.parse(readFileSync(p, "utf8")), { mcpServers: { recall: { command: "new" } } });
  assert.ok(r.notes.some((n) => /repaired 1 owned/.test(n)), JSON.stringify(r.notes));
  assert.deepEqual(readState(statePath).state.installs[0]!.artifacts[0]!.region.keyPaths, ["mcpServers.recall"]);
  uninstall(dir, "claude", {}, statePath);
  assert.ok(!existsSync(p), "uninstall deletes the file it created");
  rmSync(dir, { recursive: true, force: true });
});

// ---------- Task 1: the seeded memory index, and no write when nothing changed ----------

const SEED = "# Memory Index\n\nKeep entries short.\n\n## CONTINUE HERE\n`{{CONTINUE_HERE}}`\n\n## Sessions\n";
const SEED2 = "# Memory Index\n\nKeep entries to one line.\n\n## CONTINUE HERE\n`{{CONTINUE_HERE}}`\n\n## Sessions\n";

// The seed flag is set through a plain object, so the red run fails on its
// assertions rather than on a type the lifecycle does not have yet.
function seedPayload(dir: string, text: string = SEED, harness = "claude", seed = true): Payload {
  const art: Record<string, unknown> = {
    path: join(dir, "memory", "MEMORY.md"),
    format: "markdown",
    markdownRegion: text,
  };
  if (seed) art["seed"] = true;
  return {
    harness,
    scope: "project",
    root: dir,
    formatVersion: "0.0.0",
    tokenMap: {},
    artifacts: [art as unknown as Payload["artifacts"][number]],
  };
}

function seedEntry(statePath: string, dir: string, harness = "claude") {
  const inst = readState(statePath).state.installs.find((i) => i.harness === harness);
  return inst?.artifacts.find((a) => a.path === join(dir, "memory", "MEMORY.md")) as
    | (ReturnType<typeof entryFor> & { seed?: boolean })
    | undefined;
}

function editIndex(dir: string): string {
  const p = join(dir, "memory", "MEMORY.md");
  const edited = readFileSync(p, "utf8").replace("`{{CONTINUE_HERE}}`", "Working on the seed fix.");
  writeFileSync(p, edited, "utf8");
  return edited;
}

test("seed: an absent file is written and recorded as a seed with an empty separator", () => {
  const { dir, statePath } = tmp();
  const r = install(seedPayload(dir), DATE, statePath);
  assert.deepEqual(r.conflicts, []);
  assert.equal(readFileSync(join(dir, "memory", "MEMORY.md"), "utf8"), SEED.trimEnd() + "\n");
  const e = seedEntry(statePath, dir)!;
  assert.equal(e.seed, true, "recorded as a seed");
  assert.equal(e.created, true);
  assert.equal(e.region.separator, "");
  assert.ok(r.notes.some((n) => n.includes(`seeded ${join(dir, "memory", "MEMORY.md")}`)), JSON.stringify(r.notes));
  rmSync(dir, { recursive: true, force: true });
});

test("seed: an update leaves an edited seed alone, with a note and no conflict", () => {
  const { dir, statePath } = tmp();
  install(seedPayload(dir), DATE, statePath);
  const sha = seedEntry(statePath, dir)!.sha256;
  const edited = editIndex(dir);
  for (const n of [1, 2]) {
    const u = install(seedPayload(dir, SEED2), DATE, statePath);
    assert.deepEqual(u.conflicts, [], `update ${n}`);
    assert.equal(readFileSync(join(dir, "memory", "MEMORY.md"), "utf8"), edited, `update ${n} bytes`);
    assert.ok(u.notes.some((x) => /kept .*MEMORY\.md: it is yours now/.test(x)), JSON.stringify(u.notes));
    const e = seedEntry(statePath, dir)!;
    assert.equal(e.seed, true);
    assert.equal(e.standingConflict, undefined);
    assert.equal(e.sha256, sha, `update ${n} keeps the recorded sha256`);
  }
  rmSync(dir, { recursive: true, force: true });
});

test("seed: an update replaces an unedited seed with the new seed text", () => {
  const { dir, statePath } = tmp();
  install(seedPayload(dir), DATE, statePath);
  const u = install(seedPayload(dir, SEED2), DATE, statePath);
  assert.deepEqual(u.conflicts, []);
  assert.equal(readFileSync(join(dir, "memory", "MEMORY.md"), "utf8"), SEED2.trimEnd() + "\n");
  rmSync(dir, { recursive: true, force: true });
});

test("seed: an edited old non-seed index is kept, becomes a seed, its standing conflict clears", () => {
  const { dir, statePath } = tmp();
  install(seedPayload(dir, SEED, "claude", false), DATE, statePath); // the old rule index, conduct-created
  const edited = editIndex(dir);
  const old = install(seedPayload(dir, SEED2, "claude", false), DATE, statePath);
  assert.equal(old.conflicts.length, 1, "today's behavior: a conflict");
  assert.equal(seedEntry(statePath, dir)!.standingConflict, "install");
  const u = install(seedPayload(dir, SEED2), DATE, statePath);
  assert.deepEqual(u.conflicts, []);
  assert.equal(readFileSync(join(dir, "memory", "MEMORY.md"), "utf8"), edited);
  const e = seedEntry(statePath, dir)!;
  assert.equal(e.seed, true);
  assert.equal(e.standingConflict, undefined);
  rmSync(dir, { recursive: true, force: true });
});

for (const [label, change] of [
  ["converted to CRLF", (s: string) => s.replace(/\n/g, "\r\n")],
  ["a trailing space stripped", (s: string) => s.replace("short. \n", "short.\n")],
] as const) {
  test(`seed: a seed ${label} is kept as edited, on update and on uninstall`, () => {
    const { dir, statePath } = tmp();
    const seedText = SEED.replace("short.\n", "short. \n"); // a line with a trailing space
    install(seedPayload(dir, seedText), DATE, statePath);
    const p = join(dir, "memory", "MEMORY.md");
    const changed = change(readFileSync(p, "utf8"));
    writeFileSync(p, changed, "utf8");
    const u = install(seedPayload(dir, SEED2), DATE, statePath);
    assert.deepEqual(u.conflicts, [], "update: no conflict");
    assert.equal(readFileSync(p, "utf8"), changed, "update: bytes unchanged");
    const un = uninstall(dir, "claude", {}, statePath);
    assert.deepEqual(un.conflicts, [], "uninstall: no conflict");
    assert.equal(readFileSync(p, "utf8"), changed, "uninstall: bytes unchanged");
    assert.equal(readState(statePath).state.installs.length, 0, "no record retained");
    rmSync(dir, { recursive: true, force: true });
  });
}

test("seed: conduct's old index in the user's own file is taken out when found, kept when edited", () => {
  const USER = "# My memory\n\nmy notes\n";
  // Found: the region comes out, the user's file is as it was before conduct.
  {
    const { dir, statePath } = tmp();
    const p = join(dir, "memory", "MEMORY.md");
    mkdirSync(join(dir, "memory"), { recursive: true });
    writeFileSync(p, USER, "utf8");
    install(seedPayload(dir, SEED, "claude", false), DATE, statePath); // appended (created: false)
    assert.notEqual(readFileSync(p, "utf8"), USER);
    const u = install(seedPayload(dir, SEED2), DATE, statePath);
    assert.deepEqual(u.conflicts, []);
    assert.equal(readFileSync(p, "utf8"), USER, "found: taken out");
    assert.equal(seedEntry(statePath, dir), undefined, "found: entry dropped");
    assert.ok(u.notes.some((n) => /removed conduct's old rule index from your/.test(n)), JSON.stringify(u.notes));
    rmSync(dir, { recursive: true, force: true });
  }
  // Edited: the bytes stay, no conflict, the entry is dropped.
  {
    const { dir, statePath } = tmp();
    const p = join(dir, "memory", "MEMORY.md");
    mkdirSync(join(dir, "memory"), { recursive: true });
    writeFileSync(p, USER, "utf8");
    install(seedPayload(dir, SEED, "claude", false), DATE, statePath);
    const edited = editIndex(dir);
    const u = install(seedPayload(dir, SEED2), DATE, statePath);
    assert.deepEqual(u.conflicts, []);
    assert.equal(readFileSync(p, "utf8"), edited, "edited: kept");
    assert.equal(seedEntry(statePath, dir), undefined, "edited: entry dropped");
    assert.ok(u.notes.some((n) => /kept your .*MEMORY\.md as it is/.test(n)), JSON.stringify(u.notes));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("seed: a seed laid over a deleted file is recorded as created, and uninstall removes the file", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "memory", "MEMORY.md");
  mkdirSync(join(dir, "memory"), { recursive: true });
  writeFileSync(p, "# Mine\n", "utf8");
  install(seedPayload(dir, SEED, "claude", false), DATE, statePath); // prior entry: created false
  assert.equal(seedEntry(statePath, dir)!.created, false);
  rmSync(p);
  install(seedPayload(dir), DATE, statePath);
  const e = seedEntry(statePath, dir)!;
  assert.equal(e.created, true);
  assert.equal(e.seed, true);
  uninstall(dir, "claude", {}, statePath);
  assert.ok(!existsSync(p), "uninstall removes the file it laid");
  rmSync(dir, { recursive: true, force: true });
});

test("seed: a file the user already had is never appended to or owned", () => {
  for (const [label, USER, headingNote] of [
    ["no heading", "# My memory\n\nmine\n", true],
    ["with a heading", "# My memory\n\n## CONTINUE HERE\nmine\n", false],
  ] as const) {
    const { dir, statePath } = tmp();
    const p = join(dir, "memory", "MEMORY.md");
    mkdirSync(join(dir, "memory"), { recursive: true });
    writeFileSync(p, USER, "utf8");
    const r = install(seedPayload(dir), DATE, statePath);
    assert.deepEqual(r.conflicts, [], label);
    assert.equal(readFileSync(p, "utf8"), USER, `${label}: not appended to`);
    assert.equal(seedEntry(statePath, dir), undefined, `${label}: not owned`);
    const noted = r.notes.some((n) => /kept your .*MEMORY\.md; add a "## CONTINUE HERE" section/.test(n));
    assert.equal(noted, headingNote, `${label}: ${JSON.stringify(r.notes)}`);
    uninstall(dir, "claude", {}, statePath);
    assert.equal(readFileSync(p, "utf8"), USER, `${label}: uninstall leaves it`);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("seed: a second harness in the folder does not own the index", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "memory", "MEMORY.md");
  install(seedPayload(dir), DATE, statePath);
  const laid = readFileSync(p, "utf8");
  install(seedPayload(dir, SEED, "codex"), DATE, statePath);
  assert.equal(seedEntry(statePath, dir, "codex"), undefined, "codex does not own it");
  uninstall(dir, "codex", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), laid, "codex uninstall leaves it byte for byte");
  rmSync(dir, { recursive: true, force: true });
});

test("seed: uninstall removes an unedited seed and keeps an edited one without a conflict", () => {
  {
    const { dir, statePath } = tmp();
    install(seedPayload(dir), DATE, statePath);
    const un = uninstall(dir, "claude", {}, statePath);
    assert.deepEqual(un.conflicts, []);
    assert.ok(!existsSync(join(dir, "memory", "MEMORY.md")), "unedited: removed");
    rmSync(dir, { recursive: true, force: true });
  }
  {
    const { dir, statePath } = tmp();
    install(seedPayload(dir), DATE, statePath);
    const edited = editIndex(dir);
    const un = uninstall(dir, "claude", {}, statePath);
    assert.deepEqual(un.conflicts, [], "edited: no conflict");
    assert.equal(readFileSync(join(dir, "memory", "MEMORY.md"), "utf8"), edited, "edited: kept");
    assert.ok(un.notes.some((n) => /kept .*MEMORY\.md \(edited since install\)/.test(n)), JSON.stringify(un.notes));
    assert.equal(readState(statePath).state.installs.length, 0, "record removed");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an update with nothing new leaves the modified time alone", () => {
  const { dir, statePath } = tmp();
  install(payload(dir), DATE, statePath);
  const old = new Date("2000-01-01T00:00:00Z");
  for (const f of ["CLAUDE.md", ".mcp.json"]) utimesSync(join(dir, f), old, old);
  install(payload(dir), DATE, statePath);
  for (const f of ["CLAUDE.md", ".mcp.json"]) {
    assert.equal(statSync(join(dir, f)).mtime.getUTCFullYear(), 2000, f);
  }
  assert.ok(readState(statePath).state.installs[0]!.artifacts.every((a) => a.writtenAndVerified));
  rmSync(dir, { recursive: true, force: true });
});

test("seed: an old second harness's update never empties the index another harness or the user owns", () => {
  // Two harnesses installed under the old rules: claude created the index,
  // codex adopted the same text (created: false). Codex updating first must
  // leave the file alone; claude's update then replaces its unedited index.
  {
    const { dir, statePath } = tmp();
    const p = join(dir, "memory", "MEMORY.md");
    install(seedPayload(dir, SEED, "claude", false), DATE, statePath);
    install(seedPayload(dir, SEED, "codex", false), DATE, statePath);
    const laid = readFileSync(p, "utf8");
    const u = install(seedPayload(dir, SEED2, "codex"), DATE, statePath);
    assert.deepEqual(u.conflicts, []);
    assert.equal(readFileSync(p, "utf8"), laid, "codex's update leaves claude's index as it was");
    assert.equal(seedEntry(statePath, dir, "codex"), undefined, "codex drops its entry");
    install(seedPayload(dir, SEED2, "claude"), DATE, statePath);
    assert.equal(readFileSync(p, "utf8"), SEED2.trimEnd() + "\n", "claude's unedited index is replaced");
    rmSync(dir, { recursive: true, force: true });
  }
  // The user's own file that held exactly conduct's old index text.
  {
    const { dir, statePath } = tmp();
    const p = join(dir, "memory", "MEMORY.md");
    mkdirSync(join(dir, "memory"), { recursive: true });
    writeFileSync(p, SEED.trimEnd() + "\n", "utf8");
    install(seedPayload(dir, SEED, "claude", false), DATE, statePath); // adopted, created: false
    const before = readFileSync(p, "utf8");
    install(seedPayload(dir, SEED2), DATE, statePath);
    assert.equal(readFileSync(p, "utf8"), before, "never emptied");
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- Ownership model Task 1: write-ahead ledger entries (Decision 1) ----------

// A crash is a test hook that throws this sentinel. Each crash test first
// asserts the call threw it: a lifecycle that ignores the hook never throws.
const CRASH = new Error("simulated crash");

function crashed(run: () => unknown): boolean {
  try {
    run();
  } catch (e) {
    if (e === CRASH) return true;
    throw e;
  }
  return false;
}

const AFTER = { afterFileWrite: (): void => { throw CRASH; } };
const BEFORE = { beforeFileWrite: (): void => { throw CRASH; } };

// New record fields are read through a loose shape, so the red run fails on
// its assertions, not on a type the record does not have yet.
type Loose = Record<string, unknown>;
type LooseEntry = Loose & { path: string; region: Loose };

function looseRecord(statePath: string, harness?: string): (Loose & { artifacts: LooseEntry[] }) | undefined {
  const inst = readState(statePath).state.installs.find((i) => harness === undefined || i.harness === harness);
  return inst as unknown as (Loose & { artifacts: LooseEntry[] }) | undefined;
}

function pendingOf(statePath: string, harness?: string): unknown[] {
  return (looseRecord(statePath, harness)?.["pendingWrites"] as unknown[] | undefined) ?? [];
}

function entriesAt(statePath: string, path: string, harness?: string): LooseEntry[] {
  return (looseRecord(statePath, harness)?.artifacts ?? []).filter((a) => a.path === path);
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

test("pending: a crash after an insert's write resumes as conduct's write, with its separator", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, "A", "utf8");
  assert.equal(crashed(() => install(mdPayload(dir, STUB), DATE, statePath, AFTER)), true, "the crash hook threw");
  assert.equal(pendingOf(statePath).length, 1, "one pending write after the crash");
  assert.equal(entriesAt(statePath, p).length, 0, "no entry for the path yet");
  install(mdPayload(dir, STUB), DATE, statePath);
  const es = entriesAt(statePath, p);
  assert.equal(es.length, 1, "one entry");
  assert.equal(es[0]!.region["separator"], "\n\n", "the insert's separator is kept");
  assert.equal(pendingOf(statePath).length, 0, "no pending writes");
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), "A", "byte for byte");
  rmSync(dir, { recursive: true, force: true });
});

test("pending: a write that never landed is dropped, and the run starts fresh", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, "# Mine\n", "utf8");
  assert.equal(crashed(() => install(mdPayload(dir, STUB), DATE, statePath, BEFORE)), true, "the crash hook threw");
  assert.equal(readFileSync(p, "utf8"), "# Mine\n", "the file is unchanged");
  assert.equal(pendingOf(statePath).length, 1, "one pending write");
  install(mdPayload(dir, STUB), DATE, statePath);
  assert.equal(occurrences(readFileSync(p, "utf8"), "@./AGENTS.md"), 1, "the block occurs exactly once");
  assert.equal(entriesAt(statePath, p).length, 1, "one entry");
  assert.equal(pendingOf(statePath).length, 0, "no pending writes");
  rmSync(dir, { recursive: true, force: true });
});

test("pending: a landed write the user edited before the re-run is a standing conflict, never a second copy", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, "A", "utf8");
  assert.equal(crashed(() => install(mdPayload(dir), DATE, statePath, AFTER)), true, "the crash hook threw");
  const edited = readFileSync(p, "utf8").replace("Plan before code.", "Plan before code, my way.");
  writeFileSync(p, edited, "utf8");
  const r = install(mdPayload(dir), DATE, statePath);
  assert.deepEqual(r.conflicts, [p], "the path is a conflict");
  assert.equal(readFileSync(p, "utf8"), edited, "the re-run leaves the file alone");
  assert.equal(occurrences(readFileSync(p, "utf8"), "## Operating Rules"), 1, "no second copy");
  const e = entriesAt(statePath, p)[0]!;
  assert.equal(e.region["recordedText"], "", "the entry owns nothing");
  assert.equal(e["standingConflict"], "install");
  assert.equal(e["unconfirmed"], true);
  const note = r.notes.find((n) => /could not be confirmed/.test(n));
  assert.ok(note, JSON.stringify(r.notes));
  assert.ok(note!.includes('"keep"'), "the note names keep: " + note);
  // The keep value is the root-relative path as valid JSON, so it can be
  // pasted into the input as it stands.
  const keepJson = /"keep": (\[[^\]]*\])/.exec(note!)?.[1];
  assert.deepEqual(JSON.parse(keepJson ?? "null"), ["CLAUDE.md"], "the keep value parses: " + note);
  const conflictState = readFileSync(statePath, "utf8");

  // The keep branch: the user keeps the edited copy as theirs.
  install({ ...mdPayload(dir), keep: ["CLAUDE.md"] } as Payload, DATE, statePath);
  assert.equal(occurrences(readFileSync(p, "utf8"), "## Operating Rules"), 1, "still one copy");
  const k = entriesAt(statePath, p)[0]!;
  assert.equal(k["kept"], true);
  assert.equal(k["standingConflict"], undefined);
  assert.equal(k["unconfirmed"], undefined);
  install(mdPayload(dir), DATE, statePath);
  assert.equal(readFileSync(p, "utf8"), edited, "a later update adds nothing at the path");
  const u = uninstall(dir, "claude", {}, statePath);
  assert.deepEqual(u.conflicts, []);
  assert.equal(readFileSync(p, "utf8"), edited, "uninstall leaves the file byte for byte");

  // The delete branch, from the same state: the user deletes the edited block.
  writeFileSync(statePath, conflictState, "utf8");
  writeFileSync(p, "A", "utf8");
  install(mdPayload(dir), DATE, statePath);
  assert.equal(occurrences(readFileSync(p, "utf8"), REGION), 1, "conduct's block occurs once");
  const d = entriesAt(statePath, p)[0]!;
  assert.equal(d.region["recordedText"], REGION, "owned");
  assert.equal(d["standingConflict"], undefined);
  assert.equal(d["unconfirmed"], undefined);
  rmSync(dir, { recursive: true, force: true });
});

test("pending: a crash after a config merge resumes with the added keys owned", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, ".mcp.json");
  const pl = cfgPayload(dir, p, "json", OURS, ["mcpServers.recall"]);
  assert.equal(crashed(() => install(pl, DATE, statePath, AFTER)), true, "the crash hook threw");
  assert.equal(pendingOf(statePath).length, 1, "one pending write");
  install(pl, DATE, statePath);
  assert.deepEqual(entryFor(statePath, p)!.region.keyPaths, ["mcpServers.recall"]);
  uninstall(dir, "claude", {}, statePath);
  assert.ok(!existsSync(p), "uninstall deletes the file conduct created");
  rmSync(dir, { recursive: true, force: true });
});

test("pending: an interrupted uninstall finishes on re-run without a false conflict", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, "# Mine\n", "utf8");
  install(mdPayload(dir, STUB), DATE, statePath);
  assert.equal(crashed(() => uninstall(dir, "claude", {}, statePath, AFTER)), true, "the crash hook threw");
  const u = uninstall(dir, "claude", {}, statePath);
  assert.deepEqual(u.conflicts, [], JSON.stringify(u.notes));
  assert.equal(readState(statePath).state.installs.length, 0, "the record is gone");
  assert.equal(readFileSync(p, "utf8"), "# Mine\n");
  rmSync(dir, { recursive: true, force: true });
});

test("pending: an update's replace that crashed resumes with the new text recorded", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, "# Mine\n", "utf8");
  install(mdPayload(dir, "## R\n\nOne.\n"), DATE, statePath);
  assert.equal(
    crashed(() => install(mdPayload(dir, "## R\n\nTwo.\n"), DATE, statePath, AFTER)),
    true,
    "the crash hook threw",
  );
  install(mdPayload(dir, "## R\n\nTwo.\n"), DATE, statePath);
  assert.equal(entryFor(statePath, p)!.region.recordedText, "## R\n\nTwo.");
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), "# Mine\n");
  rmSync(dir, { recursive: true, force: true });
});

test("pending: a crash in the removal step resumes without stranding the removal", () => {
  const { dir, statePath } = tmp();
  const mcp = join(dir, ".mcp.json");
  install(mcpPayload(dir, ["serena"]), DATE, statePath);
  const upd = {
    ...mcpPayload(dir, []),
    artifacts: [],
    removeOwned: [{ path: mcp, keyPaths: ["mcpServers.serena"] }],
  } as Payload;
  assert.equal(crashed(() => install(upd, DATE, statePath, AFTER)), true, "the crash hook threw at the delete");
  install(upd, DATE, statePath);
  assert.ok(!existsSync(mcp), "the file is gone");
  const owned = (looseRecord(statePath)?.artifacts ?? []).flatMap((a) => (a.region["keyPaths"] as string[] | undefined) ?? []);
  assert.ok(!owned.includes("mcpServers.serena"), "no serena in the record");
  assert.equal(pendingOf(statePath).length, 0, "no pending writes");
  rmSync(dir, { recursive: true, force: true });
});

test("pending: a write that never landed, with a user edit before the re-run, is a conflict that owns nothing; resume inserts the block once", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, "# Mine\n", "utf8");
  assert.equal(crashed(() => install(mdPayload(dir, STUB), DATE, statePath, BEFORE)), true, "the crash hook threw");
  writeFileSync(p, "# Mine\nAdded line.\n", "utf8");
  const r = install(mdPayload(dir, STUB), DATE, statePath);
  const e = entriesAt(statePath, p)[0]!;
  assert.equal(e["standingConflict"], "install");
  assert.equal(e.region["recordedText"], "");
  assert.ok(r.notes.some((n) => /could not be confirmed/.test(n)), JSON.stringify(r.notes));
  install(mdPayload(dir, STUB), DATE, statePath);
  assert.equal(occurrences(readFileSync(p, "utf8"), "@./AGENTS.md"), 1, "the block is inserted once");
  const u = uninstall(dir, "claude", {}, statePath);
  assert.deepEqual(u.conflicts, []);
  assert.equal(readFileSync(p, "utf8"), "# Mine\nAdded line.\n", "the user's text, byte for byte");
  rmSync(dir, { recursive: true, force: true });
});

test("pending: another install's different block written during the crash window does not make this write landed", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "AGENTS.md");
  const codexBlock = "# Codex rules\n\nOne.\n";
  assert.equal(
    crashed(() => install(mdPayload(dir, codexBlock, "codex", p), DATE, statePath, BEFORE)),
    true,
    "the crash hook threw",
  );
  install(mdPayload(dir, "# Other rules\n\nTwo.\n", "antigravity", p), DATE, statePath);
  const before = readFileSync(p, "utf8");
  install(mdPayload(dir, codexBlock, "codex", p), DATE, statePath);
  const e = entriesAt(statePath, p, "codex");
  assert.equal(e.length, 1, "codex has an entry at the path");
  assert.equal(e[0]!.region["recordedText"], "", "it owns nothing");
  const u = uninstall(dir, "codex", {}, statePath);
  assert.deepEqual(u.conflicts, [], JSON.stringify(u.notes));
  assert.equal(readFileSync(p, "utf8"), before, "the other install's file is left alone");
  rmSync(dir, { recursive: true, force: true });
});

test("pending: a config write that never landed does not claim the entry the user added in the window", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, ".mcp.json");
  const pl = cfgPayload(dir, p, "json", OURS, ["mcpServers.recall"]);
  assert.equal(crashed(() => install(pl, DATE, statePath, BEFORE)), true, "the crash hook threw");
  assert.ok(!existsSync(p), "the write never landed");
  const mine = JSON.stringify({ mcpServers: { recall: { command: "recall-mcp", args: ["--mine"] } } }, null, 2) + "\n";
  writeFileSync(p, mine, "utf8");
  install(pl, DATE, statePath);
  assert.equal(readFileSync(p, "utf8"), mine, "the user's recall is kept");
  assert.deepEqual(entryFor(statePath, p)!.region.keyPaths, []);
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), mine, "the user's file, byte for byte");
  rmSync(dir, { recursive: true, force: true });
});

test("pending: a seed whose text is gone after a landed write is an edited index, not an unconfirmed conflict", () => {
  // The seed existed before the write (an update replacing an unedited seed),
  // so the write's preSha is not null.
  const { dir, statePath } = tmp();
  const p = join(dir, "memory", "MEMORY.md");
  install(seedPayload(dir), DATE, statePath);
  assert.equal(crashed(() => install(seedPayload(dir, SEED2), DATE, statePath, AFTER)), true, "the crash hook threw");
  const edited = editIndex(dir);
  const r = install(seedPayload(dir, SEED2), DATE, statePath);
  assert.deepEqual(r.conflicts, [], JSON.stringify(r.notes));
  assert.ok(r.notes.some((n) => /it is yours now/.test(n)), JSON.stringify(r.notes));
  const e = entriesAt(statePath, p)[0]!;
  assert.equal(e["seed"], true);
  assert.equal(e["unconfirmed"], undefined);
  assert.equal(e["standingConflict"], undefined);
  assert.equal(readFileSync(p, "utf8"), edited, "the edited index is left alone");
  const u = uninstall(dir, "claude", {}, statePath);
  assert.deepEqual(u.conflicts, []);
  assert.equal(readFileSync(p, "utf8"), edited, "uninstall keeps the edited index");
  rmSync(dir, { recursive: true, force: true });
});

test("pending: an update's replace that never landed, then a user edit outside the block, re-runs as a replace", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, "# Mine\n", "utf8");
  install(mdPayload(dir, "## R\n\nOne.\n"), DATE, statePath);
  assert.equal(
    crashed(() => install(mdPayload(dir, "## R\n\nTwo.\n"), DATE, statePath, BEFORE)),
    true,
    "the crash hook threw",
  );
  writeFileSync(p, readFileSync(p, "utf8") + "\nUser line.\n", "utf8");
  const r = install(mdPayload(dir, "## R\n\nTwo.\n"), DATE, statePath);
  assert.deepEqual(r.conflicts, [], JSON.stringify(r.notes));
  const after = readFileSync(p, "utf8");
  assert.equal(occurrences(after, "Two."), 1, "one Two. block: " + JSON.stringify(after));
  assert.equal(occurrences(after, "One."), 0, "no One.: " + JSON.stringify(after));
  const e = entriesAt(statePath, p)[0]!;
  assert.equal(e.region["recordedText"], "## R\n\nTwo.");
  assert.equal(e.region["separator"], "\n", "the first insert's separator is kept");
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), "# Mine\n\nUser line.\n");
  rmSync(dir, { recursive: true, force: true });
});

test("pending: a seed write into an absent file that never landed does not claim the file the user made", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "memory", "MEMORY.md");
  assert.equal(crashed(() => install(seedPayload(dir), DATE, statePath, BEFORE)), true, "the crash hook threw");
  mkdirSync(join(dir, "memory"), { recursive: true });
  const mine = "# My own index\n";
  writeFileSync(p, mine, "utf8");
  install(seedPayload(dir), DATE, statePath);
  const e = entriesAt(statePath, p)[0];
  assert.notEqual(e?.["created"], true, "never recorded as a file conduct created: " + JSON.stringify(e));
  install(seedPayload(dir), DATE, statePath);
  assert.equal(readFileSync(p, "utf8"), mine, "nothing added to the user's file");
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), mine, "the user's file, byte for byte");
  rmSync(dir, { recursive: true, force: true });
});

// ---------- Ownership model Task 2: content found in place stays the user's (Decisions 2 and 7) ----------

// 2.1's seed: the user's own text around a copy of conduct's block.
const MINE = "# Mine\n\n" + REGION + "\n\nMore of mine.\n";
const RECALL = { command: "recall", args: [] as string[] };

function mcpSeed(recall: Record<string, unknown>): string {
  return JSON.stringify({ mcpServers: { recall, mine: { command: "mine" } } }, null, 4) + "\n";
}

test("found: a block the user's file already holds stays theirs", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, MINE, "utf8");
  const r = install(mdPayload(dir), DATE, statePath);
  assert.equal(readFileSync(p, "utf8"), MINE, "install writes nothing");
  const e = entriesAt(statePath, p)[0];
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), MINE, "uninstall leaves the seed byte for byte");
  assert.equal(e?.["origin"], "found", JSON.stringify(e));
  assert.ok(r.notes.some((n) => /already hold conduct's text/.test(n)), JSON.stringify(r.notes));
  rmSync(dir, { recursive: true, force: true });
});

test("found: a file that is exactly conduct's block is kept at uninstall", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  const seed = REGION + "\n";
  writeFileSync(p, seed, "utf8");
  install(mdPayload(dir), DATE, statePath);
  uninstall(dir, "claude", {}, statePath);
  assert.ok(existsSync(p), "the file stays");
  assert.equal(readFileSync(p, "utf8"), seed);
  rmSync(dir, { recursive: true, force: true });
});

test("found: an identical MCP entry stays the user's", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, ".mcp.json");
  const seed = mcpSeed(RECALL);
  writeFileSync(p, seed, "utf8");
  const r = install(cfgPayload(dir, p, "json", { mcpServers: { recall: RECALL } }, ["mcpServers.recall"]), DATE, statePath);
  assert.equal(readFileSync(p, "utf8"), seed, "byte-identical after install");
  const e = entriesAt(statePath, p)[0]!;
  assert.deepEqual(e.region["keyPaths"], [], "owns nothing");
  assert.deepEqual(e.region["foundKeyPaths"], ["mcpServers.recall"]);
  assert.ok(r.notes.some((n) => /1 key\(s\) already in place stay the user's/.test(n)), JSON.stringify(r.notes));
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), seed, "byte-identical after uninstall");
  rmSync(dir, { recursive: true, force: true });
});

test("found: a partial entry is never completed or deleted", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, ".mcp.json");
  const seed = mcpSeed({ command: "recall" });
  writeFileSync(p, seed, "utf8");
  install(cfgPayload(dir, p, "json", { mcpServers: { recall: RECALL } }, ["mcpServers.recall"]), DATE, statePath);
  assert.equal(readFileSync(p, "utf8"), seed, "byte-identical after install");
  assert.deepEqual(entriesAt(statePath, p)[0]!.region["keyPaths"], [], "owns nothing");
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), seed, "byte-identical after uninstall");
  rmSync(dir, { recursive: true, force: true });
});

test("found: a leaf the user already set stays after uninstall", () => {
  const { dir, statePath } = tmp();
  mkdirSync(join(dir, ".claude"));
  const p = join(dir, ".claude", "settings.json");
  writeFileSync(p, JSON.stringify({ env: { DISABLE_TELEMETRY: "1" } }, null, 2) + "\n", "utf8");
  install(
    cfgPayload(dir, p, "json", { env: { DISABLE_TELEMETRY: "1", X: "1" } }, ["env.DISABLE_TELEMETRY", "env.X"]),
    DATE,
    statePath,
  );
  assert.deepEqual(JSON.parse(readFileSync(p, "utf8")), { env: { DISABLE_TELEMETRY: "1", X: "1" } });
  uninstall(dir, "claude", {}, statePath);
  assert.deepEqual(JSON.parse(readFileSync(p, "utf8")), { env: { DISABLE_TELEMETRY: "1" } }, "only env.X goes");
  rmSync(dir, { recursive: true, force: true });
});

test("found: once the user removes the block, an update writes and owns conduct's block", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, MINE, "utf8");
  install(mdPayload(dir), DATE, statePath);
  const userText = "# Mine\n\nMore of mine.\n";
  writeFileSync(p, userText, "utf8"); // the user deletes the block
  const u = install(mdPayload(dir), DATE, statePath);
  assert.ok(u.notes.some((n) => /inserted markdown region/.test(n)), JSON.stringify(u.notes));
  assert.equal(entriesAt(statePath, p)[0]?.["origin"], "written");
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), userText, "the user's text as it was before the update");
  rmSync(dir, { recursive: true, force: true });
});

test("found: a payload change adds conduct's new block and leaves the user's old copy", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, MINE, "utf8");
  install(mdPayload(dir), DATE, statePath);
  const next = REGION + "\n\nMore.";
  const u = install(mdPayload(dir, next), DATE, statePath);
  const after = readFileSync(p, "utf8");
  assert.ok(after.includes(MINE), "the user's copy stays: " + JSON.stringify(after));
  assert.ok(after.includes(next), "conduct's new block is added: " + JSON.stringify(after));
  const copyNotes = u.notes.filter((n) => n.startsWith("found: ") && n.includes("hold your copy of conduct's earlier text"));
  assert.deepEqual(
    copyNotes,
    [
      `found: 1 file(s) hold your copy of conduct's earlier text (${p}); it stays yours, and conduct added its current text beside it. Delete your copy if you no longer want it.`,
    ],
    JSON.stringify(u.notes),
  );
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), MINE);
  rmSync(dir, { recursive: true, force: true });
});

test("guard: a block conduct inserted is still removed at uninstall", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, "CLAUDE.md");
  writeFileSync(p, "# Mine\n", "utf8");
  install(mdPayload(dir), DATE, statePath);
  assert.ok(readFileSync(p, "utf8").includes(REGION), "inserted");
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(p, "utf8"), "# Mine\n");
  rmSync(dir, { recursive: true, force: true });
});

test("found: a user's identical entry with its keys in another order is found, not put back", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, ".mcp.json");
  const seed = mcpSeed({ args: [], command: "recall" });
  writeFileSync(p, seed, "utf8");
  install(cfgPayload(dir, p, "json", { mcpServers: { recall: RECALL } }, ["mcpServers.recall"]), DATE, statePath);
  assert.deepEqual(entriesAt(statePath, p)[0]!.region["foundKeyPaths"], ["mcpServers.recall"]);
  assert.equal(readFileSync(p, "utf8"), seed);
  rmSync(dir, { recursive: true, force: true });
});

test("found: a payload change never rewrites a found value", () => {
  const { dir, statePath } = tmp();
  const p = join(dir, ".mcp.json");
  const seed = mcpSeed(RECALL);
  writeFileSync(p, seed, "utf8");
  install(cfgPayload(dir, p, "json", { mcpServers: { recall: RECALL } }, ["mcpServers.recall"]), DATE, statePath);
  install(
    cfgPayload(dir, p, "json", { mcpServers: { recall: { command: "recall", args: ["--new"] } } }, ["mcpServers.recall"]),
    DATE,
    statePath,
  );
  assert.deepEqual(JSON.parse(readFileSync(p, "utf8")).mcpServers.recall, RECALL, "the user's entry is unchanged");
  assert.equal(readFileSync(p, "utf8"), seed, "byte-identical");
  const e = entriesAt(statePath, p)[0]!;
  assert.ok(!((e.region["keyPaths"] as string[] | undefined) ?? []).includes("mcpServers.recall"), "not owned");
  assert.ok(!((e.region["foundKeyPaths"] as string[] | undefined) ?? []).includes("mcpServers.recall"), "not found");
  rmSync(dir, { recursive: true, force: true });
});

// ---------- Ownership model Task 3: element-level ownership of array values ----------

const WEB_RULES = ["WebFetch", "WebSearch"];

function settingsAt(dir: string): string {
  return join(dir, ".claude", "settings.json");
}

// One settings artifact. jsonElementPaths rides a cast, so a run before the
// field exists fails on its assertions, not on a type.
function elPayload(
  dir: string,
  json: Record<string, unknown>,
  elementPaths: string[] | undefined,
  keyPaths: string[] = [],
): Payload {
  const art = {
    path: settingsAt(dir),
    format: "json",
    json,
    jsonKeyPaths: keyPaths,
    ...(elementPaths ? { jsonElementPaths: elementPaths } : {}),
  } as Payload["artifacts"][number];
  return { harness: "claude", scope: "project", root: dir, formatVersion: "0.0.0", tokenMap: {}, artifacts: [art] };
}

function emptyPayload(dir: string): Payload {
  return { harness: "claude", scope: "project", root: dir, formatVersion: "0.0.0", tokenMap: {}, artifacts: [] };
}

function seedJson(path: string, obj: unknown): string {
  const text = JSON.stringify(obj, null, 2) + "\n";
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text, "utf8");
  return text;
}

function readSettings(dir: string): { permissions?: Record<string, unknown> } & Record<string, unknown> {
  return JSON.parse(readFileSync(settingsAt(dir), "utf8"));
}

type Outcome = { file: string; path: string; added: unknown[]; dropped: unknown[]; found: unknown[]; userRemoved: unknown[]; collision: boolean };

function outcomes(r: unknown): Outcome[] {
  return ((r as Loose)["elements"] as Outcome[] | undefined) ?? [];
}

function elementsOf(statePath: string, dir: string): Array<{ path: string; values: unknown[]; declined: unknown[]; createdArray: boolean }> {
  const e = entriesAt(statePath, settingsAt(dir))[0];
  return (e?.region["elements"] as Array<{ path: string; values: unknown[]; declined: unknown[]; createdArray: boolean }> | undefined) ?? [];
}

test("elements: a user's permissions.ask comes back byte for byte, through uninstall's early exit", () => {
  const { dir, statePath } = tmp();
  const seed = seedJson(settingsAt(dir), { permissions: { ask: ["Bash(rm:*)"] } });
  install(elPayload(dir, { permissions: { ask: WEB_RULES } }, ["permissions.ask"]), DATE, statePath);
  assert.deepEqual(readSettings(dir).permissions?.["ask"], ["Bash(rm:*)", "WebFetch", "WebSearch"]);
  const u = uninstall(dir, "claude", {}, statePath);
  assert.equal(u.conflicts.length, 0, JSON.stringify(u.notes));
  assert.equal(readFileSync(settingsAt(dir), "utf8"), seed, "the seed byte for byte");
  rmSync(dir, { recursive: true, force: true });
});

test("elements: a rule the user adds beside conduct's survives uninstall without a conflict", () => {
  const { dir, statePath } = tmp();
  install(elPayload(dir, { permissions: { ask: WEB_RULES } }, ["permissions.ask"], ["permissions.ask"]), DATE, statePath);
  const cfg = readSettings(dir);
  (cfg.permissions!["ask"] as string[]).push("Bash(git push:*)");
  writeFileSync(settingsAt(dir), JSON.stringify(cfg, null, 2) + "\n", "utf8");
  const u = uninstall(dir, "claude", {}, statePath);
  assert.deepEqual(u.conflicts, [], JSON.stringify(u.notes));
  assert.deepEqual(readSettings(dir), { permissions: { ask: ["Bash(git push:*)"] } });
  rmSync(dir, { recursive: true, force: true });
});

test("elements: an update converts a whole-array record the user changed, and uninstall keeps the user's rule", () => {
  const { dir, statePath } = tmp();
  install(elPayload(dir, { permissions: { ask: WEB_RULES } }, undefined, ["permissions.ask"]), DATE, statePath);
  const cfg = readSettings(dir);
  (cfg.permissions!["ask"] as string[]).push("Bash(git push:*)");
  writeFileSync(settingsAt(dir), JSON.stringify(cfg, null, 2) + "\n", "utf8");
  install(elPayload(dir, { permissions: { ask: WEB_RULES } }, ["permissions.ask"]), DATE, statePath);
  const u = uninstall(dir, "claude", {}, statePath);
  assert.deepEqual(u.conflicts, [], JSON.stringify(u.notes));
  assert.deepEqual(readSettings(dir), { permissions: { ask: ["Bash(git push:*)"] } });
  rmSync(dir, { recursive: true, force: true });
});

test("elements: an update with no user change converts a whole-array record, and a rule added afterwards survives uninstall", () => {
  const { dir, statePath } = tmp();
  install(elPayload(dir, { permissions: { ask: WEB_RULES } }, undefined, ["permissions.ask"]), DATE, statePath);
  const up = install(elPayload(dir, { permissions: { ask: WEB_RULES } }, ["permissions.ask"]), DATE, statePath);
  assert.ok(!up.notes.some((n) => /^carried /.test(n) && n.includes("permissions.ask")), JSON.stringify(up.notes));
  const e = entriesAt(statePath, settingsAt(dir))[0]!;
  assert.ok(!((e.region["keyPaths"] as string[] | undefined) ?? []).includes("permissions.ask"), JSON.stringify(e.region));
  const cfg = readSettings(dir);
  (cfg.permissions!["ask"] as string[]).push("Bash(git push:*)");
  writeFileSync(settingsAt(dir), JSON.stringify(cfg, null, 2) + "\n", "utf8");
  const u = uninstall(dir, "claude", {}, statePath);
  assert.deepEqual(u.conflicts, [], JSON.stringify(u.notes));
  assert.deepEqual(readSettings(dir), { permissions: { ask: ["Bash(git push:*)"] } });
  rmSync(dir, { recursive: true, force: true });
});

test("elements: a rule the user deleted stays deleted through two updates, and the run reports it", () => {
  const { dir, statePath } = tmp();
  const p = elPayload(dir, { permissions: { ask: WEB_RULES } }, ["permissions.ask"]);
  install(p, DATE, statePath);
  writeFileSync(settingsAt(dir), JSON.stringify({ permissions: { ask: ["WebFetch"] } }, null, 2) + "\n", "utf8");
  const u1 = install(p, DATE, statePath);
  assert.deepEqual(outcomes(u1)[0]?.userRemoved, ["WebSearch"], JSON.stringify(outcomes(u1)));
  assert.ok(u1.notes.some((n) => /will not add them back/.test(n)), JSON.stringify(u1.notes));
  assert.deepEqual(readSettings(dir).permissions?.["ask"], ["WebFetch"]);
  const u2 = install(p, DATE, statePath);
  assert.deepEqual(readSettings(dir).permissions?.["ask"], ["WebFetch"], "still absent after the second update");
  assert.deepEqual(outcomes(u2)[0]?.userRemoved, [], "reported once");
  rmSync(dir, { recursive: true, force: true });
});

test("elements: an update releases an element path the artifact no longer carries", () => {
  const { dir, statePath } = tmp();
  seedJson(settingsAt(dir), { permissions: { deny: ["Mine"] } });
  install(
    elPayload(dir, { permissions: { ask: ["A"], deny: ["D"] } }, ["permissions.ask", "permissions.deny"]),
    DATE,
    statePath,
  );
  assert.deepEqual(readSettings(dir).permissions?.["deny"], ["Mine", "D"]);
  const up = install(elPayload(dir, { permissions: { ask: ["A"] } }, ["permissions.ask"]), DATE, statePath);
  assert.deepEqual(readSettings(dir).permissions, { deny: ["Mine"], ask: ["A"] }, "conduct's deny rule goes, the user's stays");
  assert.ok(
    up.notes.some((n) => n === `${settingsAt(dir)}: removed conduct's 1 rule(s) from permissions.deny (no longer selected)`),
    JSON.stringify(up.notes),
  );
  rmSync(dir, { recursive: true, force: true });
});

test("elements: an update releases the element paths of a settings file that left the payload, and deletes the file conduct created once empty", () => {
  const { dir, statePath } = tmp();
  install(elPayload(dir, { permissions: { ask: WEB_RULES } }, ["permissions.ask"]), DATE, statePath);
  assert.ok(existsSync(settingsAt(dir)));
  const up = install(emptyPayload(dir), DATE, statePath);
  assert.ok(!existsSync(settingsAt(dir)), "the file conduct created is gone: " + JSON.stringify(up.notes));
  assert.deepEqual(entriesAt(statePath, settingsAt(dir)), [], "its entry leaves the record");
  rmSync(dir, { recursive: true, force: true });
});

test("elements: uninstall keeps a key the user added inside a parent conduct created", () => {
  const { dir, statePath } = tmp();
  install(elPayload(dir, { permissions: { ask: WEB_RULES } }, ["permissions.ask"]), DATE, statePath);
  assert.deepEqual(entriesAt(statePath, settingsAt(dir))[0]?.region["createdParents"], ["permissions"]);
  const cfg = readSettings(dir);
  cfg.permissions!["defaultMode"] = "plan";
  writeFileSync(settingsAt(dir), JSON.stringify(cfg, null, 2) + "\n", "utf8");
  uninstall(dir, "claude", {}, statePath);
  assert.deepEqual(readSettings(dir), { permissions: { defaultMode: "plan" } });
  rmSync(dir, { recursive: true, force: true });

  const b = tmp();
  install(elPayload(b.dir, { permissions: { ask: WEB_RULES } }, ["permissions.ask"]), DATE, b.statePath);
  uninstall(b.dir, "claude", {}, b.statePath);
  assert.ok(!existsSync(settingsAt(b.dir)), "with no addition, the file is deleted");
  rmSync(b.dir, { recursive: true, force: true });
});

test("elements: a path that is not a list gets an outcome with collision, and a note", () => {
  for (const seedObj of [{ permissions: { ask: "WebFetch" } }, { permissions: "x" }]) {
    const { dir, statePath } = tmp();
    const seed = seedJson(settingsAt(dir), seedObj);
    const r = install(elPayload(dir, { permissions: { ask: WEB_RULES } }, ["permissions.ask"]), DATE, statePath);
    assert.equal(readFileSync(settingsAt(dir), "utf8"), seed, "byte-identical");
    const o = outcomes(r).find((x) => x.path === "permissions.ask");
    assert.equal(o?.collision, true, JSON.stringify(outcomes(r)));
    assert.deepEqual(o?.added, []);
    assert.ok(!elementsOf(statePath, dir).some((x) => x.path === "permissions.ask"), "nothing owned");
    assert.equal(entriesAt(statePath, settingsAt(dir))[0]?.region["createdParents"], undefined, "no created parents");
    assert.ok(
      r.notes.some((n) => /permissions\.ask is not a list; conduct added none of its 2 rule\(s\) there/.test(n)),
      JSON.stringify(r.notes),
    );
    rmSync(dir, { recursive: true, force: true });
  }
});

test("elements: an update that drops rules on a path that stays removes them, with the no-longer-selected note", () => {
  const { dir, statePath } = tmp();
  install(elPayload(dir, { permissions: { ask: ["A", "B"] } }, ["permissions.ask"]), DATE, statePath);
  const up = install(elPayload(dir, { permissions: { ask: ["A"] } }, ["permissions.ask"]), DATE, statePath);
  assert.deepEqual(readSettings(dir).permissions?.["ask"], ["A"]);
  assert.deepEqual(outcomes(up)[0]?.dropped, ["B"], JSON.stringify(outcomes(up)));
  assert.ok(
    up.notes.some((n) => /removed conduct's 1 rule\(s\) from permissions\.ask \(no longer selected\)/.test(n)),
    JSON.stringify(up.notes),
  );
  rmSync(dir, { recursive: true, force: true });
});

test("elements: a declined rule that is deselected and selected again is added back", () => {
  const { dir, statePath } = tmp();
  const both = elPayload(dir, { permissions: { ask: ["A", "B"] } }, ["permissions.ask"]);
  const onlyA = elPayload(dir, { permissions: { ask: ["A"] } }, ["permissions.ask"]);
  install(both, DATE, statePath);
  writeFileSync(settingsAt(dir), JSON.stringify({ permissions: { ask: ["A"] } }, null, 2) + "\n", "utf8");
  install(both, DATE, statePath);
  assert.deepEqual(elementsOf(statePath, dir)[0]?.declined, ["B"], "declined");
  install(onlyA, DATE, statePath);
  assert.deepEqual(elementsOf(statePath, dir)[0]?.declined, [], "B leaves declined");
  install(both, DATE, statePath);
  assert.deepEqual(readSettings(dir).permissions?.["ask"], ["A", "B"], "B is added back");
  assert.deepEqual(elementsOf(statePath, dir)[0]?.values, ["A", "B"], "and owned");
  rmSync(dir, { recursive: true, force: true });
});

const ASK_DENY = { permissions: { ask: ["A"], deny: ["D"] } };

test("elements: two paths created together share one recorded parent, and uninstall deletes the file", () => {
  const { dir, statePath } = tmp();
  install(elPayload(dir, ASK_DENY, ["permissions.ask", "permissions.deny"]), DATE, statePath);
  assert.deepEqual(entriesAt(statePath, settingsAt(dir))[0]?.region["createdParents"], ["permissions"]);
  uninstall(dir, "claude", {}, statePath);
  assert.ok(!existsSync(settingsAt(dir)), "no {\"permissions\": {}} left");
  rmSync(dir, { recursive: true, force: true });
});

test("elements: releasing one path, then the other, deletes the file", () => {
  const { dir, statePath } = tmp();
  install(elPayload(dir, ASK_DENY, ["permissions.ask", "permissions.deny"]), DATE, statePath);
  install(elPayload(dir, { permissions: { deny: ["D"] } }, ["permissions.deny"]), DATE, statePath);
  assert.deepEqual(readSettings(dir), { permissions: { deny: ["D"] } }, "ask released, deny stays");
  assert.deepEqual(entriesAt(statePath, settingsAt(dir))[0]?.region["createdParents"], ["permissions"]);
  install(emptyPayload(dir), DATE, statePath);
  assert.ok(!existsSync(settingsAt(dir)), "the file is deleted");
  rmSync(dir, { recursive: true, force: true });
});

test("elements: a user's own permissions object is kept when conduct's lists go", () => {
  const { dir, statePath } = tmp();
  const seed = seedJson(settingsAt(dir), { permissions: {} });
  install(elPayload(dir, ASK_DENY, ["permissions.ask", "permissions.deny"]), DATE, statePath);
  assert.equal(entriesAt(statePath, settingsAt(dir))[0]?.region["createdParents"], undefined, "never set");
  uninstall(dir, "claude", {}, statePath);
  assert.equal(readFileSync(settingsAt(dir), "utf8"), seed, "the seed byte for byte");
  rmSync(dir, { recursive: true, force: true });
});

// ---------- Task 3 fix pass (controller rulings) ----------

test("elements: a landed element-only write the user then edited elsewhere resumes as conduct's", () => {
  const { dir, statePath } = tmp();
  seedJson(settingsAt(dir), { permissions: { ask: ["Mine"] } });
  const p = elPayload(dir, { permissions: { ask: WEB_RULES } }, ["permissions.ask"]);
  assert.equal(crashed(() => install(p, DATE, statePath, AFTER)), true, "the crash hook threw");
  const cfg = readSettings(dir);
  cfg["model"] = "mine"; // an unrelated key the user adds before the re-run
  writeFileSync(settingsAt(dir), JSON.stringify(cfg, null, 2) + "\n", "utf8");
  install(p, DATE, statePath);
  assert.deepEqual(elementsOf(statePath, dir)[0]?.values, WEB_RULES, JSON.stringify(elementsOf(statePath, dir)));
  const u = uninstall(dir, "claude", {}, statePath);
  assert.deepEqual(u.conflicts, [], JSON.stringify(u.notes));
  assert.deepEqual(readSettings(dir), { permissions: { ask: ["Mine"] }, model: "mine" });
  rmSync(dir, { recursive: true, force: true });
});

test("elements: a deleted array comes back owned; a rule deleted from it stays out", () => {
  const { dir, statePath } = tmp();
  const p = elPayload(dir, { permissions: { ask: ["A", "B"] } }, ["permissions.ask"]);
  install(p, DATE, statePath);
  writeFileSync(settingsAt(dir), JSON.stringify({ permissions: {} }, null, 2) + "\n", "utf8");
  install(p, DATE, statePath);
  assert.deepEqual(readSettings(dir).permissions?.["ask"], ["A", "B"], "A and B are back");
  assert.deepEqual(elementsOf(statePath, dir)[0]?.values, ["A", "B"], "and owned");
  writeFileSync(settingsAt(dir), JSON.stringify({ permissions: { ask: ["A"] } }, null, 2) + "\n", "utf8");
  install(p, DATE, statePath);
  assert.deepEqual(readSettings(dir).permissions?.["ask"], ["A"], "B stays out");
  assert.deepEqual(elementsOf(statePath, dir)[0]?.declined, ["B"], "declined");
  rmSync(dir, { recursive: true, force: true });
});

test("elements: a release that removes no rule writes no note", () => {
  const { dir, statePath } = tmp();
  seedJson(settingsAt(dir), { permissions: { deny: ["Mine"] } });
  install(elPayload(dir, { permissions: { ask: ["A"], deny: ["D"] } }, ["permissions.ask", "permissions.deny"]), DATE, statePath);
  writeFileSync(settingsAt(dir), JSON.stringify({ permissions: { deny: ["Mine"], ask: ["A"] } }, null, 2) + "\n", "utf8");
  install(elPayload(dir, { permissions: { ask: ["A"], deny: ["D"] } }, ["permissions.ask", "permissions.deny"]), DATE, statePath);
  const up = install(elPayload(dir, { permissions: { ask: ["A"] } }, ["permissions.ask"]), DATE, statePath);
  assert.ok(!up.notes.some((n) => /removed conduct's 0 rule\(s\)/.test(n)), JSON.stringify(up.notes));
  assert.ok(outcomes(up).some((o) => o.path === "permissions.deny"), "the release still has an outcome");
  rmSync(dir, { recursive: true, force: true });
});
