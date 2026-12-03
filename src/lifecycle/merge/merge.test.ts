// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// JSON and TOML merge tests. Run: node --experimental-strip-types --test src/lifecycle/merge/merge.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { parse as parseToml } from "smol-toml";
import { mergeJsonAddOnly, mergeJsonWithRecord, removeJsonKeys } from "./json.ts";
import { mergeTomlAddOnly, removeTomlKeys } from "./toml.ts";
import { deepMergeRecorded } from "./deep-merge.ts";

interface McpJson {
  mcpServers?: Record<string, unknown>;
}
interface CodexToml {
  mcp_servers?: Record<string, unknown>;
}

test("json merge adds ours, preserves theirs, reports the added path", () => {
  const r = mergeJsonAddOnly('{"mcpServers":{"mine":{"command":"x"}}}', {
    mcpServers: { recall: { command: "recall" } },
  });
  const o = JSON.parse(r.merged) as McpJson;
  assert.ok(o.mcpServers!.mine && o.mcpServers!.recall);
  assert.deepEqual(r.addedKeys, ["mcpServers.recall"]);
});

test("json merge reports a leaf collision and preserves the user's value", () => {
  const r = mergeJsonAddOnly('{"x":1}', { x: 2 });
  assert.deepEqual(r.collisions, ["x"]);
  assert.equal((JSON.parse(r.merged) as { x: number }).x, 1);
});

test("toml merge adds our [mcp_servers.x] without clobbering theirs", () => {
  const existing = '[mcp_servers.mine]\ncommand = "x"\n';
  const r = mergeTomlAddOnly(existing, {
    mcp_servers: { recall: { command: "recall", args: [] } },
  });
  const o = parseToml(r.merged) as CodexToml;
  assert.ok(o.mcp_servers!.mine, "user server preserved");
  assert.ok(o.mcp_servers!.recall, "our server added");
});

test("toml remove drops our keys, keeps theirs", () => {
  const existing =
    '[mcp_servers.mine]\ncommand = "x"\n\n[mcp_servers.recall]\ncommand = "recall"\n';
  const o = parseToml(removeTomlKeys(existing, ["mcp_servers.recall"]).merged) as CodexToml;
  assert.ok(o.mcp_servers!.mine);
  assert.ok(!o.mcp_servers!.recall);
});

test("json remove prunes now-empty parents", () => {
  const o = JSON.parse(
    removeJsonKeys('{"mcpServers":{"recall":{"command":"recall"}}}', ["mcpServers.recall"]).merged,
  ) as McpJson;
  assert.ok(!o.mcpServers, "empty mcpServers pruned");
});

// --- item 1: parse-failure = conflict, never an empty base (hardening pass, commit B) ---

test("unparseable non-empty json is a parse-conflict, content byte-identical", () => {
  const existing = '{\n  "permissions": { "allow": ["Bash(git *)"] },\n  "hooks": { "PreToolUse": ["some-hook"] },\n}';
  const r = mergeJsonAddOnly(existing, { mcpServers: { recall: { command: "recall-mcp" } } });
  assert.equal(r.status, "parse-conflict");
  assert.equal(r.merged, existing, "user content preserved byte-for-byte");
  assert.equal(r.addedKeys.length, 0, "nothing merged");
  const rm = removeJsonKeys(existing, ["mcpServers.recall"]);
  assert.equal(rm.status, "parse-conflict");
  assert.equal(rm.merged, existing, "removal also refuses to touch it");
});

test("unparseable non-empty toml is a parse-conflict, content byte-identical", () => {
  const existing = '[mcp_servers.mine\ncommand = "x"\n'; // unterminated table header
  const r = mergeTomlAddOnly(existing, { mcp_servers: { recall: { command: "recall-mcp" } } });
  assert.equal(r.status, "parse-conflict");
  assert.equal(r.merged, existing, "user content preserved byte-for-byte");
  const rm = removeTomlKeys(existing, ["mcp_servers.mine"]);
  assert.equal(rm.status, "parse-conflict");
  assert.equal(rm.merged, existing);
});

test("an empty file is still a normal empty base, not a conflict", () => {
  const r = mergeJsonAddOnly("", { a: 1 });
  assert.equal(r.status, "ok");
  assert.ok(JSON.parse(r.merged).a === 1);
  const t = mergeTomlAddOnly("   \n", { a: "b" });
  assert.equal(t.status, "ok");
});

test("recorded values let the merge repair an owned key the user never touched", () => {
  const r = mergeJsonWithRecord(
    '{"mcpServers":{"recall":{"command":"recall"}}}',
    { mcpServers: { recall: { command: "recall-mcp" } } },
    { mcpServers: { recall: { command: "recall" } } },
  );
  assert.deepEqual(r.replacedKeys, ["mcpServers.recall.command"]);
  assert.deepEqual(r.collisions, []);
  const o = JSON.parse(r.merged) as { mcpServers: { recall: { command: string } } };
  assert.equal(o.mcpServers.recall.command, "recall-mcp");
});

test("a user-edited owned key stays preserved and reported, even with recorded values", () => {
  const r = mergeJsonWithRecord('{"x":"user"}', { x: "new" }, { x: "old" });
  assert.deepEqual(r.collisions, ["x"]);
  assert.deepEqual(r.replacedKeys, []);
  assert.equal((JSON.parse(r.merged) as { x: string }).x, "user");
});

test("without recorded values the merge stays strictly add-only", () => {
  const r = mergeJsonWithRecord('{"x":"whatever"}', { x: "new" }, undefined);
  assert.deepEqual(r.collisions, ["x"]);
  assert.deepEqual(r.replacedKeys, []);
  assert.equal((JSON.parse(r.merged) as { x: string }).x, "whatever");
});

// Task 4 (pins fact X7): an update compares the recorded SessionStart array by
// value. The old flat Codex entry, untouched, is replaced by the nested one; an
// array the user added to is a collision and stays as it is.
const FLAT = [{ command: "launch" }];
const NESTED = [{ matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: "launch" }] }];

test("an unchanged old flat Codex SessionStart entry is replaced by the nested one on update", () => {
  const target = { hooks: { SessionStart: structuredClone(FLAT) } };
  const out = { added: [] as string[], replaced: [] as string[], collisions: [] as string[] };
  deepMergeRecorded(target, { hooks: { SessionStart: NESTED } }, { hooks: { SessionStart: FLAT } }, "", out);
  assert.deepEqual(out.replaced, ["hooks.SessionStart"]);
  assert.deepEqual(target.hooks.SessionStart, NESTED);
});

test("a Codex SessionStart array the user added to is a collision and stays the user's", () => {
  const users = [...structuredClone(FLAT), { command: "users-extra" }];
  const target = { hooks: { SessionStart: structuredClone(users) } };
  const out = { added: [] as string[], replaced: [] as string[], collisions: [] as string[] };
  deepMergeRecorded(target, { hooks: { SessionStart: NESTED } }, { hooks: { SessionStart: FLAT } }, "", out);
  assert.deepEqual(out.collisions, ["hooks.SessionStart"]);
  assert.deepEqual(target.hooks.SessionStart, users);
});
