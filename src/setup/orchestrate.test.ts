// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Orchestrator integration tests. Run: node --experimental-strip-types --test src/setup/orchestrate.test.ts
// These exercise the WHOLE composed pipeline against the real package (.rulesync +
// payload + scaffold), with the generator forced to its owned fallback (no network),
// into a temp destination with an isolated state path.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, sep, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { runSetup, runVerb } from "./orchestrate.ts";
import { readState, writeState } from "../lifecycle/install-state.ts";
import { statSync } from "node:fs";
import { createHash } from "node:crypto";
import { exitCodeFor } from "../cli-exit-code.ts";
import { parse as parseToml } from "smol-toml";
import { hashCanonical as hashCanonicalT } from "../lifecycle/hash.ts";
import { GIT_ASK_RULES as GIT_RULES_T, safetyNoteLines } from "./safety.ts";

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
  assert.ok(existsSync(join(dest, "memory", "MEMORY.md")), "state index laid");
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
  // Codex's SessionStart entries nest their handlers under `hooks[]`, as Codex
  // reads them; the user's extra entry inside our owned array must still keep
  // the launcher.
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

test("enterprise: the ask-first web tools join a user's own permissions.ask", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16",
    packageRoot: REPO, statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
    profile: "enterprise" as const,
  };
  const seedObj = { permissions: { ask: ["Bash(rm:*)"] } };
  mkdirSync(join(dest, ".claude"), { recursive: true });
  writeFileSync(join(dest, ".claude", "settings.json"), JSON.stringify(seedObj, null, 2) + "\n", "utf8");
  const r = runSetup(base);
  assert.ok(r.verify?.allPass, "green: " + JSON.stringify(r.verify?.checks));
  const cfg = JSON.parse(readFileSync(join(dest, ".claude", "settings.json"), "utf8"));
  assert.deepEqual(cfg.permissions.ask, ["Bash(rm:*)", "WebFetch", "WebSearch"], "all three rules");
  runVerb("uninstall", base);
  assert.deepEqual(JSON.parse(readFileSync(join(dest, ".claude", "settings.json"), "utf8")), seedObj);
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

// --- item 4 (MCP consent): wire and start an MCP server only when accepted ---

test("codex fallback install wires only the accepted MCP server", () => {
  const base = {
    scope: "project" as const, harness: "codex", tokenMap: TOKENS, tiers: ["core" as const],
    committedAt: "2026-06-16", packageRoot: REPO, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  const none = destDir();
  const r0 = runSetup({ ...base, root: none, statePath: join(none, "_state.json"), acceptedTools: [] });
  assert.ok(r0.verify?.allPass, "green: " + JSON.stringify(r0.verify?.checks));
  assert.ok(!existsSync(join(none, ".codex", "config.toml")), "nothing accepted: no config.toml");
  rmSync(none, { recursive: true, force: true });

  const one = destDir();
  const r1 = runSetup({ ...base, root: one, statePath: join(one, "_state.json"), acceptedTools: ["recall"] });
  assert.ok(r1.verify?.allPass, "green: " + JSON.stringify(r1.verify?.checks));
  const toml = parseToml(readFileSync(join(one, ".codex", "config.toml"), "utf8")) as {
    mcp_servers?: Record<string, unknown>;
  };
  assert.deepEqual(Object.keys(toml.mcp_servers ?? {}), ["recall"], "only the accepted server is wired");
  rmSync(one, { recursive: true, force: true });
});

// A package root of made-up MCP servers: their commands resolve on no PATH, so a
// handshake only looks them up and never starts anything. Tasks 3 and 4 use it so
// no test can start recall or download context7.
function bogusPackageRoot(): string {
  const pkg = mkdtempSync(join(tmpdir(), "cp-bogus-pkg-"));
  mkdirSync(join(pkg, ".rulesync", "rules"), { recursive: true });
  writeFileSync(join(pkg, ".rulesync", "rules", "operating-rules.md"), "# Rules\n\nBe careful.\n", "utf8");
  writeFileSync(
    join(pkg, ".rulesync", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "cp-bogus-a": { type: "stdio", command: "cp-bogus-a-cmd-xyz", args: [], env: {} },
        "cp-bogus-b": { type: "stdio", command: "cp-bogus-b-cmd-xyz", args: [], env: {} },
      },
    }),
    "utf8",
  );
  return pkg;
}

function writeCleared(dest: string, names: string[] | "broken"): void {
  mkdirSync(join(dest, ".conduct-platform"), { recursive: true });
  writeFileSync(
    join(dest, ".conduct-platform", "cleared-tools.json"),
    names === "broken" ? '{"clearedTools": [,]}' : JSON.stringify({ clearedTools: names.map((name) => ({ name })) }),
    "utf8",
  );
}

function recordOf(statePath: string, dest: string): Record<string, unknown> {
  const rec = readState(statePath).state.installs.find((i) => i.root === dest);
  assert.ok(rec, "an install record exists");
  return rec as unknown as Record<string, unknown>;
}

test("an update without acceptedTools reuses and records the accepted set", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "codex", tokenMap: TOKENS, tiers: ["core" as const],
    committedAt: "2026-06-16", packageRoot: REPO, statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  runSetup({ ...base, acceptedTools: ["recall"] });
  const u = runVerb("update", base);
  assert.deepEqual(u.errors, []);
  assert.deepEqual(recordOf(statePath, dest)["acceptedTools"], ["recall"], "the recorded set is reused and kept");
  rmSync(dest, { recursive: true, force: true });
});

test("doctor on a record without an accepted set starts nothing and says so", () => {
  const pkg = bogusPackageRoot();
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "codex", tokenMap: TOKENS, tiers: ["core" as const],
    committedAt: "2026-06-16", packageRoot: pkg, statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  const r = runSetup({ ...base, acceptedTools: ["cp-bogus-a", "cp-bogus-b"] });
  assert.ok(r.verify?.allPass, "green: " + JSON.stringify(r.verify?.checks));
  // Age the record the way lifecycle.test.ts does: an old record, not tampering.
  const aged = readState(statePath);
  for (const i of aged.state.installs) delete (i as { acceptedTools?: string[] }).acceptedTools;
  writeState(aged.state, statePath);

  const doc = runVerb("doctor", base);
  assert.ok(doc.notes.some((n) => /predates consent tracking/.test(n)), "doctor says why: " + JSON.stringify(doc.notes));
  const hs = doc.verify!.checks.find((c) => c.name === "mcp-servers-handshake")!;
  assert.ok(hs.detail.includes("cp-bogus-a: not started (not in conduct's accepted set)"), hs.detail);
  assert.ok(hs.detail.includes("cp-bogus-b: not started (not in conduct's accepted set)"), hs.detail);

  const u = runVerb("update", base);
  assert.deepEqual(u.errors, []);
  assert.equal(recordOf(statePath, dest)["acceptedTools"], undefined, "unknown never turns into declined");
  assert.ok(u.notes.some((n) => /predates consent tracking/.test(n)), "the update says so: " + JSON.stringify(u.notes));
  rmSync(dest, { recursive: true, force: true });
  rmSync(pkg, { recursive: true, force: true });
});

test("enterprise update with a revoked approval drops it from the recorded set instead of refusing", () => {
  const base = (dest: string) => ({
    root: dest, scope: "project" as const, harness: "codex", tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath: join(dest, "_state.json"), emitRunner: FAIL_RUNNER, verifyMcp: false,
    profile: "enterprise" as const,
  });

  const dest = destDir();
  writeCleared(dest, ["serena"]);
  const i = runSetup({ ...base(dest), acceptedTools: ["serena"] });
  assert.deepEqual(i.errors, []);
  assert.ok(i.verify?.allPass, "install green: " + JSON.stringify(i.verify?.checks));
  writeCleared(dest, []);
  const u = runVerb("update", base(dest));
  assert.deepEqual(u.errors, [], "no refusal");
  assert.ok(u.notes.some((n) => /enterprise: serena is no longer cleared; dropped from the accepted set/.test(n)), JSON.stringify(u.notes));
  assert.ok(!(recordOf(join(dest, "_state.json"), dest)["acceptedTools"] as string[]).includes("serena"), "dropped from the record");
  const explicit = runVerb("update", { ...base(dest), acceptedTools: ["serena"] });
  assert.equal(exitCodeFor(explicit), 4, "an explicit blocked name still refuses");
  rmSync(dest, { recursive: true, force: true });

  const dest2 = destDir();
  writeCleared(dest2, ["serena"]);
  runSetup({ ...base(dest2), acceptedTools: ["serena"] });
  writeCleared(dest2, "broken");
  const u2 = runVerb("update", base(dest2));
  assert.deepEqual(u2.errors, []);
  assert.ok(!u2.notes.some((n) => /rolled back/.test(n)), "no rollback: " + JSON.stringify(u2.notes));
  assert.ok((recordOf(join(dest2, "_state.json"), dest2)["acceptedTools"] as string[]).includes("serena"), "kept in the record");
  assert.ok(u2.notes.some((n) => /cleared-tools\.json could not be read; your accepted tools are kept/.test(n)), JSON.stringify(u2.notes));
  rmSync(dest2, { recursive: true, force: true });
});

test("enterprise: an update removes the entry conduct wired for a server that is blocked now", () => {
  const base = (dest: string) => ({
    root: dest, scope: "project" as const, harness: "codex", tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath: join(dest, "_state.json"), emitRunner: FAIL_RUNNER, verifyMcp: false,
    profile: "enterprise" as const,
  });
  const cases: Array<{ label: string; tool: string; update: { acceptedTools?: string[] } }> = [
    { label: "a set reused from the record", tool: "serena", update: {} },
    { label: "an explicit set that leaves it out", tool: "serena", update: { acceptedTools: [] } },
    { label: "a core server the org stops clearing", tool: "context7", update: {} },
  ];
  for (const c of cases) {
    const dest = destDir();
    const toml = join(dest, ".codex", "config.toml");
    writeCleared(dest, [c.tool]);
    const i = runSetup({ ...base(dest), acceptedTools: [c.tool] });
    assert.ok(i.verify?.allPass, `${c.label}: install green: ` + JSON.stringify(i.verify?.checks));
    assert.ok(existsSync(toml), `${c.label}: ${c.tool} wired`);
    writeCleared(dest, []);
    const u = runVerb("update", { ...base(dest), ...c.update });
    assert.deepEqual(u.errors, [], `${c.label}: no refusal`);
    assert.ok(u.verify?.allPass, `${c.label}: update green: ` + JSON.stringify(u.verify?.checks));
    assert.ok(!u.notes.some((n) => /rolled back/.test(n)), `${c.label}: no rollback: ` + JSON.stringify(u.notes));
    assert.ok(!existsSync(toml), `${c.label}: the blocked server was the only one, so config.toml is gone`);
    assert.ok(
      u.notes.some((n) => n.startsWith(`enterprise: ${c.tool} is not cleared; removed from `)),
      `${c.label}: the removal is reported: ` + JSON.stringify(u.notes),
    );
    rmSync(dest, { recursive: true, force: true });
  }
});

test("enterprise: a blocked server entry found in place stays, with a note", () => {
  const base = (dest: string) => ({
    root: dest, scope: "project" as const, harness: "codex", tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath: join(dest, "_state.json"), emitRunner: FAIL_RUNNER, verifyMcp: false,
    profile: "enterprise" as const,
  });
  // Conduct's exact serena entry, from an install into a folder of its own.
  const ref = destDir();
  writeCleared(ref, ["serena"]);
  const ri = runSetup({ ...base(ref), acceptedTools: ["serena"] });
  assert.ok(ri.verify?.allPass, "reference install green: " + JSON.stringify(ri.verify?.checks));
  const entry = readFileSync(join(ref, ".codex", "config.toml"), "utf8");
  rmSync(ref, { recursive: true, force: true });

  // The user already has that entry; the install records it found.
  const dest = destDir();
  const toml = join(dest, ".codex", "config.toml");
  const statePath = join(dest, "_state.json");
  mkdirSync(dirname(toml), { recursive: true });
  writeFileSync(toml, entry, "utf8");
  writeCleared(dest, ["serena"]);
  const i = runSetup({ ...base(dest), acceptedTools: ["serena"] });
  assert.ok(i.verify?.allPass, "install green: " + JSON.stringify(i.verify?.checks));
  const before = readState(statePath).state.installs.find((x) => x.root === dest)!.artifacts.find((a) => a.path === toml)!;
  assert.deepEqual(before.region.keyPaths, [], "nothing owned");
  assert.deepEqual(before.region.foundKeyPaths, ["mcp_servers.serena"], "serena recorded found");

  // The org revokes serena; the update leaves the user's entry.
  writeCleared(dest, []);
  const u = runVerb("update", base(dest));
  assert.deepEqual(u.errors, [], "no refusal");
  assert.equal(readFileSync(toml, "utf8"), entry, "the user's entry stays, byte for byte");
  assert.deepEqual(
    (u.op?.removed ?? []).filter((x) => x.key === "mcp_servers.serena").map((x) => x.outcome),
    ["found"],
    "the outcome for serena: " + JSON.stringify(u.op?.removed),
  );
  assert.ok(
    u.notes.includes(
      `enterprise: serena is not cleared; its entry in ${toml} was there before conduct installed, so it stays; remove it`,
    ),
    "the note: " + JSON.stringify(u.notes),
  );
  assert.ok(u.notes.some((n) => /was there before conduct installed/.test(n)), JSON.stringify(u.notes));
  assert.ok(!u.notes.some((n) => /serena is not cleared; removed from/.test(n)), "never reported removed");
  rmSync(dest, { recursive: true, force: true });
});

test("enterprise: an entry conduct wrote is still removed when the org revokes it", () => {
  const base = (dest: string) => ({
    root: dest, scope: "project" as const, harness: "codex", tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath: join(dest, "_state.json"), emitRunner: FAIL_RUNNER, verifyMcp: false,
    profile: "enterprise" as const,
  });
  const dest = destDir();
  const toml = join(dest, ".codex", "config.toml");
  writeCleared(dest, ["serena"]);
  const i = runSetup({ ...base(dest), acceptedTools: ["serena"] });
  assert.ok(i.verify?.allPass, "install green: " + JSON.stringify(i.verify?.checks));
  const rec = readState(join(dest, "_state.json")).state.installs.find((x) => x.root === dest)!;
  assert.deepEqual(rec.artifacts.find((a) => a.path === toml)!.region.keyPaths, ["mcp_servers.serena"], "conduct wrote it");
  writeCleared(dest, []);
  const u = runVerb("update", base(dest));
  assert.deepEqual(u.errors, [], "no refusal");
  assert.ok(!existsSync(toml), "the entry conduct wrote is gone, with the file it created");
  assert.deepEqual(
    (u.op?.removed ?? []).filter((x) => x.key === "mcp_servers.serena").map((x) => x.outcome),
    ["removed"],
  );
  assert.ok(u.notes.includes(`enterprise: serena is not cleared; removed from ${toml}`), JSON.stringify(u.notes));
  assert.ok(!u.notes.some((n) => /was there before conduct installed/.test(n)), JSON.stringify(u.notes));
  rmSync(dest, { recursive: true, force: true });
});

test("an upgrade names an unaccepted server, never starts it, and uninstall removes it", () => {
  const pkg = bogusPackageRoot();
  const dest = destDir();
  const toml = join(dest, ".codex", "config.toml");
  const base = {
    root: dest, scope: "project" as const, harness: "codex", tokenMap: TOKENS, tiers: ["core" as const],
    committedAt: "2026-06-16", packageRoot: pkg, statePath: join(dest, "_state.json"),
    emitRunner: FAIL_RUNNER, verifyMcp: true, // made-up commands: looked up, never started
  };
  const i = runSetup({ ...base, acceptedTools: ["cp-bogus-a", "cp-bogus-b"] });
  assert.ok(i.verify?.allPass, "install green: " + JSON.stringify(i.verify?.checks));
  const u = runVerb("update", { ...base, acceptedTools: ["cp-bogus-a"] });
  assert.ok(u.verify?.allPass, "update green: " + JSON.stringify(u.verify?.checks));
  assert.ok(
    u.notes.some((n) => /^mcp: cp-bogus-b was wired by an earlier install and is not in the accepted set; the install check does not start it; uninstall removes it/.test(n)),
    "the unaccepted server is named: " + JSON.stringify(u.notes),
  );
  const hs = u.verify!.checks.find((c) => c.name === "mcp-servers-handshake")!;
  assert.ok(hs.detail.includes("cp-bogus-b: not started (not in conduct's accepted set)"), hs.detail);
  const servers = Object.keys((parseToml(readFileSync(toml, "utf8")) as { mcp_servers: Record<string, unknown> }).mcp_servers);
  assert.deepEqual(servers.sort(), ["cp-bogus-a", "cp-bogus-b"], "config.toml keeps b");
  runVerb("uninstall", base);
  assert.ok(!existsSync(toml), "uninstall removes b with the rest, and the created file goes");
  rmSync(dest, { recursive: true, force: true });
  rmSync(pkg, { recursive: true, force: true });
});

// --- item 1: Gemini CLI loads the rules through a GEMINI.md import ---

function geminiBase(dest: string, extra: Record<string, unknown> = {}) {
  return {
    root: dest, scope: "project" as const, harness: "gemini", tokenMap: TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath: join(dest, "_state.json"), emitRunner: FAIL_RUNNER, verifyMcp: false,
    ...extra,
  };
}

test("gemini install: the stub, accepted MCP and a nested hook land; no unwired note", () => {
  const dest = destDir();
  const r = runSetup({ ...geminiBase(dest, { hook: true }), acceptedTools: ["recall"] });
  assert.ok(r.verify?.allPass, "green: " + JSON.stringify(r.verify?.checks));
  assert.equal(readFileSync(join(dest, "GEMINI.md"), "utf8").trim(), "@./AGENTS.md");
  const cfg = JSON.parse(readFileSync(join(dest, ".gemini", "settings.json"), "utf8"));
  assert.deepEqual(Object.keys(cfg.mcpServers), ["recall"], "the accepted server is wired");
  assert.equal(cfg.mcpServers.recall.type, undefined, "Gemini CLI entries carry no type key");
  assert.equal(cfg.hooks.SessionStart[0].matcher, "*");
  assert.equal(cfg.hooks.SessionStart[0].hooks[0].type, "command");
  assert.ok(!r.notes.some((n) => /not wired in the gemini fallback/.test(n)), JSON.stringify(r.notes));
  assert.ok(r.notes.some((n) => /^hook: native SessionStart wired \(gemini\)/.test(n)), JSON.stringify(r.notes));
  rmSync(dest, { recursive: true, force: true });
});

test("gemini install over a user's own GEMINI.md merges the import line; uninstall removes only it", () => {
  const dest = destDir();
  const gem = join(dest, "GEMINI.md");
  writeFileSync(gem, "# Mine\n\nMy notes.\n", "utf8");
  const r = runSetup({ ...geminiBase(dest), acceptedTools: [] });
  assert.ok(r.verify?.allPass, "green: " + JSON.stringify(r.verify?.checks));
  const after = readFileSync(gem, "utf8");
  assert.ok(after.startsWith("# Mine\n\nMy notes.\n") && after.includes("@./AGENTS.md"), after);
  runVerb("uninstall", geminiBase(dest));
  assert.equal(readFileSync(gem, "utf8").trimEnd(), "# Mine\n\nMy notes.", "only our line left");
  rmSync(dest, { recursive: true, force: true });
});

test("gemini install over a GEMINI.md that already imports AGENTS.md adds nothing; uninstall leaves it intact", () => {
  const dest = destDir();
  const gem = join(dest, "GEMINI.md");
  const mine = "# Mine\n\n@./AGENTS.md\n";
  writeFileSync(gem, mine, "utf8");
  const r = runSetup({ ...geminiBase(dest), acceptedTools: [] });
  assert.ok(r.verify?.allPass, "green: " + JSON.stringify(r.verify?.checks));
  assert.equal(readFileSync(gem, "utf8"), mine, "byte-identical after install");
  assert.ok(r.notes.includes("gemini: your GEMINI.md already imports AGENTS.md; nothing added"), JSON.stringify(r.notes));
  runVerb("uninstall", geminiBase(dest));
  assert.equal(readFileSync(gem, "utf8"), mine, "byte-identical after uninstall");
  rmSync(dest, { recursive: true, force: true });
});

test("an update over conduct's own gemini install keeps the stub owned and adds no 'already imports' note", () => {
  const dest = destDir();
  const gem = join(dest, "GEMINI.md");
  runSetup({ ...geminiBase(dest), acceptedTools: [] });
  assert.equal(readFileSync(gem, "utf8").trim(), "@./AGENTS.md");
  const u = runVerb("update", geminiBase(dest));
  assert.deepEqual(u.errors, []);
  assert.equal(readFileSync(gem, "utf8").trim(), "@./AGENTS.md", "the stub is still the stub");
  assert.ok(!u.notes.some((n) => /already imports AGENTS\.md/.test(n)), JSON.stringify(u.notes));
  assert.ok(
    u.op?.record?.artifacts.some((a) => a.path === gem && a.region.recordedText === "@./AGENTS.md"),
    "the record still owns the stub",
  );
  runVerb("uninstall", geminiBase(dest));
  assert.ok(!existsSync(gem), "uninstall removes the file conduct created");
  rmSync(dest, { recursive: true, force: true });
});

// --- final review fixes ---

test("gemini install over a GEMINI.md that mentions the import text without importing adds nothing; uninstall leaves it intact", () => {
  const bodies = [
    "# Mine\n\nTo load rules add `@./AGENTS.md` here.\n",
    "# Mine\n\n```\n@./AGENTS.md\n```\n",
    "# Mine\n\nsee docs/@./AGENTS.md.bak\n",
  ];
  for (const mine of bodies) {
    const dest = destDir();
    const gem = join(dest, "GEMINI.md");
    writeFileSync(gem, mine, "utf8");
    const r = runSetup({ ...geminiBase(dest), acceptedTools: [] });
    assert.ok(r.verify?.allPass, "green: " + JSON.stringify(r.verify?.checks));
    assert.equal(readFileSync(gem, "utf8"), mine, "byte-identical after install: " + JSON.stringify(mine));
    assert.ok(
      r.notes.some((n) => /^gemini: your GEMINI\.md contains the text @\.\/AGENTS\.md but does not import it/.test(n)),
      "the user is told to add the import: " + JSON.stringify(r.notes),
    );
    runVerb("uninstall", geminiBase(dest));
    assert.equal(readFileSync(gem, "utf8"), mine, "byte-identical after uninstall: " + JSON.stringify(mine));
    rmSync(dest, { recursive: true, force: true });
  }
});

test("enterprise: the disclosure sheet names a server an earlier install left wired", () => {
  const dest = destDir();
  const base = {
    root: dest, scope: "project" as const, harness: "codex", tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core" as const], committedAt: "2026-06-16", packageRoot: REPO,
    statePath: join(dest, "_state.json"), emitRunner: FAIL_RUNNER, verifyMcp: false,
    profile: "enterprise" as const,
  };
  runSetup({ ...base, acceptedTools: ["recall"] });
  const u = runVerb("update", { ...base, acceptedTools: [] });
  assert.deepEqual(u.errors, []);
  assert.ok(readFileSync(join(dest, ".codex", "config.toml"), "utf8").includes("recall"), "recall is still wired");
  const sheet = readFileSync(join(dest, "memory", "enterprise_disclosure-sheet.md"), "utf8");
  const line = sheet.split("\n").find((l) => l.includes("left in place by an earlier install")) ?? "";
  assert.ok(line.includes("recall"), "the sheet names the server still wired: " + JSON.stringify(sheet.split("\n").filter((l) => /MCP|wired/.test(l))));
  rmSync(dest, { recursive: true, force: true });
});

test("a user's own AGENTS.md comes back byte-identical after install, update and uninstall", () => {
  const dest = destDir();
  const seed = "# Mine\n\nMy notes.\n";
  writeFileSync(join(dest, "AGENTS.md"), seed, "utf8");
  const base = {
    root: dest,
    scope: "project" as const,
    harness: "claude",
    tokenMap: TOKENS,
    tiers: ["core" as const],
    committedAt: "2026-06-16",
    packageRoot: REPO,
    statePath: join(dest, "_state.json"),
    emitRunner: FAIL_RUNNER,
    verifyMcp: false, // hermetic: never spawn an MCP server in unit tests
    acceptedTools: [],
  };
  assert.deepEqual(runSetup(base).errors, []);
  const installed = readFileSync(join(dest, "AGENTS.md"), "utf8");
  assert.deepEqual(runVerb("update", base).errors, []);
  assert.equal(readFileSync(join(dest, "AGENTS.md"), "utf8"), installed, "the update changes nothing");
  runVerb("uninstall", base);
  assert.equal(readFileSync(join(dest, "AGENTS.md"), "utf8"), seed);
  rmSync(dest, { recursive: true, force: true });
});

// How a user edits the index. Inside the region, the region is no longer found;
// appended, the region is intact and only the whole-file hash tells.
const INDEX_EDITS: Array<[string, (s: string) => string]> = [
  [
    "inside the region",
    (s) => s.replace("{{CONTINUE_HERE}}", "export PATH=${HOME}/bin\n- [Old log](sessions/2020-01-01-deleted.md): gone"),
  ],
  // At c5a7e01 this failed the update's gate and rolled the install back.
  ["appended", (s) => s + "\nexport PATH=${HOME}/bin\n- [Old log](sessions/2020-01-01-deleted.md): gone\n"],
];

test("the installed index is state-only, and the rule index loads once", () => {
  const dest = destDir();
  const report = runSetup({
    root: dest, scope: "project", harness: "claude", tokenMap: TOKENS, tiers: ["core"], acceptedTools: [],
    committedAt: "2026-06-16", packageRoot: REPO, statePath: join(dest, "_state.json"), emitRunner: FAIL_RUNNER,
  });
  assert.ok(report.verify?.allPass, "gate: " + JSON.stringify(report.verify?.checks));
  const mem = readFileSync(join(dest, "memory", "MEMORY.md"), "utf8");
  assert.ok(mem.includes("{{CONTINUE_HERE}}"), "the seed token");
  assert.ok(mem.includes("Example"), "the example links");
  assert.ok(!/\]\((feedback|user)_/.test(mem), "no rule links in the index");
  assert.ok(!/auto-loaded/i.test(mem), "no auto-loaded claim");
  const rules = readFileSync(join(dest, "AGENTS.md"), "utf8");
  assert.ok(rules.includes("(index)"), "the rules hold the rule index");
  rmSync(dest, { recursive: true, force: true });
});

for (const [label, edit] of INDEX_EDITS) test(`an edited memory index (${label}) holding a \${...} line and a dead link neither fails an update nor rolls it back, and doctor passes`, () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: TOKENS, tiers: ["core" as const],
    acceptedTools: [], committedAt: "2026-06-16", packageRoot: REPO, statePath, emitRunner: FAIL_RUNNER,
    verifyMcp: false,
  };
  const r = runSetup(base);
  assert.ok(r.verify?.allPass, "install green: " + JSON.stringify(r.verify?.checks));
  const idx = join(dest, "memory", "MEMORY.md");
  const edited = edit(readFileSync(idx, "utf8"));
  assert.notEqual(edited, readFileSync(idx, "utf8"), "the edit applies");
  writeFileSync(idx, edited, "utf8");

  const u = runVerb("update", base);
  assert.deepEqual(u.errors, []);
  assert.ok(u.verify?.allPass, "update gate: " + JSON.stringify(u.verify?.checks));
  assert.ok(!u.notes.some((n) => /rolled back/.test(n)), "no rollback: " + JSON.stringify(u.notes));
  assert.ok(existsSync(join(dest, "AGENTS.md")), "the install stands");
  assert.equal(readFileSync(idx, "utf8"), edited, "the user's index is untouched");

  const doc = runVerb("doctor", base);
  assert.ok(doc.verify?.allPass, "doctor: " + JSON.stringify(doc.verify?.checks));
  rmSync(dest, { recursive: true, force: true });
});

test("hook: a codex install writes the nested SessionStart shape and names Codex's trust steps", async () => {
  const { CODEX_TRUST_NOTE } = (await import("../emit/hooks.ts")) as { CODEX_TRUST_NOTE?: string };
  const dest = destDir();
  const r = runSetup({
    root: dest, scope: "project", harness: "codex", tokenMap: TOKENS, tiers: ["core"],
    committedAt: "2026-06-16", packageRoot: REPO, statePath: join(dest, "_state.json"),
    emitRunner: FAIL_RUNNER, hook: true, verifyMcp: false, acceptedTools: [],
  });
  const cfg = JSON.parse(readFileSync(join(dest, ".codex", "hooks.json"), "utf8"));
  const entry = cfg.hooks.SessionStart[0];
  assert.equal(entry.hooks?.[0]?.type, "command", JSON.stringify(entry));
  assert.ok(entry.hooks[0].command.includes("run-hook.cmd"), JSON.stringify(entry));
  assert.equal(entry.command, undefined, "no top-level command");
  const wired = r.notes.findIndex((n) => /^hook: native SessionStart wired \(codex\)/.test(n));
  assert.ok(wired >= 0, JSON.stringify(r.notes));
  assert.ok(CODEX_TRUST_NOTE, "CODEX_TRUST_NOTE is exported");
  assert.equal(r.notes[wired + 1], CODEX_TRUST_NOTE, "the trust note follows the wired note");
  rmSync(dest, { recursive: true, force: true });
});

test("hook: the codex trust note is not pushed for claude", async () => {
  const { CODEX_TRUST_NOTE } = (await import("../emit/hooks.ts")) as { CODEX_TRUST_NOTE?: string };
  const dest = destDir();
  const r = runSetup({
    root: dest, scope: "project", harness: "claude", tokenMap: TOKENS, tiers: ["core"],
    committedAt: "2026-06-16", packageRoot: REPO, statePath: join(dest, "_state.json"),
    emitRunner: FAIL_RUNNER, hook: true, verifyMcp: false, acceptedTools: [],
  });
  assert.ok(CODEX_TRUST_NOTE, "CODEX_TRUST_NOTE is exported");
  assert.ok(!r.notes.includes(CODEX_TRUST_NOTE), JSON.stringify(r.notes));
  rmSync(dest, { recursive: true, force: true });
});

// --- ownership model Task 1: write-ahead ledger entries (Decision 1) ---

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

test("doctor names a pending write left by an interrupted run", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  runSetup(base);
  const agents = join(dest, "AGENTS.md");
  const loaded = readState(statePath);
  (loaded.state.installs[0] as unknown as Record<string, unknown>)["pendingWrites"] = [
    { path: agents, kind: "write", preSha: null, postSha: "0".repeat(64) },
  ];
  writeState(loaded.state, statePath);
  const doc = runVerb("doctor", base);
  assert.ok(doc.notes.some((n) => /interrupted write at/.test(n)), JSON.stringify(doc.notes));
  assert.ok(doc.op?.conflicts.includes(agents), "op.conflicts holds the path");
  rmSync(dest, { recursive: true, force: true });
});

test("resume after a crashed uninstall refuses, doctor reports it, and uninstall finishes", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "codex", tokenMap: TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  runSetup(base);
  let writes = 0;
  const hooks = { afterFileWrite: (): void => { if (++writes === 2) throw CRASH; } };
  assert.equal(
    crashed(() => runVerb("uninstall", { ...base, lifecycleTestHooks: hooks })),
    true,
    "the crash hook threw at the second artifact",
  );
  assert.equal(recordOf(statePath, dest)["uninstalling"], true, "the record says an uninstall is under way");
  const r = runVerb("resume", base);
  assert.ok(!r.notes.some((n) => /already complete/.test(n)), JSON.stringify(r.notes));
  assert.ok(
    r.notes.some((n) => /an uninstall of this harness was interrupted; re-run uninstall/.test(n)),
    JSON.stringify(r.notes),
  );
  const doc = runVerb("doctor", base);
  assert.ok(
    doc.notes.some((n) => /an uninstall of this harness was interrupted; re-run uninstall/.test(n)),
    JSON.stringify(doc.notes),
  );
  assert.ok((doc.op?.conflicts.length ?? 0) > 0, "doctor's op.conflicts is non-empty");
  runVerb("uninstall", base);
  assert.equal(readState(statePath).state.installs.length, 0, "the record is gone");
  assert.ok(!existsSync(join(dest, "AGENTS.md")), "AGENTS.md conduct created is gone");
  assert.ok(!existsSync(join(dest, "memory")), "the memory folder conduct created is gone");
  rmSync(dest, { recursive: true, force: true });
});

test("a first Gemini install that crashed after writing GEMINI.md re-runs without the already-imports note", () => {
  const dest = destDir();
  const gem = join(dest, "GEMINI.md");
  const hooks = { afterFileWrite: (p: string): void => { if (p === gem) throw CRASH; } };
  assert.equal(
    crashed(() => runSetup({ ...geminiBase(dest), acceptedTools: [], lifecycleTestHooks: hooks })),
    true,
    "the crash hook threw at GEMINI.md",
  );
  const r = runSetup({ ...geminiBase(dest), acceptedTools: [] });
  assert.ok(!r.notes.some((n) => /already imports/.test(n)), JSON.stringify(r.notes));
  assert.ok(
    r.op?.record?.artifacts.some((a) => a.path === gem && a.region.recordedText === "@./AGENTS.md"),
    "GEMINI.md is owned",
  );
  rmSync(dest, { recursive: true, force: true });
});

test("resume after a landed write the user edited reports it unconfirmed and inserts no second copy", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const agents = join(dest, "AGENTS.md");
  writeFileSync(agents, "# Mine\n", "utf8");
  const base = {
    root: dest, scope: "project" as const, harness: "codex", tokenMap: TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  const hooks = { afterFileWrite: (p: string): void => { if (p === agents) throw CRASH; } };
  assert.equal(crashed(() => runVerb("install", { ...base, lifecycleTestHooks: hooks })), true, "the crash hook threw");
  const landed = readFileSync(agents, "utf8");
  assert.equal(landed.split("Plan before code").length - 1, 1, "the write landed once");
  writeFileSync(agents, landed.replace("Plan before code", "Plan before code, my way"), "utf8");
  const r = runVerb("resume", base);
  assert.equal(readFileSync(agents, "utf8").split("Plan before code").length - 1, 1, "no second copy");
  assert.ok(r.notes.some((n) => /could not be confirmed/.test(n) && n.includes('"keep"')), JSON.stringify(r.notes));
  assert.ok(r.op?.conflicts.includes(agents), "op.conflicts holds AGENTS.md");
  rmSync(dest, { recursive: true, force: true });
});

test("doctor on an interrupted uninstall with no artifact paths left still exits 3", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  runSetup(base);
  const loaded = readState(statePath);
  const rec = loaded.state.installs[0] as unknown as Record<string, unknown>;
  rec["uninstalling"] = true;
  rec["artifacts"] = [];
  writeState(loaded.state, statePath);
  const doc = runVerb("doctor", base);
  assert.ok(doc.op?.conflicts.includes(dest), "the record's root joins op.conflicts: " + JSON.stringify(doc.op?.conflicts));
  assert.equal(exitCodeFor(doc), 3);
  rmSync(dest, { recursive: true, force: true });
});

test("install and update refuse while an interrupted uninstall's flag is set", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
  };
  runSetup(base);
  const loaded = readState(statePath);
  (loaded.state.installs[0] as unknown as Record<string, unknown>)["uninstalling"] = true;
  writeState(loaded.state, statePath);
  const before = readFileSync(statePath, "utf8");
  for (const verb of ["install", "update"] as const) {
    const r = runVerb(verb, base);
    assert.deepEqual(r.errors, ["an uninstall of this harness was interrupted; re-run uninstall"], verb);
    assert.equal(exitCodeFor(r), 4, verb);
    assert.equal(readFileSync(statePath, "utf8"), before, `${verb} wrote nothing`);
  }
  rmSync(dest, { recursive: true, force: true });
});

// --- ownership model Task 2: content found in place stays the user's (Decisions 2 and 7) ---

test("enterprise: a second harness in one folder passes the gate through a found AGENTS.md", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = (harness: string) => ({
    root: dest, scope: "project" as const, harness, tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, verifyMcp: false, profile: "enterprise" as const,
  });
  const agents = join(dest, "AGENTS.md");
  const c = runSetup(base("claude"));
  assert.ok(c.verify?.allPass, "claude green: " + JSON.stringify(c.verify?.checks));
  const x = runSetup(base("codex"));
  assert.ok(x.verify?.allPass, "codex green: " + JSON.stringify(x.verify?.checks));
  const codexRec = readState(statePath).state.installs.find((i) => i.harness === "codex");
  const entry = codexRec?.artifacts.find((a) => a.path === agents) as unknown as Record<string, unknown> | undefined;
  assert.equal(entry?.["origin"], "found", JSON.stringify(entry));
  const before = readFileSync(agents, "utf8");
  runVerb("uninstall", base("codex"));
  assert.equal(readFileSync(agents, "utf8"), before, "codex's uninstall leaves AGENTS.md byte-identical");
  rmSync(dest, { recursive: true, force: true });
});

test("hook: an identical SessionStart entry already in place is reported as in place", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "claude", tokenMap: TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, verifyMcp: false, hook: true,
  };
  runSetup(base);
  rmSync(statePath);
  const r = runSetup(base);
  const hookNotes = r.notes.filter((n) => /hook/.test(n));
  assert.ok(r.notes.some((n) => /already in place \(yours\)/.test(n)), JSON.stringify(hookNotes));
  assert.ok(!r.notes.some((n) => /NOT wired/.test(n)), JSON.stringify(hookNotes));
  rmSync(dest, { recursive: true, force: true });
});

test("hook: on Codex, an identical SessionStart entry already in place is followed by the trust note", async () => {
  const { CODEX_TRUST_NOTE } = (await import("../emit/hooks.ts")) as { CODEX_TRUST_NOTE?: string };
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = {
    root: dest, scope: "project" as const, harness: "codex", tokenMap: TOKENS,
    tiers: ["core" as const], acceptedTools: [], committedAt: "2026-06-16", packageRoot: REPO,
    statePath, emitRunner: FAIL_RUNNER, verifyMcp: false, hook: true,
  };
  runSetup(base);
  rmSync(statePath);
  const r = runSetup(base);
  const inPlace = r.notes.findIndex((n) => /already in place \(yours\)/.test(n));
  assert.ok(inPlace >= 0, JSON.stringify(r.notes.filter((n) => /hook/.test(n))));
  assert.ok(CODEX_TRUST_NOTE, "CODEX_TRUST_NOTE is exported");
  assert.equal(r.notes[inPlace + 1], CODEX_TRUST_NOTE, "the trust note follows the in-place note");
  rmSync(dest, { recursive: true, force: true });
});

// --- ownership model Task 4: one owner per shared region, hand-over at uninstall, doctor's relied-on check ---

function sharedBase(dest: string, harness: string, extra: Record<string, unknown> = {}) {
  return {
    root: dest, scope: "project" as const, harness, tokenMap: TOKENS, tiers: ["core" as const],
    acceptedTools: [], committedAt: "2026-06-16", packageRoot: REPO, statePath: join(dest, "_state.json"),
    emitRunner: FAIL_RUNNER, verifyMcp: false, ...extra,
  };
}

function filesUnder(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) filesUnder(p, acc);
    else acc.push(p);
  }
  return acc;
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function entryOf(statePath: string, harness: string, path: string): Record<string, unknown> & { region: Record<string, unknown> } {
  const rec = readState(statePath).state.installs.find((i) => i.harness === harness);
  return rec?.artifacts.find((a) => a.path === path) as unknown as Record<string, unknown> & { region: Record<string, unknown> };
}

function reliedNotes(notes: string[]): string[] {
  return notes.filter((n) => /install owns conduct's text here|waiting for the .* install to update/.test(n));
}

test("two harnesses in one folder keep AGENTS.md and memory whole until the last one goes", () => {
  const cases: Array<{ firstOut: string; lastOut: string; editIndex: boolean }> = [
    { firstOut: "antigravity", lastOut: "codex", editIndex: false },
    { firstOut: "codex", lastOut: "antigravity", editIndex: false },
    { firstOut: "codex", lastOut: "antigravity", editIndex: true },
  ];
  for (const c of cases) {
    const label = `${c.firstOut} out first${c.editIndex ? ", index edited" : ""}`;
    const dest = destDir();
    const agents = join(dest, "AGENTS.md");
    const memory = join(dest, "memory");
    const index = join(memory, "MEMORY.md");
    runSetup(sharedBase(dest, "codex"));
    runSetup(sharedBase(dest, "antigravity"));
    if (c.editIndex) writeFileSync(index, readFileSync(index, "utf8") + "\n- my own note\n", "utf8");
    const agentsBefore = readFileSync(agents, "utf8");
    const indexBefore = readFileSync(index, "utf8");
    const memBefore = new Map(filesUnder(memory).filter((f) => f !== index).map((f) => [f, readFileSync(f, "utf8")]));
    assert.ok(memBefore.size > 0, `${label}: memory files laid`);

    const u1 = runVerb("uninstall", sharedBase(dest, c.firstOut));
    assert.deepEqual(u1.op?.conflicts, [], `${label}: no conflict`);
    assert.ok(existsSync(agents), `${label}: AGENTS.md stays`);
    assert.equal(readFileSync(agents, "utf8"), agentsBefore, `${label}: AGENTS.md byte-identical`);
    for (const [f, text] of memBefore) {
      assert.ok(existsSync(f), `${label}: ${f} stays`);
      assert.equal(readFileSync(f, "utf8"), text, `${label}: ${f} whole`);
    }
    for (const f of filesUnder(memory)) assert.notEqual(readFileSync(f, "utf8"), "", `${label}: ${f} is not empty`);
    if (c.firstOut === "codex" && !c.editIndex) {
      assert.ok(!existsSync(index), `${label}: the unedited index goes with the install that seeded it`);
    } else {
      assert.equal(readFileSync(index, "utf8"), indexBefore, `${label}: the index stays`);
    }

    runVerb("uninstall", sharedBase(dest, c.lastOut));
    assert.ok(!existsSync(agents), `${label}: AGENTS.md is gone`);
    if (c.editIndex) {
      assert.deepEqual(filesUnder(memory), [index], `${label}: only the user's edited index stays`);
    } else {
      assert.ok(!existsSync(memory), `${label}: memory/ is gone: ${JSON.stringify(filesUnder(memory))}`);
    }
    rmSync(dest, { recursive: true, force: true });
  }
});

test("doctor names the repair that works for found content that is gone", () => {
  // (i) the owner's text was edited
  {
    const dest = destDir();
    const agents = join(dest, "AGENTS.md");
    runSetup(sharedBase(dest, "codex"));
    runSetup(sharedBase(dest, "antigravity"));
    writeFileSync(agents, readFileSync(agents, "utf8").replace("Plan before code", "Plan before code, always"), "utf8");
    const doc = runVerb("doctor", sharedBase(dest, "antigravity"));
    const check = doc.verify?.checks.find((x) => x.name === "relied-on-content-present");
    assert.ok(check?.pass, "the check passes: " + JSON.stringify(check));
    assert.ok(
      doc.notes.includes(
        `${agents}: the codex install owns conduct's text here, and it is not the text this install expects: one of the two installs is on another version, or the text was edited. Run update for both installs; an edit then shows up as a conflict in that install's update.`,
      ),
      JSON.stringify(reliedNotes(doc.notes)),
    );
    const cu = runVerb("update", sharedBase(dest, "codex"));
    assert.ok(cu.notes.includes(`conflict: ${agents} (our markdown region was edited)`), JSON.stringify(cu.notes.filter((n) => /conflict/.test(n))));
    rmSync(dest, { recursive: true, force: true });
  }
  // (ii) found with no owner (a reinstall after a lost state), and the user deleted the block
  {
    const dest = destDir();
    const statePath = join(dest, "_state.json");
    const agents = join(dest, "AGENTS.md");
    runSetup(sharedBase(dest, "codex"));
    rmSync(statePath);
    runSetup(sharedBase(dest, "codex"));
    assert.equal(entryOf(statePath, "codex", agents)?.["origin"], "found");
    writeFileSync(agents, "# Mine\n", "utf8");
    const doc = runVerb("doctor", sharedBase(dest, "codex"));
    const check = doc.verify?.checks.find((x) => x.name === "relied-on-content-present");
    assert.ok(check && !check.pass, "the check fails: " + JSON.stringify(check));
    assert.ok(check!.detail.includes(agents) && check!.detail.includes("run update to write it"), check!.detail);
    assert.equal(exitCodeFor(doc), 1);
    runVerb("update", sharedBase(dest, "codex"));
    assert.ok(readFileSync(agents, "utf8").includes("Plan before code"), "the update writes the block");
    const doc2 = runVerb("doctor", sharedBase(dest, "codex"));
    assert.ok(doc2.verify?.allPass, "doctor passes: " + JSON.stringify(doc2.verify?.checks.filter((x) => !x.pass)));
    rmSync(dest, { recursive: true, force: true });
  }
});

// Codex, then antigravity found, then antigravity updated with the banner.
function bannerTakeover(): { dest: string; statePath: string; agents: string; codexOnly: string; codexEntry: Record<string, unknown> } {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const agents = join(dest, "AGENTS.md");
  runSetup(sharedBase(dest, "codex"));
  const codexOnly = readFileSync(agents, "utf8");
  const codexEntry = structuredClone(entryOf(statePath, "codex", agents));
  runSetup(sharedBase(dest, "antigravity", { hook: false }));
  runSetup(sharedBase(dest, "antigravity", { hook: true }));
  return { dest, statePath, agents, codexOnly, codexEntry };
}

test("a banner install after a found install takes over the rules: one copy, the banner lands, both doctors pass", async () => {
  const { AGENTS_BANNER } = await import("../emit/hooks.ts");
  const { dest, statePath, agents, codexOnly } = bannerTakeover();
  const text = readFileSync(agents, "utf8");
  assert.equal(count(text, AGENTS_BANNER), 1, "the banner once");
  assert.equal(count(text, "Plan before code"), count(codexOnly, "Plan before code"), "the rules once");
  const ag = entryOf(statePath, "antigravity", agents);
  assert.notEqual(ag["origin"], "found", JSON.stringify(ag["origin"]));
  assert.ok(String(ag.region["recordedText"]).startsWith(AGENTS_BANNER), "antigravity owns banner plus rules");
  assert.equal(entryOf(statePath, "codex", agents)["origin"], "found");
  const dc = runVerb("doctor", sharedBase(dest, "codex"));
  assert.ok(dc.verify?.allPass, "codex doctor: " + JSON.stringify(dc.verify?.checks.filter((x) => !x.pass)));
  const da = runVerb("doctor", sharedBase(dest, "antigravity"));
  assert.ok(da.verify?.allPass, "antigravity doctor: " + JSON.stringify(da.verify?.checks.filter((x) => !x.pass)));
  rmSync(dest, { recursive: true, force: true });
});

test("uninstalling the install that took over hands the contained text back", async () => {
  const { AGENTS_BANNER } = await import("../emit/hooks.ts");
  const { dest, statePath, agents, codexOnly, codexEntry } = bannerTakeover();
  assert.equal(entryOf(statePath, "codex", agents)["origin"], "found", "after the takeover codex relies on the text");
  const u = runVerb("uninstall", sharedBase(dest, "antigravity"));
  assert.ok(u.notes.some((n) => n.startsWith(`handed ${agents} to the codex install`)), JSON.stringify(u.notes.filter((n) => /handed/.test(n))));
  assert.ok(existsSync(agents), "AGENTS.md stays");
  const text = readFileSync(agents, "utf8");
  assert.ok(!text.includes(AGENTS_BANNER), "the banner is gone");
  assert.equal(text, codexOnly, "the rules stay once, as codex wrote them");
  const c = entryOf(statePath, "codex", agents);
  assert.equal(c["origin"], "written", "codex owns them again");
  assert.equal(c.region["separator"], (codexEntry["region"] as Record<string, unknown>)["separator"]);
  assert.equal(c["created"], codexEntry["created"]);
  runVerb("uninstall", sharedBase(dest, "codex"));
  assert.ok(!existsSync(agents), "AGENTS.md is gone");
  rmSync(dest, { recursive: true, force: true });
});

test("a personal install after an enterprise one in the same folder leaves the enterprise rules whole", () => {
  const ent = (dest: string, harness: string, profile: "personal" | "enterprise") =>
    sharedBase(dest, harness, { tokenMap: ENTERPRISE_TOKENS, profile });
  // enterprise first
  {
    const dest = destDir();
    const agents = join(dest, "AGENTS.md");
    runSetup(ent(dest, "antigravity", "enterprise"));
    const before = readFileSync(agents, "utf8");
    const r = runSetup(ent(dest, "codex", "personal"));
    const e = r.op?.record?.artifacts.find((a) => a.path === agents) as unknown as Record<string, unknown> | undefined;
    assert.equal(e?.["origin"], "found", JSON.stringify(e));
    // Task 8 (8.10, fact 34): the personal gate reads only the found block,
    // which holds no enterprise section, so it passes and keeps the record.
    assert.ok(r.verify?.allPass, "codex's gate passes: " + JSON.stringify(r.verify?.checks));
    assert.ok(
      readState(join(dest, "_state.json")).state.installs.some((i) => i.harness === "codex"),
      "codex's record is kept",
    );
    assert.equal(readFileSync(agents, "utf8"), before, "AGENTS.md byte-identical");
    rmSync(dest, { recursive: true, force: true });
  }
  // personal first
  {
    const dest = destDir();
    const statePath = join(dest, "_state.json");
    const agents = join(dest, "AGENTS.md");
    runSetup(ent(dest, "codex", "personal"));
    const personal = readFileSync(agents, "utf8");
    runSetup(ent(dest, "antigravity", "enterprise"));
    const text = readFileSync(agents, "utf8");
    assert.equal(count(text, "Plan before code"), count(personal, "Plan before code"), "one copy of the rules");
    assert.equal(count(text, "## Enterprise Conduct:"), 1, "the enterprise section once");
    const ag = entryOf(statePath, "antigravity", agents);
    assert.notEqual(ag["origin"], "found");
    assert.ok(String(ag.region["recordedText"]).includes("## Enterprise Conduct:"), "antigravity owns the enterprise block");
    assert.equal(entryOf(statePath, "codex", agents)["origin"], "found");
    rmSync(dest, { recursive: true, force: true });
  }
});

test("after a takeover, the former owner updating first waits, with one copy", async () => {
  const { AGENTS_BANNER } = await import("../emit/hooks.ts");
  const dest = destDir();
  const agents = join(dest, "AGENTS.md");
  runSetup(sharedBase(dest, "codex"));
  runSetup(sharedBase(dest, "antigravity", { hook: true }));
  const rulesOnce = count(readFileSync(agents, "utf8"), "Plan before code");
  const changed = { ...TOKENS, USER_FOCUS: "building other things" };
  const cu = runSetup(sharedBase(dest, "codex", { tokenMap: changed }));
  const t1 = readFileSync(agents, "utf8");
  assert.ok(!t1.includes("building other things"), "no insert");
  assert.equal(count(t1, "Plan before code"), rulesOnce, "one copy of the rules");
  assert.ok(cu.notes.some((n) => /is on an older version; update that install/.test(n)), JSON.stringify(reliedNotes(cu.notes)));
  runSetup(sharedBase(dest, "antigravity", { hook: true, tokenMap: changed }));
  const t2 = readFileSync(agents, "utf8");
  assert.equal(count(t2, "building other things"), 1, "the new text once");
  assert.equal(count(t2, "Plan before code"), rulesOnce, "still one copy");
  assert.equal(count(t2, AGENTS_BANNER), 1, "the banner once");
  const dc = runVerb("doctor", sharedBase(dest, "codex", { tokenMap: changed }));
  assert.ok(dc.verify?.allPass, "codex doctor: " + JSON.stringify(dc.verify?.checks.filter((x) => !x.pass)));
  assert.deepEqual(reliedNotes(dc.notes), [], "no note");
  rmSync(dest, { recursive: true, force: true });
});

// --- ownership model Task 5: adopt after a lost state file ---

test("adopt passes from the input to the lifecycle, and uninstall then leaves no empty files", () => {
  const dest = destDir();
  // The state (and the uninstall's backups beside it) live outside the root,
  // so after uninstall the root holds no file at all.
  const stateDir = mkdtempSync(join(tmpdir(), "cp-state-"));
  const statePath = join(stateDir, "_state.json");
  // recall is accepted so the codex config is part of the install (verifyMcp
  // false: nothing is started).
  const base = (extra: Record<string, unknown> = {}) =>
    sharedBase(dest, "codex", { acceptedTools: ["recall"], statePath, ...extra });
  runSetup(base());
  assert.ok(existsSync(join(dest, ".codex", "config.toml")), "the config is written");
  rmSync(statePath); // the state file is lost
  const r = runSetup(base({ adopt: true }));
  assert.ok(r.verify?.allPass, "gate passes: " + JSON.stringify(r.verify?.checks.filter((x) => !x.pass)));
  assert.deepEqual(r.notes.filter((n) => n.startsWith("found:")), [], "no found note");
  const rec = readState(statePath).state.installs.find((i) => i.harness === "codex");
  assert.ok(rec && rec.artifacts.length > 0, "a record");
  const off = rec!.artifacts.filter((a) => a.origin !== "adopted" || a.created !== true);
  assert.deepEqual(
    off.map((a) => ({ path: a.path, origin: a.origin, created: a.created })),
    [],
    "every entry adopted and created",
  );
  runVerb("uninstall", base());
  assert.deepEqual(filesUnder(dest), [], "no file stays under the root");
  rmSync(dest, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

test("adopt after a lost state, two harnesses sharing AGENTS.md: one banner, both recorded, the file goes", () => {
  for (const [label, first, second, firstOut] of [
    ["codex adopts first, antigravity out first", "codex", "antigravity", "antigravity"],
    ["codex adopts first, codex out first", "codex", "antigravity", "codex"],
    ["antigravity adopts first", "antigravity", "codex", "antigravity"],
  ] as const) {
    const dest = destDir();
    const stateDir = mkdtempSync(join(tmpdir(), "cp-state-"));
    const statePath = join(stateDir, "_state.json");
    const agents = join(dest, "AGENTS.md");
    const base = (harness: string, extra: Record<string, unknown> = {}) =>
      sharedBase(dest, harness, { statePath, ...(harness === "antigravity" ? { hook: true } : {}), ...extra });
    runSetup(base("codex"));
    runSetup(base("antigravity"));
    const laid = readFileSync(agents, "utf8");
    const banner = laid.split("\n")[0]!;
    assert.ok(banner.startsWith("> "), `${label}: the banner leads the file`);
    rmSync(statePath); // the state file is lost
    runSetup(base(first, { adopt: true }));
    runSetup(base(second, { adopt: true }));
    const after = readFileSync(agents, "utf8");
    assert.equal(count(after, banner), 1, `${label}: one banner`);
    assert.equal(after, laid, `${label}: AGENTS.md as it was`);
    const installs = readState(statePath).state.installs.map((i) => i.harness).sort();
    assert.deepEqual(installs, ["antigravity", "codex"], `${label}: both recorded`);
    assert.equal(entryOf(statePath, "antigravity", agents)?.["origin"], "adopted", `${label}: antigravity owns the banner block`);
    assert.equal(entryOf(statePath, "codex", agents)?.["origin"], "found", `${label}: codex relies on it`);
    runVerb("uninstall", base(firstOut));
    runVerb("uninstall", base(firstOut === "codex" ? "antigravity" : "codex"));
    assert.ok(!existsSync(agents), `${label}: AGENTS.md is gone: ${existsSync(agents) ? JSON.stringify(readFileSync(agents, "utf8")) : ""}`);
    rmSync(dest, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// --- one release rule for the hook launcher (ownership model, Task 6) ---

function launcherBase(dest: string, statePath: string, harness: string, extra: Record<string, unknown> = {}) {
  return sharedBase(dest, harness, { statePath, hook: true, ...extra });
}

test("a rolled-back install leaves no launcher behind", () => {
  const dest = destDir();
  const stateDir = mkdtempSync(join(tmpdir(), "cp-state-"));
  const statePath = join(stateDir, "_state.json");
  const tokens: Record<string, string> = { ...TOKENS };
  delete tokens.TASK_TRACKER; // leaves {{TASK_TRACKER}} unfilled: the gate fails
  const r = runSetup(launcherBase(dest, statePath, "claude", { tokenMap: tokens }));
  assert.equal(r.verify?.allPass, false, "the gate fails: " + JSON.stringify(r.verify?.checks.filter((c) => !c.pass)));
  assert.ok(!existsSync(join(dest, ".conduct-platform")), "no .conduct-platform under the root: " + JSON.stringify(filesUnder(dest)));
  assert.ok(
    r.notes.includes("verification gate failed; rolled back the install."),
    "the gate-fail note: " + JSON.stringify(r.notes.filter((n) => /verification gate/.test(n))),
  );
  rmSync(dest, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

test("uninstalling one hook harness keeps the launcher another install uses", () => {
  const dest = destDir();
  const stateDir = mkdtempSync(join(tmpdir(), "cp-state-"));
  const statePath = join(stateDir, "_state.json");
  const hooksDir = join(dest, ".conduct-platform", "hooks");
  runSetup(launcherBase(dest, statePath, "claude"));
  runSetup(launcherBase(dest, statePath, "gemini"));
  const u1 = runVerb("uninstall", launcherBase(dest, statePath, "claude"));
  assert.ok(existsSync(join(hooksDir, "run-hook.cmd")), "run-hook.cmd stays for gemini");
  assert.ok(existsSync(join(hooksDir, "session-start")), "session-start stays for gemini");
  assert.ok(
    u1.notes.includes("hook launcher kept: the gemini install(s) in this folder still use it"),
    "the note names gemini: " + JSON.stringify(u1.notes.filter((n) => /launcher/.test(n))),
  );
  runVerb("uninstall", launcherBase(dest, statePath, "gemini"));
  assert.ok(!existsSync(join(dest, ".conduct-platform")), "the launcher folder is gone: " + JSON.stringify(filesUnder(dest)));
  rmSync(dest, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

test("a rollback keeps a launcher another install uses", () => {
  // Guard: passes before the release rule (the gate-fail branch never touched
  // the launcher); fails against a release that ignores other installs.
  const dest = destDir();
  const stateDir = mkdtempSync(join(tmpdir(), "cp-state-"));
  const statePath = join(stateDir, "_state.json");
  const hooksDir = join(dest, ".conduct-platform", "hooks");
  const g = runSetup(launcherBase(dest, statePath, "gemini"));
  assert.ok(g.verify?.allPass, "gemini installs: " + JSON.stringify(g.verify?.checks.filter((c) => !c.pass)));
  const tokens: Record<string, string> = { ...TOKENS };
  delete tokens.TASK_TRACKER;
  const r = runSetup(launcherBase(dest, statePath, "claude", { tokenMap: tokens }));
  assert.equal(r.verify?.allPass, false, "the claude gate fails");
  assert.ok(existsSync(join(hooksDir, "run-hook.cmd")), "run-hook.cmd stays for gemini");
  assert.ok(existsSync(join(hooksDir, "session-start")), "session-start stays for gemini");
  rmSync(dest, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

test("doctor flags a missing launcher for a wired hook", () => {
  const dest = destDir();
  const stateDir = mkdtempSync(join(tmpdir(), "cp-state-"));
  const statePath = join(stateDir, "_state.json");
  const base = launcherBase(dest, statePath, "claude"); // acceptedTools: [] (doctor starts nothing)
  const r = runSetup(base);
  assert.ok(r.verify?.allPass, "installs: " + JSON.stringify(r.verify?.checks.filter((c) => !c.pass)));
  rmSync(join(dest, ".conduct-platform", "hooks", "session-start"));
  const doc = runVerb("doctor", base);
  const check = doc.verify?.checks.find((c) => c.name === "hook-launcher-present");
  assert.ok(check, "the check runs: " + JSON.stringify(doc.verify?.checks.map((c) => c.name)));
  assert.equal(check.pass, false, "it fails: " + check.detail);
  assert.ok(/session-start/.test(check.detail), "it names the missing file: " + check.detail);
  assert.equal(exitCodeFor(doc), 1, "exit 1");
  rmSync(dest, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

// --- ownership model Task 8: the gate and doctor check only conduct's own content (Decision 11) ---

const USER_HOME_LINE = "My shell snippet: export PATH=${HOME}/bin:$PATH";

test("a user's own ${HOME} in AGENTS.md neither fails the gate nor rolls back", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const agents = join(dest, "AGENTS.md");
  writeFileSync(agents, "# Mine\n\n" + USER_HOME_LINE + "\n", "utf8");
  const r = runSetup(sharedBase(dest, "codex"));
  assert.ok(r.verify?.allPass, "gate passes: " + JSON.stringify(r.verify?.checks.filter((c) => !c.pass)));
  assert.equal(readState(statePath).state.installs.length, 1, "one install recorded");
  const text = readFileSync(agents, "utf8");
  assert.ok(text.startsWith("# Mine\n\n" + USER_HOME_LINE + "\n"), "the user's line stays first");
  assert.ok(text.indexOf(USER_HOME_LINE) < text.indexOf("Plan before code"), "above conduct's text");
  rmSync(dest, { recursive: true, force: true });
});

test("a user's own dead relative link in AGENTS.md neither fails the gate nor rolls back", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const agents = join(dest, "AGENTS.md");
  const mine = "# Mine\n\nSee [the guide](docs/guide.md), which I have not written yet.\n";
  writeFileSync(agents, mine, "utf8");
  const r = runSetup(sharedBase(dest, "codex"));
  assert.ok(r.verify?.allPass, "gate passes: " + JSON.stringify(r.verify?.checks.filter((c) => !c.pass)));
  assert.equal(readState(statePath).state.installs.length, 1, "one install recorded");
  assert.ok(readFileSync(agents, "utf8").startsWith(mine), "the user's text stays");
  rmSync(dest, { recursive: true, force: true });
});

test("a user's own ${HOME} in .claude/settings.json does not roll back a hook install", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const settings = join(dest, ".claude", "settings.json");
  mkdirSync(dirname(settings), { recursive: true });
  writeFileSync(
    settings,
    JSON.stringify({ statusLine: { type: "command", command: "${HOME}/bin/status" } }, null, 2) + "\n",
    "utf8",
  );
  const r = runSetup(sharedBase(dest, "claude", { hook: true }));
  assert.ok(r.verify?.allPass, "gate passes: " + JSON.stringify(r.verify?.checks.filter((c) => !c.pass)));
  assert.ok(r.notes.some((n) => /^hook: native SessionStart wired/.test(n)), JSON.stringify(r.notes.filter((n) => /hook/.test(n))));
  assert.equal(readState(statePath).state.installs.length, 1, "one install recorded");
  const cfg = JSON.parse(readFileSync(settings, "utf8")) as { statusLine?: { command?: string } };
  assert.equal(cfg.statusLine?.command, "${HOME}/bin/status", "the user's entry stays");
  rmSync(dest, { recursive: true, force: true });
});

// Codex into an empty folder, then the user writes a line holding ${HOME}
// above conduct's text in AGENTS.md.
function installThenUserLine(dest: string): string {
  const agents = join(dest, "AGENTS.md");
  const r = runSetup(sharedBase(dest, "codex"));
  assert.ok(r.verify?.allPass, "install passes: " + JSON.stringify(r.verify?.checks.filter((c) => !c.pass)));
  writeFileSync(agents, USER_HOME_LINE + "\n\n" + readFileSync(agents, "utf8"), "utf8");
  return agents;
}

test("an update after the user adds ${HOME} to their own text keeps the install", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const agents = installThenUserLine(dest);
  const recBefore = readState(statePath).state.installs.find((i) => i.harness === "codex");
  const u = runVerb("update", sharedBase(dest, "codex"));
  assert.ok(u.verify?.allPass, "gate passes: " + JSON.stringify(u.verify?.checks.filter((c) => !c.pass)));
  assert.ok(!u.notes.some((n) => /rolled back/.test(n)), JSON.stringify(u.notes.filter((n) => /rolled back/.test(n))));
  const rec = readState(statePath).state.installs.find((i) => i.harness === "codex");
  assert.ok(rec, "the record stays");
  assert.equal(rec.artifacts.length, recBefore?.artifacts.length, "every entry stays");
  const entry = rec.artifacts.find((a) => a.path === agents);
  assert.ok((entry?.region.recordedText ?? "").includes("Plan before code"), "conduct still owns its text");
  assert.ok(readFileSync(agents, "utf8").startsWith(USER_HOME_LINE + "\n"), "the user's line stays");
  rmSync(dest, { recursive: true, force: true });
});

test("doctor passes over a user's own ${HOME}", () => {
  const dest = destDir();
  installThenUserLine(dest);
  runVerb("update", sharedBase(dest, "codex"));
  const doc = runVerb("doctor", sharedBase(dest, "codex")); // acceptedTools: [] (doctor starts nothing)
  assert.ok(doc.verify?.allPass, "doctor passes: " + JSON.stringify(doc.verify?.checks.filter((c) => !c.pass)));
  assert.equal(exitCodeFor(doc), 0);
  rmSync(dest, { recursive: true, force: true });
});

test("enterprise: the gate still finds the boundary section in conduct's text", () => {
  const dest = destDir();
  const agents = join(dest, "AGENTS.md");
  writeFileSync(agents, "# Mine\n\nMy own notes.\n", "utf8");
  const r = runSetup(sharedBase(dest, "claude", { tokenMap: ENTERPRISE_TOKENS, profile: "enterprise" }));
  const check = r.verify?.checks.find((c) => c.name === "enterprise-content-matches-profile");
  assert.ok(check?.pass, "the section and the detail file are found in conduct's text: " + JSON.stringify(check));
  assert.equal(check?.detail, "enterprise: section present, detail file present");
  assert.ok(r.verify?.allPass, "gate green: " + JSON.stringify(r.verify?.checks.filter((c) => !c.pass)));
  rmSync(dest, { recursive: true, force: true });
});

test("doctor reads a legacy config record's own keys from the file, and never the user's", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const base = sharedBase(dest, "codex");
  const r = runSetup(base);
  assert.ok(r.verify?.allPass, "install passes: " + JSON.stringify(r.verify?.checks.filter((c) => !c.pass)));
  // A config entry from before recordedJson: conduct owns conduct.note, whose
  // value on disk holds a leftover token; the user's own key holds ${HOME}.
  const legacy = join(dest, "legacy.json");
  writeFileSync(
    legacy,
    JSON.stringify({ conduct: { note: "Operator: {{USER_NAME}}" }, mine: "${HOME}/bin" }, null, 2) + "\n",
    "utf8",
  );
  const { state } = readState(statePath);
  const rec = state.installs.find((i) => i.harness === "codex")!;
  rec.artifacts.push({
    path: legacy,
    format: "json",
    sha256: "0".repeat(64),
    region: { format: "json", keyPaths: ["conduct.note"], hash: "0".repeat(64) },
    writtenAndVerified: true,
    created: false,
  });
  writeState(state, statePath);
  const doc = runVerb("doctor", base); // acceptedTools: [] (doctor starts nothing)
  const tokens = doc.verify?.checks.find((c) => c.name === "no-leftover-tokens");
  assert.equal(tokens?.pass, false, "the leftover token at conduct's key fails: " + JSON.stringify(tokens));
  assert.ok(/legacy\.json \{\{USER_NAME\}\}/.test(tokens?.detail ?? ""), tokens?.detail);
  const markers = doc.verify?.checks.find((c) => c.name === "no-residual-markers");
  assert.equal(markers?.pass, true, "the user's own ${HOME} is not read: " + JSON.stringify(markers));
  assert.equal(exitCodeFor(doc), 1);
  rmSync(dest, { recursive: true, force: true });
});

test("enterprise: a found install waiting for the owner (rule (b)) passes its update's gate", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const agents = join(dest, "AGENTS.md");
  const ent = (harness: string, tokenMap = ENTERPRISE_TOKENS) =>
    sharedBase(dest, harness, { tokenMap, profile: "enterprise" });
  const c = runSetup(ent("claude"));
  assert.ok(c.verify?.allPass, "claude: " + JSON.stringify(c.verify?.checks.filter((x) => !x.pass)));
  const x = runSetup(ent("codex"));
  assert.ok(x.verify?.allPass, "codex: " + JSON.stringify(x.verify?.checks.filter((y) => !y.pass)));
  assert.equal(entryOf(statePath, "codex", agents)["origin"], "found");
  const before = readFileSync(agents, "utf8");
  // A changed token stands in for a newer release: codex's block changes,
  // claude (the owner) stays behind, so codex waits and writes nothing there.
  const u = runVerb("update", ent("codex", { ...ENTERPRISE_TOKENS, ORG_NAME: "ExampleOrg2" }));
  assert.ok(u.verify?.allPass, "the waiting update passes: " + JSON.stringify(u.verify?.checks.filter((y) => !y.pass)));
  assert.ok(!u.notes.some((n) => /rolled back/.test(n)), JSON.stringify(u.notes.filter((n) => /rolled back/.test(n))));
  assert.ok(entryOf(statePath, "codex", agents).region["waitingOn"], "codex waits under rule (b)");
  assert.deepEqual(
    readState(statePath).state.installs.map((i) => i.harness).sort(),
    ["claude", "codex"],
    "both installs remain",
  );
  assert.equal(readFileSync(agents, "utf8"), before, "AGENTS.md unchanged");
  rmSync(dest, { recursive: true, force: true });
});

test("a personal install waiting under rule (b) for an enterprise owner passes its gate and doctor", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const agents = join(dest, "AGENTS.md");
  const ent = runSetup(sharedBase(dest, "antigravity", { tokenMap: ENTERPRISE_TOKENS, profile: "enterprise" }));
  assert.ok(ent.verify?.allPass, "antigravity: " + JSON.stringify(ent.verify?.checks.filter((x) => !x.pass)));
  const personal = (tokenMap: Record<string, string>) => sharedBase(dest, "codex", { tokenMap, profile: "personal" });
  const x = runSetup(personal(ENTERPRISE_TOKENS));
  assert.ok(x.verify?.allPass, "codex: " + JSON.stringify(x.verify?.checks.filter((y) => !y.pass)));
  assert.equal(entryOf(statePath, "codex", agents)["origin"], "found");
  const before = readFileSync(agents, "utf8");
  // A changed token stands in for a newer release: codex's block changes,
  // the enterprise owner stays behind, so codex waits and writes nothing there.
  const u = runVerb("update", personal({ ...ENTERPRISE_TOKENS, USER_NAME: "Example2" }));
  assert.ok(u.verify?.allPass, "the waiting update passes: " + JSON.stringify(u.verify?.checks.filter((y) => !y.pass)));
  assert.ok(!u.notes.some((n) => /rolled back/.test(n)), JSON.stringify(u.notes.filter((n) => /rolled back/.test(n))));
  assert.ok(entryOf(statePath, "codex", agents).region["waitingOn"], "codex waits under rule (b)");
  assert.deepEqual(
    readState(statePath).state.installs.map((i) => i.harness).sort(),
    ["antigravity", "codex"],
    "both installs remain",
  );
  assert.equal(readFileSync(agents, "utf8"), before, "AGENTS.md unchanged");
  const doc = runVerb("doctor", personal({ ...ENTERPRISE_TOKENS, USER_NAME: "Example2" })); // acceptedTools: []
  assert.ok(doc.verify?.allPass, "doctor passes: " + JSON.stringify(doc.verify?.checks.filter((y) => !y.pass)));
  rmSync(dest, { recursive: true, force: true });
});

// --- final review fix pass: I1 (enterprise AGENTS.md in conflict) and I2 (roots spelled differently) ---

test("enterprise: resume after an unconfirmed AGENTS.md write keeps the install, and keep leaves one copy of the rules", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const agents = join(dest, "AGENTS.md");
  writeFileSync(agents, "# Mine\n", "utf8");
  const base = sharedBase(dest, "codex", { tokenMap: ENTERPRISE_TOKENS, profile: "enterprise" });
  const hooks = { afterFileWrite: (p: string): void => { if (p === agents) throw CRASH; } };
  assert.equal(crashed(() => runVerb("install", { ...base, lifecycleTestHooks: hooks })), true, "the crash hook threw");
  const landed = readFileSync(agents, "utf8");
  assert.ok(landed.includes("## Enterprise Conduct:"), "the write landed with the section");
  writeFileSync(agents, landed.replace("Plan before code", "Plan before code, my way"), "utf8");
  const r1 = runVerb("resume", base);
  assert.ok(!r1.notes.some((n) => /rolled back/.test(n)), "no rollback: " + JSON.stringify(r1.verify?.checks.filter((c) => !c.pass)));
  const check = r1.verify?.checks.find((c) => c.name === "enterprise-content-matches-profile");
  assert.ok(check?.pass, "the section is found in the file: " + JSON.stringify(check));
  assert.ok(r1.notes.some((n) => /could not be confirmed/.test(n) && n.includes('"keep"')), JSON.stringify(r1.notes));
  assert.ok(r1.op?.conflicts.includes(agents), "op.conflicts holds AGENTS.md");
  assert.ok(readState(statePath).state.installs.some((i) => i.harness === "codex"), "the install stays");
  const r2 = runVerb("resume", { ...base, keep: ["AGENTS.md"] });
  assert.ok(r2.verify?.allPass, "keep passes the gate: " + JSON.stringify(r2.verify?.checks.filter((c) => !c.pass)));
  assert.equal(exitCodeFor(r2), 0);
  const text = readFileSync(agents, "utf8");
  assert.equal(count(text, "## Enterprise Conduct:"), 1, "the enterprise section once");
  assert.equal(count(text, "Plan before code"), 1, "the rules once");
  assert.ok(text.includes("Plan before code, my way"), "the user's edited copy stays");
  rmSync(dest, { recursive: true, force: true });
});

test("enterprise: an update after the user edits a word in conduct's AGENTS.md block reports the conflict and keeps the install", () => {
  const dest = destDir();
  const statePath = join(dest, "_state.json");
  const agents = join(dest, "AGENTS.md");
  const base = sharedBase(dest, "codex", { tokenMap: ENTERPRISE_TOKENS, profile: "enterprise" });
  const r0 = runVerb("install", base);
  assert.equal(exitCodeFor(r0), 0, "install: " + JSON.stringify(r0.verify?.checks.filter((c) => !c.pass)));
  writeFileSync(agents, readFileSync(agents, "utf8").replace("Plan before code", "Plan before code, my way"), "utf8");
  const r1 = runVerb("update", base);
  assert.ok(!r1.notes.some((n) => /rolled back/.test(n)), "no rollback: " + JSON.stringify(r1.verify?.checks.filter((c) => !c.pass)));
  assert.ok(r1.verify?.allPass, "the gate passes: " + JSON.stringify(r1.verify?.checks.filter((c) => !c.pass)));
  assert.ok(r1.notes.includes(`conflict: ${agents} (our markdown region was edited)`), JSON.stringify(r1.notes));
  assert.ok(r1.op?.conflicts.includes(agents), "op.conflicts holds AGENTS.md");
  assert.equal(exitCodeFor(r1), 3);
  const rec = readState(statePath).state.installs.find((i) => i.harness === "codex");
  assert.ok(rec?.commitPoint, "the record is kept");
  assert.ok(existsSync(join(dest, "memory")), "the memory files stay");
  const doc = runVerb("doctor", base); // acceptedTools: []
  const dcheck = doc.verify?.checks.find((c) => c.name === "enterprise-content-matches-profile");
  assert.ok(dcheck?.pass, "doctor finds the section: " + JSON.stringify(dcheck));
  rmSync(dest, { recursive: true, force: true });
});

test("uninstalling one hook harness keeps the launcher an install whose root has a trailing separator uses", () => {
  const dest = destDir();
  const stateDir = mkdtempSync(join(tmpdir(), "cp-state-"));
  const statePath = join(stateDir, "_state.json");
  const hooksDir = join(dest, ".conduct-platform", "hooks");
  const alt = dest + sep; // the same folder, spelled with a trailing separator
  runSetup(launcherBase(dest, statePath, "claude"));
  const g = runSetup(launcherBase(alt, statePath, "gemini"));
  assert.ok(g.verify?.allPass, "gemini installs: " + JSON.stringify(g.verify?.checks.filter((c) => !c.pass)));
  const u1 = runVerb("uninstall", launcherBase(dest, statePath, "claude"));
  assert.ok(existsSync(join(hooksDir, "run-hook.cmd")), "run-hook.cmd stays for gemini");
  assert.ok(existsSync(join(hooksDir, "session-start")), "session-start stays for gemini");
  assert.ok(
    u1.notes.includes("hook launcher kept: the gemini install(s) in this folder still use it"),
    "the note names gemini: " + JSON.stringify(u1.notes.filter((n) => /launcher/.test(n))),
  );
  runVerb("uninstall", launcherBase(alt, statePath, "gemini"));
  assert.ok(!existsSync(join(dest, ".conduct-platform")), "the launcher folder is gone: " + JSON.stringify(filesUnder(dest)));
  rmSync(dest, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

// --- item 3: opt-in safety settings (Claude Code) ---

test("enterprise plus hook: one settings file with env, enabledMcpjsonServers, permissions.ask [WebFetch, WebSearch] and hooks", () => {
  const dest = destDir();
  const stateDir = mkdtempSync(join(tmpdir(), "cp-state-"));
  const r = runSetup({
    root: dest, scope: "project", harness: "claude", tokenMap: ENTERPRISE_TOKENS,
    tiers: ["core"], acceptedTools: [], committedAt: "2026-06-16",
    packageRoot: REPO, statePath: join(stateDir, "_state.json"), emitRunner: FAIL_RUNNER, verifyMcp: false,
    profile: "enterprise", hook: true,
  });
  assert.ok(r.verify?.allPass, "green: " + JSON.stringify(r.verify?.checks.filter((c) => !c.pass)));
  const cfg = JSON.parse(readFileSync(join(dest, ".claude", "settings.json"), "utf8"));
  assert.deepEqual(Object.keys(cfg).sort(), ["enabledMcpjsonServers", "env", "hooks", "permissions"]);
  assert.deepEqual(cfg.permissions, { ask: ["WebFetch", "WebSearch"] });
  assert.deepEqual(cfg.enabledMcpjsonServers, []);
  assert.equal(cfg.env.DISABLE_TELEMETRY, "1");
  assert.ok(r.notes.some((n) => n.startsWith("hook: native SessionStart wired (claude)")), "hook wired: " + JSON.stringify(r.notes));
  rmSync(dest, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

const SAFETY_ALL = { attribution: "hide" as const, ruleFileAsk: true, gitAsk: true, envDeny: true };
const FALLBACK_RULE_ASKS = ["Edit(/.claude/settings.json)", "Edit(/AGENTS.md)", "Edit(/memory/feedback_*.md)", "Edit(/memory/user_*.md)"];

interface SafetyScratch {
  dest: string;
  statePath: string;
  settings: string;
  base: (extra?: Record<string, unknown>) => Parameters<typeof runSetup>[0];
  done: () => void;
}
function safetyScratch(tokenMap: Record<string, string> = TOKENS): SafetyScratch {
  const dest = destDir();
  const stateDir = mkdtempSync(join(tmpdir(), "cp-state-"));
  const statePath = join(stateDir, "_state.json");
  return {
    dest,
    statePath,
    settings: join(dest, ".claude", "settings.json"),
    base: (extra = {}) =>
      ({
        root: dest, scope: "project", harness: "claude", tokenMap, tiers: ["core"], acceptedTools: [],
        committedAt: "2026-06-16", packageRoot: REPO, statePath, emitRunner: FAIL_RUNNER, verifyMcp: false,
        ...extra,
      }) as Parameters<typeof runSetup>[0],
    done: () => {
      rmSync(dest, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}
function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, "utf8"));
}
function seedSettings(s: SafetyScratch, obj: unknown): void {
  mkdirSync(dirname(s.settings), { recursive: true });
  writeFileSync(s.settings, JSON.stringify(obj, null, 2) + "\n", "utf8");
}
function settingsEntry(s: SafetyScratch) {
  return readState(s.statePath).state.installs.find((i) => i.root === s.dest)?.artifacts.find((a) => a.path === s.settings);
}
function green(r: ReturnType<typeof runSetup>, label = ""): void {
  assert.deepEqual(r.errors, [], label + " errors");
  assert.ok(r.verify?.allPass, label + " green: " + JSON.stringify(r.verify?.checks.filter((c) => !c.pass)));
  assert.ok(!r.notes.some((n) => /rolled back/.test(n)), label + " no rollback: " + JSON.stringify(r.notes));
}

test("safety: absent leaves a personal install byte-identical", () => {
  const s = safetyScratch();
  const r = runSetup(s.base());
  green(r);
  assert.ok(!existsSync(join(s.dest, ".claude")), "no .claude folder");
  assert.ok(!r.notes.some((n) => n.startsWith("safety:")), "no safety note");
  assert.equal((recordOf(s.statePath, s.dest) as { safety?: unknown }).safety, undefined, "nothing recorded");
  s.done();
});

test("safety: every item into an empty root writes the exact fragment", () => {
  const s = safetyScratch();
  const r = runSetup(s.base({ safety: SAFETY_ALL }));
  green(r);
  const cfg = readJson(s.settings);
  const ask = [...FALLBACK_RULE_ASKS, ...GIT_RULES_T];
  assert.deepEqual(cfg.permissions.ask, ask);
  assert.deepEqual(cfg.permissions.deny, ["Read(**/.env)", "Read(**/.env.*)"]);
  assert.deepEqual(cfg.attribution, { commit: "", pr: "", sessionUrl: false });
  const entry = settingsEntry(s)!;
  assert.deepEqual([...(entry.region.keyPaths ?? [])].sort(), ["attribution.commit", "attribution.pr", "attribution.sessionUrl"]);
  assert.deepEqual(entry.region.elements, [
    { path: "permissions.ask", values: ask, declined: [], createdArray: true },
    { path: "permissions.deny", values: ["Read(**/.env)", "Read(**/.env.*)"], declined: [], createdArray: true },
  ]);
  assert.deepEqual(entry.region.createdParents, ["permissions"]);
  assert.deepEqual((recordOf(s.statePath, s.dest) as { safety?: unknown }).safety, SAFETY_ALL);
  const installed = ["AGENTS.md", "memory/feedback_x.md", "memory/user_x.md"];
  const lines = safetyNoteLines(SAFETY_ALL, installed, (r.op?.elements ?? []).filter((o) => o.file === s.settings), entry.region.elements ?? []);
  assert.equal(lines.length, 3);
  for (const l of lines) assert.ok(r.notes.includes(l), "note present: " + l + " in " + JSON.stringify(r.notes));
  s.done();
});

test("safety: memory/MEMORY.md and the scaffold state get no ask rule", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: { ruleFileAsk: true } })));
  const ask: string[] = readJson(s.settings).permissions.ask;
  assert.deepEqual(ask, FALLBACK_RULE_ASKS);
  assert.ok(!ask.some((a) => /MEMORY|sessions|wiki/.test(a)), JSON.stringify(ask));
  s.done();
});

test("safety: a user's attribution false or own text is kept, with the note, and no attribution key is added", () => {
  for (const mine of [false, { commit: "mine", pr: "mine too" }]) {
    const s = safetyScratch();
    seedSettings(s, { attribution: mine });
    const r = runSetup(s.base({ safety: { attribution: "hide" } }));
    green(r, JSON.stringify(mine));
    assert.deepEqual(readJson(s.settings), { attribution: mine });
    assert.ok(r.notes.includes("safety: kept your attribution setting in .claude/settings.json; conduct wrote none"), JSON.stringify(r.notes));
    assert.ok(!(settingsEntry(s)?.region.keyPaths ?? []).some((k) => k.startsWith("attribution")), "owns no attribution key");
    s.done();
  }
});

test("safety: a user's attribution { sessionUrl: false } is kept, and the note names commit and pr as getting default text", () => {
  const s = safetyScratch();
  seedSettings(s, { attribution: { sessionUrl: false } });
  const r = runSetup(s.base({ safety: { attribution: "hide" } }));
  green(r);
  assert.deepEqual(readJson(s.settings), { attribution: { sessionUrl: false } });
  assert.ok(
    r.notes.includes(
      "safety: kept your attribution setting in .claude/settings.json; conduct wrote none; Claude Code adds its default text for commit and pr",
    ),
    JSON.stringify(r.notes),
  );
  s.done();
});

test("safety: includeCoAuthoredBy alone does not block attribution", () => {
  const s = safetyScratch();
  seedSettings(s, { includeCoAuthoredBy: false });
  green(runSetup(s.base({ safety: { attribution: "hide" } })));
  assert.deepEqual(readJson(s.settings), { includeCoAuthoredBy: false, attribution: { commit: "", pr: "", sessionUrl: false } });
  s.done();
});

test("safety: an update without the field reuses the recorded selection", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: { envDeny: true } })));
  const u = runVerb("update", s.base());
  green(u);
  assert.deepEqual(readJson(s.settings).permissions.deny, ["Read(**/.env)", "Read(**/.env.*)"]);
  assert.deepEqual((recordOf(s.statePath, s.dest) as { safety?: unknown }).safety, { envDeny: true });
  assert.ok(u.notes.includes("safety: envDeny: 2 of 2 rule(s) in place"), JSON.stringify(u.notes));
  s.done();
});

test("safety: an update that drops attribution removes its three keys and notes each", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: { attribution: "hide", envDeny: true } })));
  const u = runVerb("update", s.base({ safety: { envDeny: true } }));
  green(u);
  const cfg = readJson(s.settings);
  assert.equal(cfg.attribution, undefined);
  assert.deepEqual(cfg.permissions.deny, ["Read(**/.env)", "Read(**/.env.*)"]);
  for (const k of ["commit", "pr", "sessionUrl"]) {
    assert.ok(u.notes.includes(`safety: removed attribution.${k} from ${s.settings}`), JSON.stringify(u.notes));
  }
  assert.ok(!u.notes.some((n) => n.startsWith("enterprise:")), JSON.stringify(u.notes));
  assert.ok(!(settingsEntry(s)?.region.keyPaths ?? []).some((k) => k.startsWith("attribution")), "no attribution key owned");
  s.done();
});

test("safety: an update that drops attribution keeps a value the user changed since, with the note", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: { attribution: "hide", envDeny: true } })));
  const cfg0 = readJson(s.settings);
  cfg0.attribution.commit = "mine";
  writeFileSync(s.settings, JSON.stringify(cfg0, null, 2) + "\n", "utf8");
  const u = runVerb("update", s.base({ safety: { envDeny: true } }));
  green(u);
  assert.deepEqual(readJson(s.settings).attribution, { commit: "mine" });
  assert.ok(
    u.notes.includes(`safety: you changed attribution.commit in ${s.settings}, so it stays; it is yours now`),
    JSON.stringify(u.notes),
  );
  assert.ok(!u.notes.some((n) => n.startsWith("enterprise:")), JSON.stringify(u.notes));
  s.done();
});

test("safety: enterprise plus a dropped attribution words each removal by its source", () => {
  const s = safetyScratch(ENTERPRISE_TOKENS);
  green(runSetup(s.base({ profile: "enterprise", safety: { attribution: "hide" } })));
  // The Claude fallback wires no MCP server, so give the prior record an
  // owned server entry the org does not clear (context7 is third-party).
  const mcp = join(s.dest, ".mcp.json");
  const server = { command: "npx", args: ["-y", "context7"] };
  writeFileSync(mcp, JSON.stringify({ mcpServers: { context7: server } }, null, 2) + "\n", "utf8");
  const loaded = readState(s.statePath);
  const rec = loaded.state.installs.find((i) => i.root === s.dest)!;
  const owned = { mcpServers: { context7: server } };
  rec.artifacts.push({
    path: mcp,
    format: "json",
    sha256: hashCanonicalT(readFileSync(mcp, "utf8")),
    created: true,
    writtenAndVerified: true,
    origin: "written",
    region: { format: "json", keyPaths: ["mcpServers.context7"], recordedJson: owned, hash: hashCanonicalT(JSON.stringify(owned)) },
  });
  writeState(loaded.state, s.statePath);
  const u = runVerb("update", s.base({ profile: "enterprise", safety: {} }));
  assert.deepEqual(u.errors, []);
  assert.ok(u.notes.includes(`enterprise: context7 is not cleared; removed from ${mcp}`), JSON.stringify(u.notes));
  for (const k of ["commit", "pr", "sessionUrl"]) {
    assert.ok(u.notes.includes(`safety: removed attribution.${k} from ${s.settings}`), JSON.stringify(u.notes));
    assert.ok(!u.notes.some((n) => n.startsWith("enterprise:") && n.includes(`attribution.${k}`)), JSON.stringify(u.notes));
  }
  assert.ok(!u.notes.some((n) => n.startsWith("safety:") && n.includes("context7")), JSON.stringify(u.notes));
  s.done();
});

test("safety: attribution only, then {}: the settings file conduct created goes", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: { attribution: "hide" } })));
  assert.ok(existsSync(s.settings));
  const u = runVerb("update", s.base({ safety: {} }));
  green(u);
  assert.ok(!existsSync(s.settings), "settings file gone: " + (existsSync(s.settings) ? readFileSync(s.settings, "utf8") : ""));
  assert.equal(settingsEntry(s), undefined, "no record entry for it");
  assert.deepEqual((recordOf(s.statePath, s.dest) as { safety?: unknown }).safety, {});
  s.done();
});

test("safety: uninstall removes every key it wrote and the file it created", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: SAFETY_ALL })));
  assert.ok(existsSync(s.settings), "the install wrote the settings file");
  const un = runVerb("uninstall", s.base());
  assert.deepEqual(un.op?.conflicts ?? [], []);
  assert.ok(!existsSync(s.settings), "settings file gone");
  assert.ok(!existsSync(join(s.dest, ".claude")), ".claude folder gone");
  s.done();
});

test("safety: turning git off keeps rule-file edits and removes only the git rules, with the lifecycle's note only", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: { ruleFileAsk: true, gitAsk: true } })));
  const u = runVerb("update", s.base({ safety: { ruleFileAsk: true } }));
  green(u);
  assert.deepEqual(readJson(s.settings).permissions.ask, FALLBACK_RULE_ASKS);
  const rel = u.notes.filter((n) => /removed conduct's 16 rule\(s\) from permissions\.ask \(no longer selected\)/.test(n));
  assert.equal(rel.length, 1, JSON.stringify(u.notes));
  assert.ok(!u.notes.some((n) => n.startsWith("safety:") && /git/i.test(n)), JSON.stringify(u.notes));
  s.done();
});

test("safety: turning ruleFileAsk and gitAsk off releases permissions.ask and keeps the user's own ask rules", () => {
  const s = safetyScratch();
  seedSettings(s, { permissions: { ask: ["Bash(rm *)"] } });
  green(runSetup(s.base({ safety: { ruleFileAsk: true, gitAsk: true, envDeny: true } })));
  const u = runVerb("update", s.base({ safety: { envDeny: true } }));
  green(u);
  const cfg = readJson(s.settings);
  assert.deepEqual(cfg.permissions.ask, ["Bash(rm *)"]);
  assert.deepEqual(cfg.permissions.deny, ["Read(**/.env)", "Read(**/.env.*)"]);
  assert.equal(u.notes.filter((n) => /removed conduct's \d+ rule\(s\) from permissions\.ask \(no longer selected\)/.test(n)).length, 1, JSON.stringify(u.notes));
  assert.ok(!u.notes.some((n) => n.startsWith("safety:") && /permissions\.ask|ruleFileAsk|gitAsk/.test(n)), JSON.stringify(u.notes));
  s.done();
});

test("safety: turning envDeny off releases permissions.deny and keeps the user's own deny rules", () => {
  const s = safetyScratch();
  seedSettings(s, { permissions: { deny: ["Read(./secrets/**)"] } });
  green(runSetup(s.base({ safety: { envDeny: true, ruleFileAsk: true } })));
  green(runVerb("update", s.base({ safety: { ruleFileAsk: true } })));
  const cfg = readJson(s.settings);
  assert.deepEqual(cfg.permissions.deny, ["Read(./secrets/**)"]);
  assert.deepEqual(cfg.permissions.ask, FALLBACK_RULE_ASKS);
  s.done();
});

test("safety: every array item off on a file conduct created: the file goes", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: { ruleFileAsk: true, envDeny: true } })));
  assert.ok(existsSync(s.settings), "the install wrote the settings file");
  green(runVerb("update", s.base({ safety: {} })));
  assert.ok(!existsSync(s.settings), "settings file gone: " + (existsSync(s.settings) ? readFileSync(s.settings, "utf8") : ""));
  assert.equal(settingsEntry(s), undefined, "no record entry for it");
  s.done();
});

test("safety: a non-list permissions.ask is left alone; the lifecycle notes it and the report marks the items not applied", () => {
  const s = safetyScratch();
  seedSettings(s, { permissions: { ask: "x" } });
  const r = runSetup(s.base({ safety: SAFETY_ALL }));
  green(r);
  const cfg = readJson(s.settings);
  assert.equal(cfg.permissions.ask, "x");
  assert.deepEqual(cfg.permissions.deny, ["Read(**/.env)", "Read(**/.env.*)"]);
  assert.deepEqual(cfg.attribution, { commit: "", pr: "", sessionUrl: false });
  assert.equal(r.op?.elements?.find((o) => o.path === "permissions.ask")?.collision, true);
  assert.equal(r.notes.filter((n) => /permissions\.ask is not a list; conduct added none of its \d+ rule\(s\) there/.test(n)).length, 1, JSON.stringify(r.notes));
  assert.ok(r.notes.includes("safety: ruleFileAsk: not applied"), JSON.stringify(r.notes));
  assert.ok(r.notes.includes("safety: gitAsk: not applied"), JSON.stringify(r.notes));
  assert.equal(r.notes.filter((n) => n.startsWith("safety:") && /ruleFileAsk|gitAsk/.test(n)).length, 2, JSON.stringify(r.notes));
  s.done();
});

test("safety: a non-object permissions is left alone, and both array items are marked not applied", () => {
  const s = safetyScratch();
  seedSettings(s, { permissions: "x" });
  const r = runSetup(s.base({ safety: { ruleFileAsk: true, gitAsk: true, envDeny: true } }));
  green(r);
  assert.equal(readJson(s.settings).permissions, "x");
  for (const p of ["permissions.ask", "permissions.deny"]) {
    assert.equal(r.op?.elements?.find((o) => o.path === p)?.collision, true, p);
  }
  for (const item of ["ruleFileAsk", "gitAsk", "envDeny"]) {
    assert.ok(r.notes.includes(`safety: ${item}: not applied`), JSON.stringify(r.notes));
  }
  s.done();
});

test("safety: codex with a selection writes nothing and notes Claude Code only", () => {
  const s = safetyScratch();
  const r = runSetup(s.base({ harness: "codex", safety: SAFETY_ALL }));
  green(r);
  assert.ok(!existsSync(join(s.dest, ".claude")), "no .claude folder");
  assert.ok(r.notes.includes("safety: Claude Code only; nothing written for codex"), JSON.stringify(r.notes));
  s.done();
});

test("safety: enterprise plus every item keeps WebFetch and WebSearch in permissions.ask", () => {
  const s = safetyScratch(ENTERPRISE_TOKENS);
  const r = runSetup(s.base({ profile: "enterprise", hook: true, safety: SAFETY_ALL }));
  green(r);
  const cfg = readJson(s.settings);
  for (const t of ["WebFetch", "WebSearch", "Bash(git push *)", "Edit(/memory/enterprise_*.md)"]) {
    assert.ok(cfg.permissions.ask.includes(t), t + " in " + JSON.stringify(cfg.permissions.ask));
  }
  assert.deepEqual(cfg.permissions.ask.slice(0, 2), ["WebFetch", "WebSearch"]);
  assert.ok(cfg.hooks?.SessionStart, "hook wired");
  assert.deepEqual(cfg.attribution, { commit: "", pr: "", sessionUrl: false });
  s.done();
});

// --- item 3 guards: a user's own arrays, as the safety installs reach them ---

function deleteAsk(s: SafetyScratch, rule: string): void {
  const cfg = readJson(s.settings);
  cfg.permissions.ask = cfg.permissions.ask.filter((r: string) => r !== rule);
  writeFileSync(s.settings, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}

test("safety guard: a user's own permissions.ask keeps its rules and order; conduct's are appended", () => {
  const s = safetyScratch();
  seedSettings(s, { permissions: { ask: ["Bash(rm *)"] } });
  green(runSetup(s.base({ safety: { gitAsk: true } })));
  assert.deepEqual(readJson(s.settings).permissions.ask, ["Bash(rm *)", ...GIT_RULES_T]);
  assert.deepEqual(settingsEntry(s)?.region.elements?.find((e) => e.path === "permissions.ask")?.values, [...GIT_RULES_T]);
  s.done();
});

test("safety guard: a rule the user already had is found, not owned, and stays at uninstall", () => {
  const s = safetyScratch();
  seedSettings(s, { permissions: { deny: ["Read(**/.env)"] } });
  const r = runSetup(s.base({ safety: { envDeny: true } }));
  green(r);
  const o = r.op?.elements?.find((x) => x.path === "permissions.deny");
  assert.deepEqual(o?.found, ["Read(**/.env)"]);
  assert.deepEqual(o?.added, ["Read(**/.env.*)"]);
  assert.ok(r.notes.includes("safety: envDeny: 2 of 2 rule(s) in place; added now: Read(**/.env.*); 1 already yours"), JSON.stringify(r.notes));
  const un = runVerb("uninstall", s.base());
  assert.equal(exitCodeFor(un), 0, JSON.stringify(un.notes));
  assert.deepEqual(readJson(s.settings), { permissions: { deny: ["Read(**/.env)"] } });
  s.done();
});

test("safety guard: a rule the user adds after install does not block uninstall", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: { gitAsk: true } })));
  const cfg = readJson(s.settings);
  cfg.permissions.ask.push("Bash(my-own *)");
  writeFileSync(s.settings, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  const un = runVerb("uninstall", s.base());
  assert.equal(exitCodeFor(un), 0, JSON.stringify(un.notes));
  assert.deepEqual(un.op?.conflicts, []);
  assert.deepEqual(readJson(s.settings).permissions.ask, ["Bash(my-own *)"]);
  s.done();
});

test("safety guard: a rule the user deleted stays deleted through two updates, with one note", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: { gitAsk: true } })));
  deleteAsk(s, "Bash(git clean *)");
  const u1 = runVerb("update", s.base());
  green(u1, "u1");
  assert.ok(!readJson(s.settings).permissions.ask.includes("Bash(git clean *)"), "absent after u1");
  assert.deepEqual(u1.op?.elements?.find((x) => x.path === "permissions.ask")?.userRemoved, ["Bash(git clean *)"]);
  assert.equal(u1.notes.filter((n) => /will not add them back/.test(n)).length, 1, JSON.stringify(u1.notes));
  assert.ok(!u1.notes.some((n) => n.startsWith("safety:") && n.includes("Bash(git clean *)")), JSON.stringify(u1.notes));
  assert.ok(u1.notes.includes("safety: gitAsk: 15 of 16 rule(s) in place"), JSON.stringify(u1.notes));
  const u2 = runVerb("update", s.base());
  green(u2, "u2");
  assert.ok(!readJson(s.settings).permissions.ask.includes("Bash(git clean *)"), "absent after u2");
  assert.deepEqual(u2.op?.elements?.find((x) => x.path === "permissions.ask")?.userRemoved, []);
  assert.ok(!u2.notes.some((n) => /will not add them back/.test(n)), JSON.stringify(u2.notes));
  s.done();
});

test("safety guard: turning an item off and on again adds back a rule the user had deleted", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: { gitAsk: true } })));
  deleteAsk(s, "Bash(git clean *)");
  green(runVerb("update", s.base({ safety: {} })), "off");
  green(runVerb("update", s.base({ safety: { gitAsk: true } })), "on");
  assert.deepEqual(readJson(s.settings).permissions.ask, [...GIT_RULES_T]);
  s.done();
});

test("safety guard: a deleted git rule comes back after git is turned off and on while rule-file edits stay on", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: { ruleFileAsk: true, gitAsk: true } })));
  deleteAsk(s, "Bash(git clean *)");
  green(runVerb("update", s.base({ safety: { ruleFileAsk: true } })), "git off");
  green(runVerb("update", s.base({ safety: { ruleFileAsk: true, gitAsk: true } })), "git on");
  const ask: string[] = readJson(s.settings).permissions.ask;
  for (const r of GIT_RULES_T) assert.ok(ask.includes(r), r + " in " + JSON.stringify(ask));
  s.done();
});

// --- item 3 final review I1: an attribution the user changes after conduct wrote it ---

function setAttribution(s: SafetyScratch, value: unknown): void {
  const cfg = readJson(s.settings);
  cfg.attribution = value;
  writeFileSync(s.settings, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}
function ownedAttribution(s: SafetyScratch): string[] {
  return (settingsEntry(s)?.region.keyPaths ?? []).filter((k) => k.startsWith("attribution")).sort();
}

test("safety: an attribution the user replaced after install is left as theirs, and missing lines are not put back", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: { attribution: "hide" } })));
  setAttribution(s, { commit: "Co-authored-by: me" });
  const u = runVerb("update", s.base());
  green(u);
  assert.deepEqual(readJson(s.settings).attribution, { commit: "Co-authored-by: me" });
  assert.deepEqual(ownedAttribution(s), []);
  assert.ok(
    u.notes.includes(
      "safety: kept your attribution setting in .claude/settings.json; conduct wrote none; Claude Code adds its default text for pr",
    ),
    JSON.stringify(u.notes),
  );
  assert.ok(!u.notes.some((n) => /collided/.test(n)), JSON.stringify(u.notes));
  s.done();
});

test("safety: one attribution line the user changed becomes theirs; conduct keeps the rest, quietly, and uninstall removes only its own", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: SAFETY_ALL })));
  setAttribution(s, { commit: "mine", pr: "", sessionUrl: false });
  const u1 = runVerb("update", s.base());
  green(u1, "u1");
  assert.deepEqual(readJson(s.settings).attribution, { commit: "mine", pr: "", sessionUrl: false });
  assert.deepEqual(ownedAttribution(s), ["attribution.pr", "attribution.sessionUrl"]);
  assert.ok(u1.notes.includes("safety: kept your attribution setting in .claude/settings.json; conduct wrote none"), JSON.stringify(u1.notes));
  const u2 = runVerb("update", s.base());
  green(u2, "u2");
  assert.ok(!u2.notes.some((n) => /collided|attribution/.test(n)), JSON.stringify(u2.notes));
  const un = runVerb("uninstall", s.base());
  assert.equal(exitCodeFor(un), 0, JSON.stringify(un.notes));
  assert.deepEqual(readJson(s.settings), { attribution: { commit: "mine" } });
  s.done();
});

test("safety: an attribution false the user set after install stays, and conduct owns none of it", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: { attribution: "hide", envDeny: true } })));
  setAttribution(s, false);
  const u = runVerb("update", s.base());
  green(u);
  assert.equal(readJson(s.settings).attribution, false);
  assert.deepEqual(ownedAttribution(s), []);
  assert.ok(u.notes.includes("safety: kept your attribution setting in .claude/settings.json; conduct wrote none"), JSON.stringify(u.notes));
  const un = runVerb("uninstall", s.base());
  assert.equal(exitCodeFor(un), 0, JSON.stringify(un.notes));
  assert.deepEqual(readJson(s.settings), { attribution: false });
  s.done();
});

test("safety: a whole attribution object the user deleted is written again on update (a missing owned key is repaired)", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: { attribution: "hide", envDeny: true } })));
  const cfg = readJson(s.settings);
  delete cfg.attribution;
  writeFileSync(s.settings, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  green(runVerb("update", s.base()));
  assert.deepEqual(readJson(s.settings).attribution, { commit: "", pr: "", sessionUrl: false });
  assert.deepEqual(ownedAttribution(s), ["attribution.commit", "attribution.pr", "attribution.sessionUrl"]);
  s.done();
});

test("safety guard: uninstall right after an attribution edit leaves the settings file with a conflict; update first, then uninstall clears it", () => {
  const s = safetyScratch();
  green(runSetup(s.base({ safety: SAFETY_ALL })));
  setAttribution(s, { commit: "Assisted-by: an AI", pr: "", sessionUrl: false });
  const before = readFileSync(s.settings, "utf8");
  const un1 = runVerb("uninstall", s.base());
  assert.equal(exitCodeFor(un1), 3, JSON.stringify(un1.notes));
  assert.equal(readFileSync(s.settings, "utf8"), before, "the settings file stays as it is");
  green(runVerb("update", s.base()), "update");
  const un2 = runVerb("uninstall", s.base());
  assert.equal(exitCodeFor(un2), 0, JSON.stringify(un2.notes));
  assert.deepEqual(readJson(s.settings), { attribution: { commit: "Assisted-by: an AI" } });
  s.done();
});

// --- M6: a root spelled differently from the recorded one ---

// Run install at the recorded spelling, then update and uninstall at `other`
// (a spelling sameRoot matches), and check that every path still meets its
// record entry.
function respelledRootRun(other: (dest: string) => string, uninstallAt: "recorded" | "other"): void {
  const s = safetyScratch();
  const at = (root: string, extra: Record<string, unknown> = {}) => s.base({ root, hook: true, ...extra });
  const i = runSetup(at(s.dest, { safety: SAFETY_ALL }));
  green(i, "install");
  const recBefore = readState(s.statePath).state.installs.find((r) => r.harness === "claude")!;
  const pathsBefore = recBefore.artifacts.map((a) => a.path).sort();
  const agentsLine = readFileSync(join(s.dest, "AGENTS.md"), "utf8").split(/\r?\n/).find((l) => l.startsWith("# "))!;
  const alt = other(s.dest);
  assert.notEqual(alt, s.dest, "the other spelling differs");

  const u = runVerb("update", at(alt));
  green(u, "update");
  const st = readState(s.statePath).state;
  assert.equal(st.installs.length, 1, "one install record");
  const rec = st.installs[0]!;
  // (a) each artifact once, as conduct's own, and the rules once in AGENTS.md
  assert.deepEqual(rec.artifacts.map((a) => a.path).sort(), pathsBefore, "the same entries, no duplicates");
  assert.deepEqual(rec.artifacts.filter((a) => a.origin === "found").map((a) => a.path), [], "nothing read as found");
  assert.ok(!u.notes.some((n) => /stay yours|already yours/.test(n)), JSON.stringify(u.notes.filter((n) => /yours/.test(n))));
  const agents = readFileSync(join(s.dest, "AGENTS.md"), "utf8");
  assert.equal(agents.split(/\r?\n/).filter((l) => l === agentsLine).length, 1, "the rules once in AGENTS.md");
  // (b) the settings file and conduct's permission rules stay, owned
  assert.ok(existsSync(s.settings), "the settings file stays");
  const cfg = readJson(s.settings);
  for (const r of GIT_RULES_T) assert.ok(cfg.permissions.ask.includes(r), r);
  const entry = rec.artifacts.find((a) => a.path === s.settings)!;
  assert.deepEqual(entry.region.elements?.find((e) => e.path === "permissions.ask")?.values, [...FALLBACK_RULE_ASKS, ...GIT_RULES_T]);
  assert.ok(u.notes.includes("safety: gitAsk: 16 of 16 rule(s) in place"), JSON.stringify(u.notes.filter((n) => n.startsWith("safety:"))));
  // (c) conduct's config keys stay owned
  const keys = entry.region.keyPaths ?? [];
  for (const k of ["attribution.commit", "attribution.pr", "attribution.sessionUrl"]) assert.ok(keys.includes(k), k);
  assert.ok(keys.some((k) => k.startsWith("hooks")), "the hook key stays owned: " + JSON.stringify(keys));

  // (d) uninstall under either spelling removes everything conduct owns
  const un = runVerb("uninstall", at(uninstallAt === "recorded" ? s.dest : alt));
  assert.equal(exitCodeFor(un), 0, JSON.stringify(un.notes));
  assert.ok(!existsSync(s.settings), "no settings file left");
  assert.ok(!existsSync(join(s.dest, "AGENTS.md")), "no AGENTS.md left");
  assert.deepEqual(readState(s.statePath).state.installs, [], "no record left");
  s.done();
}

const flipDriveCase = (p: string): string =>
  p[0] === p[0]!.toUpperCase() ? p[0]!.toLowerCase() + p.slice(1) : p[0]!.toUpperCase() + p.slice(1);

test(
  "M6: an update with the drive letter in the other case keeps every entry conduct's, once (uninstall at the other spelling)",
  { skip: process.platform !== "win32" && "drive letters and case-insensitive roots exist only on win32 (sameRoot lowercases only there)" },
  () => respelledRootRun(flipDriveCase, "other"),
);

test(
  "M6: an update with the drive letter in the other case keeps every entry conduct's, once (uninstall at the recorded spelling)",
  { skip: process.platform !== "win32" && "drive letters and case-insensitive roots exist only on win32 (sameRoot lowercases only there)" },
  () => respelledRootRun(flipDriveCase, "recorded"),
);

test("M6: an update with a relative root keeps every entry conduct's, once", () => {
  // Run from the root's parent folder, so a relative path to the root exists
  // on any drive layout (no relative path joins two drives). Take it from the
  // working directory as the system reports it: on macOS that is the physical
  // path (/private/var for a temp folder under /var), where the bare name
  // would resolve to a spelling sameRoot does not match.
  const cwd = process.cwd();
  try {
    respelledRootRun((dest) => {
      process.chdir(dirname(dest));
      const rel = relative(process.cwd(), dest);
      assert.ok(!isAbsolute(rel), "a relative root: " + rel);
      return rel;
    }, "other");
  } finally {
    process.chdir(cwd);
  }
});
