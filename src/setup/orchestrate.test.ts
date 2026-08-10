// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Orchestrator integration tests. Run: node --experimental-strip-types --test src/setup/orchestrate.test.ts
// These exercise the WHOLE composed pipeline against the real package (.rulesync +
// payload + scaffold), with the generator forced to its owned fallback (no network),
// into a temp destination with an isolated state path.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runSetup, runVerb } from "./orchestrate.ts";
import { readState, writeState } from "../lifecycle/install-state.ts";
import { statSync } from "node:fs";
import { createHash } from "node:crypto";
import { exitCodeFor } from "../cli-exit-code.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FAIL_RUNNER = "cp-no-such-runner-xyz"; // forces the owned fallback (deterministic, offline)

const TOKENS: Record<string, string> = {
  USER_NAME: "Example",
  ROLE_BACKGROUND: "full-stack developer",
  USER_FOCUS: "building things",
  NEUROTYPE: "neutral",
  OS: "linux",
  SHELL: "bash",
  WORKSPACE_ROOT: "/home/example/ws",
  MEMORY_PATH: "/home/example/ws/memory",
  TASK_TRACKER: "beads",
  REFERENCE_FILES: "none",
  COMMIT_ATTRIBUTION: "single-author, no AI co-author trailer",
  SCREENSHOT_PATH: "/tmp/shots",
  DETECTED_TOOLING: "recall, beads",
};

function destDir(): string {
  return mkdtempSync(join(tmpdir(), "cp-dest-"));
}

test("runSetup composes the pipeline, substitutes tokens, lays corpus+scaffold, gate passes", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const report = runSetup({
    root: dest,
    scope: "project",
    harness: "claude",
    tokenMap: TOKENS,
    tiers: ["core"],
    acceptedTools: [],
    committedAt: "2026-06-16",
    packageRoot: REPO,
    statePath,
    emitRunner: FAIL_RUNNER,
  });

  assert.ok(report.op?.record?.commitPoint, "install committed");
  assert.equal(report.usedFallback, true, "used the owned fallback");
  assert.ok(existsSync(join(dest, "AGENTS.md")), "rules floor written to destination");
  assert.ok(existsSync(join(dest, "memory", "MEMORY.md")), "corpus index laid");
  assert.ok(existsSync(join(dest, "memory", "feedback_plan-before-code.md")), "corpus rule laid");
  assert.ok(existsSync(join(dest, "memory", "sessions")), "scaffold sessions laid");

  const mem = readFileSync(join(dest, "memory", "MEMORY.md"), "utf8");
  assert.ok(!mem.includes("{{USER_NAME}}"), "tokens substituted in the corpus");
  assert.ok(mem.includes("Example"), "token value present");
  assert.ok(mem.includes("{{CONTINUE_HERE}}"), "seeded token preserved");

  assert.ok(report.verify?.allPass, "gate passes: " + JSON.stringify(report.verify?.checks));
  assert.ok(report.onboarding.discoverability.length > 0, "onboarding surfaced");
  rmSync(dest, { recursive: true, force: true });
});

test("runSetup merges into a pre-existing user file without clobbering it (P1)", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const userMarker = "MY OWN RULES, DO NOT LOSE";
  writeFileSync(join(dest, "AGENTS.md"), `# My rules\n\n${userMarker}\n`, "utf8");

  runSetup({
    root: dest,
    scope: "project",
    harness: "codex",
    tokenMap: TOKENS,
    tiers: ["core"],
    committedAt: "2026-06-16",
    packageRoot: REPO,
    statePath,
    emitRunner: FAIL_RUNNER,
    verifyMcp: false, // hermetic: the codex fallback emits mcp_servers; never spawn them in unit tests
  });

  const after = readFileSync(join(dest, "AGENTS.md"), "utf8");
  assert.ok(after.includes(userMarker), "the user's content survived the merge");
  rmSync(dest, { recursive: true, force: true });
});

test("uninstall removes our content and the record", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest,
    scope: "project" as const,
    harness: "claude",
    tokenMap: TOKENS,
    tiers: ["core" as const],
    committedAt: "2026-06-16",
    packageRoot: REPO,
    statePath,
    emitRunner: FAIL_RUNNER,
  };
  runVerb("install", base);
  const un = runVerb("uninstall", base);
  assert.ok(un.op, "uninstall ran");
  assert.ok(un.notes.some((n) => /removed/.test(n)), "removed our content");
  rmSync(dest, { recursive: true, force: true });
});

test("hook: native SessionStart wired with the launcher installed (claude)", () => {
  const dest = destDir();
  const report = runSetup({
    root: dest, scope: "project", harness: "claude", tokenMap: TOKENS,
    tiers: ["core"], committedAt: "2026-06-16", packageRoot: REPO,
    statePath: join(dest, "_state.json"), emitRunner: FAIL_RUNNER, hook: true,
  });
  assert.ok(existsSync(join(dest, ".conduct-platform", "hooks", "run-hook.cmd")), "launcher installed");
  assert.ok(existsSync(join(dest, ".conduct-platform", "hooks", "session-start")), "session-start installed");
  const cfg = readFileSync(join(dest, ".claude", "settings.json"), "utf8");
  assert.ok(cfg.includes("run-hook.cmd"), "hook config references the installed launcher");
  assert.ok(report.verify?.allPass, "gate passes with the hook: " + JSON.stringify(report.verify?.checks));
  rmSync(dest, { recursive: true, force: true });
});

test("hook: a non-hook-capable harness gets the AGENTS.md banner", () => {
  const dest = destDir();
  runSetup({
    root: dest, scope: "project", harness: "cursor", tokenMap: TOKENS,
    tiers: ["core"], committedAt: "2026-06-16", packageRoot: REPO,
    statePath: join(dest, "_state.json"), emitRunner: FAIL_RUNNER, hook: true,
  });
  const agents = readFileSync(join(dest, "AGENTS.md"), "utf8");
  assert.ok(agents.includes("run the setup command"), "banner applied for a non-hook harness");
  rmSync(dest, { recursive: true, force: true });
});

// --- item 0: refusal channel + gate exclusion (hardening pass, commit A) ---

test("a corrupt install state refuses every verb through errors, before any write", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest,
    scope: "project" as const,
    harness: "claude",
    tokenMap: TOKENS,
    tiers: ["core" as const],
    acceptedTools: [],
    committedAt: "2026-06-16",
    packageRoot: REPO,
    statePath,
    emitRunner: FAIL_RUNNER,
    verifyMcp: false,
  };
  // A real state file, then a fingerprint tamper (parses fine, fails validation).
  runSetup(base);
  const tampered = readFileSync(statePath, "utf8").replace(
    /"selfFingerprint": "[0-9a-f]+"/,
    '"selfFingerprint": "deadbeef"',
  );
  writeFileSync(statePath, tampered, "utf8");
  rmSync(join(dest, "AGENTS.md"), { force: true });

  const r1 = runSetup(base);
  assert.ok(r1.errors.length > 0, "install refuses: " + JSON.stringify(r1.errors));
  assert.equal(r1.op, undefined, "no lifecycle write started");
  assert.equal(r1.verify, undefined, "no vacuously green verify attached");
  assert.ok(!existsSync(join(dest, "AGENTS.md")), "nothing was staged or merged");

  const launcher = join(dest, ".conduct-platform", "hooks");
  mkdirSync(launcher, { recursive: true });
  writeFileSync(join(launcher, "keep.cmd"), "x", "utf8");
  const r2 = runVerb("uninstall", base);
  assert.ok(r2.errors.length > 0, "uninstall refuses");
  assert.ok(existsSync(join(launcher, "keep.cmd")), "refused uninstall wrote nothing: launcher intact");
  rmSync(dest, { recursive: true, force: true });
});

test("resume refuses a corrupt install state and writes nothing", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest,
    scope: "project" as const,
    harness: "claude",
    tokenMap: TOKENS,
    tiers: ["core" as const],
    acceptedTools: [],
    committedAt: "2026-06-16",
    packageRoot: REPO,
    statePath,
    emitRunner: FAIL_RUNNER,
    verifyMcp: false,
  };
  runSetup(base);
  const tampered = readFileSync(statePath, "utf8").replace(
    /"selfFingerprint": "[0-9a-f]+"/,
    '"selfFingerprint": "deadbeef"',
  );
  writeFileSync(statePath, tampered, "utf8");
  const before = readFileSync(join(dest, "AGENTS.md"), "utf8");

  const r = runVerb("resume", base);
  assert.ok(r.errors.length > 0, "resume refuses: " + JSON.stringify(r.errors));
  assert.equal(r.op, undefined, "no lifecycle write started");
  assert.equal(readFileSync(join(dest, "AGENTS.md"), "utf8"), before, "resume touched nothing");
  assert.equal(readFileSync(statePath, "utf8"), tampered, "state file untouched by the refusal");
  rmSync(dest, { recursive: true, force: true });
});

test("a standing-conflict artifact is excluded from the gate scan (exit-3 never becomes a rollback)", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest,
    scope: "project" as const,
    harness: "claude",
    tokenMap: TOKENS,
    tiers: ["core" as const],
    acceptedTools: [],
    committedAt: "2026-06-16",
    packageRoot: REPO,
    statePath,
    emitRunner: FAIL_RUNNER,
    verifyMcp: false,
  };
  runSetup(base);
  // The user edits our region AND introduces a marker-shaped string the gate
  // would flag; the update conflicts, the entry is flagged, and the gate must
  // skip the file rather than fail the whole run over content we never wrote.
  const agents = join(dest, "AGENTS.md");
  const edited = readFileSync(agents, "utf8").replace(
    "Plan before code",
    "Plan before ${INJECTED} code (my edit)",
  );
  writeFileSync(agents, edited, "utf8");
  const r = runSetup(base);
  assert.ok(r.op!.conflicts.includes(agents), "edited region conflicts");
  const rec = r.op!.record!;
  const flagged = rec.artifacts.find((a) => a.path === agents)!;
  assert.equal(flagged.standingConflict, "install", "entry flagged with direction");
  assert.ok(
    r.verify!.allPass,
    "gate passes by excluding the flagged file: " + JSON.stringify(r.verify!.checks),
  );
  rmSync(dest, { recursive: true, force: true });
});

test("doctor on an install with a standing conflict exits 3", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest,
    scope: "project" as const,
    harness: "claude",
    tokenMap: TOKENS,
    tiers: ["core" as const],
    acceptedTools: [],
    committedAt: "2026-06-16",
    packageRoot: REPO,
    statePath,
    emitRunner: FAIL_RUNNER,
    verifyMcp: false,
  };
  runSetup(base);
  const agents = join(dest, "AGENTS.md");
  writeFileSync(
    agents,
    readFileSync(agents, "utf8").replace("Plan before code", "Plan before ${INJECTED} code (my edit)"),
    "utf8",
  );
  runSetup(base); // flags the entry with a standing conflict
  const doc = runVerb("doctor", base);
  assert.ok(doc.op?.conflicts.includes(agents), "doctor's op.conflicts names the file");
  assert.equal(exitCodeFor(doc), 3, "the standing conflict reaches the exit code");
  rmSync(dest, { recursive: true, force: true });
});

test("doctor on a clean install exits 0", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest,
    scope: "project" as const,
    harness: "claude",
    tokenMap: TOKENS,
    tiers: ["core" as const],
    acceptedTools: [],
    committedAt: "2026-06-16",
    packageRoot: REPO,
    statePath,
    emitRunner: FAIL_RUNNER,
    verifyMcp: false,
  };
  runSetup(base);
  const doc = runVerb("doctor", base);
  assert.equal(doc.op?.conflicts.length, 0, "no standing conflicts");
  assert.equal(exitCodeFor(doc), 0);
  rmSync(dest, { recursive: true, force: true });
});

// --- item 4: doctor leads with corruption (hardening pass, commit D) ---

test("doctor refuses a corrupt state instead of reporting no-install-record", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest,
    scope: "project" as const,
    harness: "claude",
    tokenMap: TOKENS,
    tiers: ["core" as const],
    acceptedTools: [],
    committedAt: "2026-06-16",
    packageRoot: REPO,
    statePath,
    emitRunner: FAIL_RUNNER,
    verifyMcp: false,
  };
  runSetup(base);
  const tampered = readFileSync(statePath, "utf8").replace(
    /"selfFingerprint": "[0-9a-f]+"/,
    '"selfFingerprint": "deadbeef"',
  );
  writeFileSync(statePath, tampered, "utf8");
  const r = runVerb("doctor", base);
  assert.ok(r.errors.length > 0, "doctor refuses");
  assert.ok(
    !r.notes.some((n) => /no install record/.test(n)),
    "no false no-install-record report over the empty fallback state",
  );
  rmSync(dest, { recursive: true, force: true });
});

// --- item 5: backup wiring at the verb level (hardening pass, commit E) ---

test("runVerb uninstall writes a real backup; same-day operations get distinct dirs", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest,
    scope: "project" as const,
    harness: "claude",
    tokenMap: TOKENS,
    tiers: ["core" as const],
    committedAt: "2026-06-16",
    packageRoot: REPO,
    statePath,
    emitRunner: FAIL_RUNNER,
    verifyMcp: false,
  };
  runVerb("install", base);
  const u1 = runVerb("uninstall", base);
  assert.ok(
    u1.notes.some((n) => /backup: \d+ file\(s\) saved to/.test(n)),
    "the call site passes a backupDir (the original bug: both passed {})",
  );
  const backupsRoot = join(dest, "backups");
  assert.ok(existsSync(backupsRoot), "backups land beside the ledger");
  runVerb("install", base);
  runVerb("uninstall", base);
  const dirs = readdirSync(backupsRoot);
  assert.ok(dirs.length >= 2, "second same-day operation got its own dir: " + JSON.stringify(dirs));
  assert.ok(dirs.some((d) => /-2$/.test(d)), "refuse-reuse suffix applied");
  rmSync(dest, { recursive: true, force: true });
});

test("a failed verification gate rolls back through a real backup, not a bare {}", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const incompleteTokens = { ...TOKENS };
  delete (incompleteTokens as Record<string, string | undefined>).USER_NAME; // leaves {{USER_NAME}} unfilled: fails the no-leftover-tokens check
  const report = runSetup({
    root: dest,
    scope: "project",
    harness: "claude",
    tokenMap: incompleteTokens,
    tiers: ["core"],
    acceptedTools: [],
    committedAt: "2026-06-16",
    packageRoot: REPO,
    statePath,
    emitRunner: FAIL_RUNNER,
    verifyMcp: false,
  });
  assert.equal(
    report.verify?.allPass,
    false,
    "gate fails on the unfilled token; checks were " + JSON.stringify(report.verify?.checks),
  );
  assert.ok(
    report.notes.some((n) => /verification gate failed; rolled back/.test(n)),
    "rollback ran",
  );
  assert.ok(
    report.notes.some((n) => /backup: \d+ file\(s\) saved to/.test(n)),
    "the gate-failure call site passes a backupDir too: " + JSON.stringify(report.notes),
  );
  const backupsRoot = join(dest, "backups");
  assert.ok(existsSync(backupsRoot), "backups land beside the ledger on a gate-failure rollback too");
  rmSync(dest, { recursive: true, force: true });
});

// --- item 6: hook path + honest wiring notes + launcher read-back (hardening pass, commit F) ---

test("hook: a user's own SessionStart collides; the note says NOT wired and their entry survives", () => {
  const dest = destDir();
  mkdirSync(join(dest, ".claude"), { recursive: true });
  writeFileSync(
    join(dest, ".claude", "settings.json"),
    JSON.stringify({ hooks: { SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "users-own" }] }] } }, null, 2),
    "utf8",
  );
  const report = runSetup({
    root: dest, scope: "project", harness: "claude", tokenMap: TOKENS,
    tiers: ["core"], committedAt: "2026-06-16", packageRoot: REPO,
    statePath: join(dest, "_state.json"), emitRunner: FAIL_RUNNER, hook: true, verifyMcp: false,
  });
  assert.ok(
    report.notes.some((n) => /hook: NOT wired.*SessionStart entry/.test(n)),
    "honest not-wired note: " + JSON.stringify(report.notes.filter((n) => /hook/.test(n))),
  );
  const cfg = JSON.parse(readFileSync(join(dest, ".claude", "settings.json"), "utf8"));
  assert.equal(cfg.hooks.SessionStart[0].hooks[0].command, "users-own", "user's hook preserved");
  rmSync(dest, { recursive: true, force: true });
});

test("hook: uninstall keeps the launcher while a SessionStart entry still references it", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, hook: true, verifyMcp: false,
  };
  runVerb("install", base);
  const cfgPath = join(dest, ".claude", "settings.json");
  // The user appends their own entry INSIDE our owned array: divergence leaves
  // the key in place at uninstall, and the launcher must survive with it.
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.hooks.SessionStart.push({ matcher: "startup", hooks: [{ type: "command", command: "users-extra" }] });
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  const un = runVerb("uninstall", base);
  assert.ok(existsSync(join(dest, ".conduct-platform", "hooks", "run-hook.cmd")), "launcher kept");
  assert.ok(
    un.notes.some((n) => /hook launcher kept/.test(n)),
    "the keep is named: " + JSON.stringify(un.notes.filter((n) => /launcher/.test(n))),
  );
  rmSync(dest, { recursive: true, force: true });
});

test("hook: codex uninstall keeps the launcher while a SessionStart entry still references it", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "codex", tokenMap: TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, hook: true, verifyMcp: false,
  };
  runVerb("install", base);
  const cfgPath = join(dest, ".codex", "hooks.json");
  // Codex's SessionStart entries carry `command` flat (no nested `hooks[]`); the
  // user's extra entry inside our owned array must still keep the launcher.
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.hooks.SessionStart.push({ command: "users-extra" });
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  const un = runVerb("uninstall", base);
  assert.ok(existsSync(join(dest, ".conduct-platform", "hooks", "run-hook.cmd")), "launcher kept");
  assert.ok(
    un.notes.some((n) => /hook launcher kept/.test(n)),
    "the keep is named: " + JSON.stringify(un.notes.filter((n) => /launcher/.test(n))),
  );
  rmSync(dest, { recursive: true, force: true });
});

test("hook: gemini uninstall keeps the launcher while a SessionStart entry still references it", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "gemini", tokenMap: TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, hook: true, verifyMcp: false,
  };
  runVerb("install", base);
  const cfgPath = join(dest, ".gemini", "settings.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.hooks.SessionStart.push({ matcher: "startup", command: "users-extra" });
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  const un = runVerb("uninstall", base);
  assert.ok(existsSync(join(dest, ".conduct-platform", "hooks", "run-hook.cmd")), "launcher kept");
  assert.ok(
    un.notes.some((n) => /hook launcher kept/.test(n)),
    "the keep is named: " + JSON.stringify(un.notes.filter((n) => /launcher/.test(n))),
  );
  rmSync(dest, { recursive: true, force: true });
});

test("hook: a clean uninstall removes both the entry and the launcher", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, hook: true, verifyMcp: false,
  };
  runVerb("install", base);
  runVerb("uninstall", base);
  assert.ok(!existsSync(join(dest, ".conduct-platform", "hooks")), "launcher removed with its entry");
  rmSync(dest, { recursive: true, force: true });
});

// --- item 8: the resume fast path (hardening pass, commit H) ---

test("resume on a complete install short-circuits: nothing re-staged, doctor handoff named", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  runVerb("install", base);
  const agents = join(dest, "AGENTS.md");
  const before = readFileSync(agents, "utf8");
  const mtimeBefore = statSync(agents).mtimeMs;
  const r = runVerb("resume", base);
  assert.ok(r.notes.some((n) => /already complete; run doctor/.test(n)), "doctor handoff");
  assert.ok(r.op?.record, "the record rides the report");
  assert.equal(readFileSync(agents, "utf8"), before, "artifact content untouched");
  assert.equal(statSync(agents).mtimeMs, mtimeBefore, "artifact never rewritten (no re-stage, no re-merge)");
  rmSync(dest, { recursive: true, force: true });
});

test("resume completes a crashed install through the full pipeline", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  runVerb("install", base);
  // A legitimate interrupted write: flip the commit point through the state
  // module so the fingerprint stays valid (hand-editing is the corrupt case).
  const loaded = readState(statePath);
  loaded.state.installs[0]!.commitPoint = false;
  writeState(loaded.state, statePath);
  const r = runVerb("resume", base);
  assert.ok(r.op?.record?.commitPoint, "resume completed the crashed install");
  assert.ok(!r.notes.some((n) => /already complete/.test(n)), "the crashed case runs the pipeline");
  rmSync(dest, { recursive: true, force: true });
});

test("resume with a standing uninstall conflict refuses to reinstall; points at uninstall", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  runVerb("install", base);
  // The claude fallback emits the AGENTS floor; edit inside OUR region so the
  // uninstall leaves-and-flags that artifact (uninstall direction).
  const agents = join(dest, "AGENTS.md");
  writeFileSync(
    agents,
    readFileSync(agents, "utf8").replace("Plan before code", "Plan before code MY EDIT"),
    "utf8",
  );
  const un = runVerb("uninstall", base);
  assert.ok(un.op!.conflicts.length > 0, "uninstall left a standing conflict");
  const memoryGone = !existsSync(join(dest, "memory", "MEMORY.md"));
  const agentsAfterUninstall = readFileSync(agents, "utf8");
  const r = runVerb("resume", base);
  assert.ok(
    r.notes.some((n) => /conflicted uninstall stands.*re-run uninstall/.test(n)),
    "resume names the pending operation instead of re-running the pipeline: " +
      JSON.stringify(r.notes),
  );
  assert.equal(
    !existsSync(join(dest, "memory", "MEMORY.md")),
    memoryGone,
    "resume did NOT reinstall what the uninstall removed",
  );
  assert.equal(readFileSync(agents, "utf8"), agentsAfterUninstall, "the conflicted file untouched");
  rmSync(dest, { recursive: true, force: true });
});

test("resume reports both an uninstall-direction AND an install-direction conflict when both stand", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  runVerb("install", { ...base, hook: true });

  // User edits the hook command in settings.json: the owned key diverges, so
  // the next uninstall retains it with an uninstall-direction conflict.
  const cfgPath = join(dest, ".claude", "settings.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.hooks.SessionStart[0].hooks[0].command = "user-edited-command";
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  const un = runVerb("uninstall", { ...base, hook: true });
  assert.ok(un.op!.conflicts.includes(cfgPath), "uninstall left the hook config in conflict");

  // hook: false drops the config path from this payload; its standing
  // conflict carries forward untouched since install only revisits paths in
  // the current payload.
  runVerb("install", { ...base, hook: false });

  // User edits AGENTS.md inside our recorded region: the next install can no
  // longer find the recorded text, so it flags an install-direction conflict.
  const agents = join(dest, "AGENTS.md");
  writeFileSync(
    agents,
    readFileSync(agents, "utf8").replace("Plan before code", "Plan before code MY EDIT"),
    "utf8",
  );
  runVerb("install", { ...base, hook: false });

  const r = runVerb("resume", { ...base, hook: false });
  assert.ok(
    r.op!.conflicts.includes(cfgPath),
    "uninstall-direction conflict still reported: " + JSON.stringify(r.op!.conflicts),
  );
  assert.ok(
    r.op!.conflicts.includes(agents),
    "install-direction conflict also reported: " + JSON.stringify(r.op!.conflicts),
  );
  rmSync(dest, { recursive: true, force: true });
});

test("resume with a standing uninstall conflict still refuses to run the pipeline (regression guard)", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  runVerb("install", { ...base, hook: true });
  const cfgPath = join(dest, ".claude", "settings.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.hooks.SessionStart[0].hooks[0].command = "user-edited-command";
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  runVerb("uninstall", { ...base, hook: true });

  const memoryGone = !existsSync(join(dest, "memory", "MEMORY.md"));
  const r = runVerb("resume", { ...base, hook: false });
  assert.equal(
    !existsSync(join(dest, "memory", "MEMORY.md")),
    memoryGone,
    "resume did NOT reinstall what the uninstall removed",
  );
  assert.ok(r.op!.conflicts.includes(cfgPath), "the standing conflict is still reported");
  rmSync(dest, { recursive: true, force: true });
});

// --- enterprise arc commit 1: the personal-mode snapshot net ---
// A personal install's destination output is a frozen contract: the enterprise
// profile must never change it. The fixture is committed; a deliberate change
// to personal output regenerates it consciously (delete the file, re-run).

test("personal install output matches the committed snapshot manifest", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  runSetup({
    root: dest,
    scope: "project",
    harness: "claude",
    tokenMap: TOKENS,
    tiers: ["core"],
    acceptedTools: [],
    committedAt: "2026-06-16",
    packageRoot: REPO,
    statePath,
    emitRunner: FAIL_RUNNER,
    verifyMcp: false,
  });
  const files: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d)) {
      if (e === "_state.json" || e === "backups") continue;
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else {
        const rel = p.slice(dest.length + 1).replace(/\\/g, "/");
        files[rel] = createHash("sha256").update(readFileSync(p)).digest("hex");
      }
    }
  };
  walk(dest);
  const fixturePath = join(REPO, "src", "setup", "fixtures", "personal-install.snapshot.json");
  if (!existsSync(fixturePath)) {
    mkdirSync(join(REPO, "src", "setup", "fixtures"), { recursive: true });
    writeFileSync(fixturePath, JSON.stringify(files, null, 2) + "\n", "utf8");
  }
  const expected = JSON.parse(readFileSync(fixturePath, "utf8"));
  assert.deepEqual(files, expected, "personal install output drifted from the committed snapshot");
  rmSync(dest, { recursive: true, force: true });
});

// --- enterprise arc commit 1: profile resolution is record-driven and verb-independent ---

test("profile: recorded wins when input omits it, on every verb that reaches runSetup", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16",
    packageRoot: REPO, statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  const r1 = runSetup({ ...base, profile: "enterprise" });
  assert.equal(r1.op?.record?.profile, "enterprise", "profile recorded");
  // A bare install (the engine's normal update path) with NO profile must stay
  // enterprise: this is the orphan-disaster guard.
  const r2 = runSetup(base);
  assert.equal(r2.errors.length, 0, "no refusal when the input omits the profile");
  assert.equal(r2.op?.record?.profile, "enterprise", "recorded profile carried");
  rmSync(dest, { recursive: true, force: true });
});

test("profile: an explicit differing profile refuses with nothing written", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16",
    packageRoot: REPO, statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  runSetup(base); // personal by default
  const before = readFileSync(join(dest, "AGENTS.md"), "utf8");
  const r = runSetup({ ...base, profile: "enterprise" });
  assert.ok(r.errors.length > 0, "transition refused: " + JSON.stringify(r.errors));
  assert.ok(/uninstall/i.test(r.errors[0]!), "the honest path is named");
  assert.equal(r.op, undefined, "nothing written");
  assert.equal(exitCodeFor(r), 4, "refusal exit code");
  assert.equal(readFileSync(join(dest, "AGENTS.md"), "utf8"), before, "destination untouched");
  assert.equal(readState(statePath).state.installs[0]!.profile ?? "personal", "personal", "record unchanged");
  rmSync(dest, { recursive: true, force: true });
});

test("profile: legacy records read as personal; a personal install over one proceeds", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16",
    packageRoot: REPO, statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  runSetup(base);
  const st = readState(statePath);
  delete st.state.installs[0]!.profile; // simulate a pre-profile record
  writeState(st.state, statePath);
  const r = runSetup({ ...base, profile: "personal" });
  assert.equal(r.errors.length, 0, "explicit personal over a legacy record is not a transition");
  assert.equal(r.op?.record?.profile, "personal");
  rmSync(dest, { recursive: true, force: true });
});

// --- enterprise arc commit 2: the boundary rules land exactly when they should ---

const ENTERPRISE_TOKENS: Record<string, string> = {
  ...TOKENS,
  ORG_NAME: "ExampleOrg",
  ORG_ROLE: "clinical development",
  ACCOUNT_TIER_VERIFIED: "Enterprise workspace, verified via /status 2026-06-16",
  DATA_NEVER_PASTE: "unreleased trial data, regulatory correspondence, deal terms, patient-level data, credentials",
  COMPLIANCE_CONTACT: "the org compliance office",
  ORG_POLICY_STATE: "written AI policy pending; conservative defaults apply",
};

test("enterprise install injects the boundary section, stages the detail file, and the gate proves it", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const report = runSetup({
    root: dest, scope: "project", harness: "claude", tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core"], acceptedTools: [], committedAt: "2026-06-16",
    packageRoot: REPO, statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
    profile: "enterprise",
  });
  const agents = readFileSync(join(dest, "AGENTS.md"), "utf8");
  assert.ok(agents.includes("## Enterprise Conduct: the ExampleOrg boundary"), "section injected + tokenized");
  assert.ok(agents.includes("unreleased trial data"), "never-paste classes substituted");
  const detail = readFileSync(join(dest, "memory", "enterprise_data-boundary.md"), "utf8");
  assert.ok(detail.includes("ExampleOrg"), "detail file tokenized");
  assert.ok(!detail.includes("{{ORG_NAME}}"), "no leftover enterprise tokens");
  const check = report.verify!.checks.find((c) => c.name === "enterprise-content-matches-profile")!;
  assert.ok(check.pass, "profile-content check passes: " + check.detail);
  assert.ok(report.verify!.allPass, "gate green: " + JSON.stringify(report.verify!.checks));
  rmSync(dest, { recursive: true, force: true });
});

test("personal install carries no enterprise content, and the gate asserts the absence", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const report = runSetup({
    root: dest, scope: "project", harness: "claude", tokenMap: TOKENS,
    tiers: ["core"], acceptedTools: [], committedAt: "2026-06-16",
    packageRoot: REPO, statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  });
  assert.ok(!readFileSync(join(dest, "AGENTS.md"), "utf8").includes("Enterprise Conduct"), "no section");
  assert.ok(!existsSync(join(dest, "memory", "enterprise_data-boundary.md")), "no detail file");
  const check = report.verify!.checks.find((c) => c.name === "enterprise-content-matches-profile")!;
  assert.ok(check.pass, "absence asserted: " + check.detail);
  rmSync(dest, { recursive: true, force: true });
});

test("enterprise install: core third-party MCP excluded from the emitted set; cleared file scaffolded; survives uninstall", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16",
    packageRoot: REPO, statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
    profile: "enterprise" as const,
  };
  const r = runSetup(base);
  assert.ok(r.verify?.allPass, "enterprise install green");
  assert.ok(
    r.notes.some((n) => /excluded pending org approval: context7/.test(n)),
    "core context7 exclusion reported: " + JSON.stringify(r.notes),
  );
  const cleared = join(dest, ".conduct-platform", "cleared-tools.json");
  assert.ok(existsSync(cleared), "cleared-tools.json scaffolded");
  runVerb("uninstall", base);
  assert.ok(existsSync(cleared), "the org approval record survives uninstall");
  rmSync(dest, { recursive: true, force: true });
});

test("enterprise install: an accepted-but-blocked tool refuses pre-staging with exit 4", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const r = runSetup({
    root: dest, scope: "project", harness: "claude", tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core", "recommended"], acceptedTools: ["superpowers"], committedAt: "2026-06-16",
    packageRoot: REPO, statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
    profile: "enterprise",
  });
  assert.ok(r.errors.length > 0, "refused: " + JSON.stringify(r.errors));
  assert.ok(/superpowers/.test(r.errors[0]!), "the blocked tool is named");
  assert.equal(exitCodeFor(r), 4, "refusal exit code");
  assert.ok(!existsSync(join(dest, "AGENTS.md")), "nothing written");
  rmSync(dest, { recursive: true, force: true });
});

test("onboarding variants: enterprise carries the gate rehearsal and profile sections; personal does not", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16",
    packageRoot: REPO, statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  const ent = runSetup({ ...base, profile: "enterprise" });
  assert.ok(ent.onboarding.guidedRun.includes("Trip the boundary gate on purpose"), "gate rehearsal step present");
  assert.ok(ent.onboarding.discoverability.includes("Enterprise conduct profile"), "enterprise sheet section");
  assert.ok(ent.onboarding.ruleOffer.includes("INSTALLED AS LAW"), "boundary group not offered, installed");
  rmSync(dest, { recursive: true, force: true });
  const dest2 = destDir();
  const per = runSetup({ ...base, root: dest2, statePath: join(dest2, "_state.json") });
  assert.ok(!per.onboarding.guidedRun.includes("Trip the boundary gate"), "personal run has no gate step");
  assert.ok(!per.onboarding.discoverability.includes("Enterprise conduct profile"));
  rmSync(dest2, { recursive: true, force: true });
});

// --- enterprise arc commit 5: settings fragment, disclosure sheet, blocked-server probe ---

test("enterprise claude install writes the settings fragment and the disclosure sheet", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const r = runSetup({
    root: dest, scope: "project", harness: "claude", tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core"], acceptedTools: [], committedAt: "2026-06-16",
    packageRoot: REPO, statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
    profile: "enterprise", hook: true,
  });
  assert.ok(r.verify?.allPass, "green: " + JSON.stringify(r.verify?.checks));
  const cfg = JSON.parse(readFileSync(join(dest, ".claude", "settings.json"), "utf8"));
  assert.equal(cfg.env.DISABLE_TELEMETRY, "1", "telemetry off");
  assert.equal(cfg.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1", "nonessential traffic off");
  assert.ok(Array.isArray(cfg.enabledMcpjsonServers), "mcp set pinned");
  assert.ok(!cfg.enabledMcpjsonServers.includes("context7"), "gated server not in the pinned set");
  assert.deepEqual(cfg.permissions.ask, ["WebFetch", "WebSearch"], "web tools ask-first");
  assert.ok(cfg.hooks?.SessionStart, "hook coexists with the fragment in one file");
  const sheet = readFileSync(join(dest, "memory", "enterprise_disclosure-sheet.md"), "utf8");
  assert.ok(sheet.includes("ExampleOrg"), "sheet personalized");
  assert.ok(sheet.includes("BLOCKED pending org approval"), "blocked entries disclosed");
  assert.ok(sheet.includes("Excluded pending org approval") && sheet.includes("context7"), "core exclusion disclosed");
  assert.ok(!sheet.includes("{{"), "no leftover tokens in the sheet");
  rmSync(dest, { recursive: true, force: true });
});

test("blocked-server probe: a surviving blocked server in a dest config fails the gate and doctor", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16",
    packageRoot: REPO, statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
    profile: "enterprise" as const,
  };
  // A pre-existing user config carrying the blocked server: the probe must see it.
  writeFileSync(join(dest, ".mcp.json"), JSON.stringify({ mcpServers: { context7: { command: "npx" } } }), "utf8");
  const r = runSetup(base);
  assert.equal(r.verify?.allPass, false, "gate fails on the survivor");
  const check = r.verify!.checks.find((c) => c.name === "blocked-servers-absent")!;
  assert.ok(!check.pass && /context7/.test(check.detail), "the survivor is named: " + check.detail);
  assert.ok(r.notes.some((n) => /rolled back/.test(n)), "install rolled back");
  rmSync(dest, { recursive: true, force: true });
});
