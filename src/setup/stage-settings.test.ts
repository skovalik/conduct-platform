// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// The staged settings composer. Run: node --experimental-strip-types --test src/setup/stage-settings.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as mod from "./stage-settings.ts";

function staged(initial?: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "cp-stage-"));
  const path = join(dir, ".claude", "settings.json");
  if (initial !== undefined) {
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(path, initial, "utf8");
  }
  return { dir, path };
}
function read(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

test("stageSettings: creates the folder and writes the fragment with a trailing newline", () => {
  const s = staged();
  mod.stageSettings(s.path, { permissions: { ask: ["WebFetch"] } });
  const text = readFileSync(s.path, "utf8");
  assert.equal(text, JSON.stringify({ permissions: { ask: ["WebFetch"] } }, null, 2) + "\n");
  rmSync(s.dir, { recursive: true, force: true });
});

test("stageSettings: arrays union in order, existing first", () => {
  const s = staged(JSON.stringify({ permissions: { ask: ["Bash(rm *)", "WebFetch"] } }));
  mod.stageSettings(s.path, { permissions: { ask: ["WebFetch", "WebSearch"], deny: ["Read(**/.env)"] } });
  assert.deepEqual(read(s.path), { permissions: { ask: ["Bash(rm *)", "WebFetch", "WebSearch"], deny: ["Read(**/.env)"] } });
  rmSync(s.dir, { recursive: true, force: true });
});

test("stageSettings: an existing scalar wins over the fragment's", () => {
  const s = staged(JSON.stringify({ env: { DISABLE_TELEMETRY: "0" }, model: "x" }));
  mod.stageSettings(s.path, { env: { DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" }, model: "y" });
  assert.deepEqual(read(s.path), { env: { DISABLE_TELEMETRY: "0", DISABLE_ERROR_REPORTING: "1" }, model: "x" });
  rmSync(s.dir, { recursive: true, force: true });
});

test("stageSettings: a replace key takes the fragment's value whole", () => {
  const s = staged(JSON.stringify({ enabledMcpjsonServers: ["a", "b"], hooks: { Stop: [] }, other: 1 }));
  mod.stageSettings(s.path, { enabledMcpjsonServers: ["c"], hooks: { SessionStart: [] } }, { replace: ["enabledMcpjsonServers", "hooks"] });
  assert.deepEqual(read(s.path), { enabledMcpjsonServers: ["c"], hooks: { SessionStart: [] }, other: 1 });
  rmSync(s.dir, { recursive: true, force: true });
});

test("stageSettings: an unparseable staged file reads as empty", () => {
  const s = staged("{ not json");
  mod.stageSettings(s.path, { attribution: { commit: "", pr: "", sessionUrl: false } });
  assert.deepEqual(read(s.path), { attribution: { commit: "", pr: "", sessionUrl: false } });
  rmSync(s.dir, { recursive: true, force: true });
});
