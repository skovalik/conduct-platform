// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Emission tests: tokenize-last over emitted files, and hook degradation.
// Run: node --experimental-strip-types --test src/emit/emit.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { substituteEmitted, formatFor } from "./generate.ts";
import { emitHook, HOOK_CAPABLE_HARNESSES, sessionStartCommand } from "./hooks.ts";

test("formatFor maps extensions to emit formats", () => {
  assert.equal(formatFor("AGENTS.md"), "markdown");
  assert.equal(formatFor(".gemini/settings.json"), "json");
  assert.equal(formatFor(".codex/config.toml"), "toml");
  assert.equal(formatFor("notes.txt"), null);
});

test("substituteEmitted fills tokens per format across emitted files", () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-emit-"));
  const md = join(dir, "AGENTS.md");
  const json = join(dir, "settings.json");
  writeFileSync(md, "Operator: {{USER_NAME}}", "utf8");
  writeFileSync(json, '{ "root": "{{WORKSPACE_ROOT}}" }', "utf8");
  const res = substituteEmitted([md, json], {
    USER_NAME: "Example",
    WORKSPACE_ROOT: "C:\\Users\\Example",
  });
  assert.equal(readFileSync(md, "utf8"), "Operator: Example");
  const parsed = JSON.parse(readFileSync(json, "utf8")) as { root: string };
  assert.equal(parsed.root, "C:\\Users\\Example", "json path round-trips");
  assert.ok(res.find((r) => r.path === md)!.substituted.includes("USER_NAME"));
  rmSync(dir, { recursive: true, force: true });
});

test("hook degradation: hook-capable harnesses get a SessionStart config", () => {
  for (const h of ["claude", "codex", "gemini"]) {
    const e = emitHook(h);
    assert.ok(e.supportsHooks, `${h} supports hooks`);
    assert.ok(e.config, `${h} has a hook config`);
    assert.ok(HOOK_CAPABLE_HARNESSES.has(h));
  }
});

test("hook degradation: other harnesses degrade to an AGENTS.md banner", () => {
  const e = emitHook("aider");
  assert.equal(e.supportsHooks, false);
  assert.equal(e.bannerOnly, true);
  assert.ok(e.banner && e.banner.length > 0);
});

test("hook confidence: claude runtime-verified (marker-proof 2026-08-08); others docs-level", () => {
  assert.equal(emitHook("claude").confidence, "runtime-verified");
  assert.equal(emitHook("codex").confidence, "docs-level");
  assert.equal(emitHook("gemini").confidence, "docs-level");
  assert.equal(
    emitHook("claude").configPath,
    ".claude/settings.json",
    "Claude Code reads hooks from settings.json; the old hooks/hooks.json was a dead path",
  );
  const cfg = emitHook("claude").config as { hooks: { SessionStart: Array<{ matcher: string }> } };
  assert.ok(cfg.hooks.SessionStart[0]!.matcher.includes("resume"), "resume sessions covered");
});

test("gemini hook uses Gemini CLI's nested shape and a match-all matcher", () => {
  const cfg = emitHook("gemini", "x").config as {
    hooks: { SessionStart: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }> };
  };
  const entry = cfg.hooks.SessionStart[0]!;
  assert.equal(entry.matcher, "*", "lifecycle matchers are exact strings; * matches every start");
  assert.deepEqual(entry.hooks, [{ type: "command", command: "x" }]);
  assert.equal(sessionStartCommand(entry), "x");
  assert.deepEqual(cfg, { hooks: { SessionStart: [{ matcher: "*", hooks: [{ type: "command", command: "x" }] }] } });
});

test("codex hook uses the nested shape Codex reads, with an exact source list", () => {
  const cfg = emitHook("codex", "x").config as {
    hooks: { SessionStart: Array<{ matcher?: string; command?: string; hooks?: Array<{ type: string; command: string }> }> };
  };
  const entry = cfg.hooks.SessionStart[0]!;
  assert.equal(entry.matcher, "startup|resume|clear|compact", "an Exact list: matches those four, not fork");
  assert.deepEqual(entry.hooks, [{ type: "command", command: "x" }]);
  assert.equal(entry.command, undefined, "no flat command: Codex runs only a group's nested handlers");
  assert.equal(sessionStartCommand(entry), "x");
});
