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

// ---------- Ownership model Task 3: element-level ownership of array values ----------

// elements.ts is reached through a dynamic import, so a run before it exists
// fails on this assertion, not on a load error.
async function el(): Promise<typeof import("./elements.ts")> {
  const m = await import("./elements.ts").catch(() => undefined);
  assert.ok(m, "src/lifecycle/merge/elements.ts exists");
  return m;
}

const WEB = ["WebFetch", "WebSearch"];

test("elements: an absent array is created and owned, and the parents it needed are returned", async () => {
  const { mergeElements } = await el();
  const obj: Record<string, unknown> = {};
  const r = mergeElements(obj, "permissions.ask", [...WEB, "WebFetch"], undefined);
  assert.deepEqual(obj, { permissions: { ask: WEB } }, "duplicates dropped");
  assert.deepEqual(r.added, WEB);
  assert.deepEqual(r.createdParents, ["permissions"]);
  assert.equal(r.collision, false);
  assert.deepEqual(r.owned, { path: "permissions.ask", values: WEB, declined: [], createdArray: true });
});

test("elements: conduct's rules join a user's array, and only the added ones are owned", async () => {
  const { mergeElements } = await el();
  const obj: Record<string, unknown> = { permissions: { ask: ["Bash(rm:*)", "WebSearch"] } };
  const r = mergeElements(obj, "permissions.ask", WEB, undefined);
  assert.deepEqual(obj, { permissions: { ask: ["Bash(rm:*)", "WebSearch", "WebFetch"] } }, "appended at the end");
  assert.deepEqual(r.added, ["WebFetch"]);
  assert.deepEqual(r.found, ["WebSearch"], "the user's own copy is found");
  assert.deepEqual(r.createdParents, []);
  assert.deepEqual(r.owned, { path: "permissions.ask", values: ["WebFetch"], declined: [], createdArray: false });
});

test("elements: a non-array value is a collision and stays", async () => {
  const { mergeElements } = await el();
  const obj: Record<string, unknown> = { permissions: { ask: "WebFetch" } };
  const r = mergeElements(obj, "permissions.ask", WEB, {
    path: "permissions.ask",
    values: ["WebSearch"],
    declined: ["X"],
    createdArray: true,
  });
  assert.deepEqual(obj, { permissions: { ask: "WebFetch" } }, "nothing changes on disk");
  assert.equal(r.collision, true);
  assert.equal(r.owned, undefined, "nothing owned, the prior's values and flags go");
  assert.deepEqual(r.added, []);
  const parent: Record<string, unknown> = { permissions: "x" };
  const p = mergeElements(parent, "permissions.ask", WEB, undefined);
  assert.deepEqual(parent, { permissions: "x" }, "a parent that is not an object is a collision too");
  assert.equal(p.collision, true);
  assert.deepEqual(p.createdParents, []);
  assert.equal(p.owned, undefined);
});

test("elements: an owned rule no longer shipped is removed, and the user's stay", async () => {
  const { mergeElements } = await el();
  const obj: Record<string, unknown> = { permissions: { ask: ["Mine", "A", "B"] } };
  const prior = { path: "permissions.ask", values: ["A", "B"], declined: [], createdArray: false };
  const r = mergeElements(obj, "permissions.ask", ["A"], prior);
  assert.deepEqual(obj, { permissions: { ask: ["Mine", "A"] } });
  assert.deepEqual(r.dropped, ["B"]);
  assert.deepEqual(r.owned?.values, ["A"]);
});

test("elements: an owned rule the user removed is declined and never added back", async () => {
  const { mergeElements } = await el();
  const obj: Record<string, unknown> = { permissions: { ask: ["A"] } }; // the user deleted B
  const prior = { path: "permissions.ask", values: ["A", "B"], declined: [], createdArray: true };
  const r1 = mergeElements(obj, "permissions.ask", ["A", "B"], prior);
  assert.deepEqual(obj, { permissions: { ask: ["A"] } }, "B is not added back");
  assert.deepEqual(r1.userRemoved, ["B"], "the first run reports it");
  assert.deepEqual(r1.owned, { path: "permissions.ask", values: ["A"], declined: ["B"], createdArray: true });
  const r2 = mergeElements(obj, "permissions.ask", ["A", "B"], r1.owned);
  assert.deepEqual(obj, { permissions: { ask: ["A"] } }, "still not added back");
  assert.deepEqual(r2.userRemoved, [], "the second run does not report it again");
  assert.deepEqual(r2.added, []);
  assert.deepEqual(r2.owned?.declined, ["B"]);
});

test("elements: removal deletes an array conduct created, and pruneCreatedParents deletes only recorded parents that end empty", async () => {
  const { removeElements, pruneCreatedParents } = await el();
  const owned = { path: "permissions.ask", values: WEB, declined: [], createdArray: true };
  const a: Record<string, unknown> = { permissions: { ask: [...WEB] } };
  const ra = removeElements(a, owned);
  assert.deepEqual(ra, { removed: WEB, deletedKey: true });
  assert.deepEqual(a, { permissions: {} }, "parents are not touched by removeElements");
  assert.deepEqual(pruneCreatedParents(a, ["permissions"]), { deleted: ["permissions"], kept: [] });
  assert.deepEqual(a, {});
  const b: Record<string, unknown> = { permissions: { ask: [...WEB] } };
  removeElements(b, owned);
  assert.deepEqual(pruneCreatedParents(b, []), { deleted: [], kept: [] });
  assert.deepEqual(b, { permissions: {} }, "the user's own permissions object stays");
});

test("elements: a record that owned the whole array converts", async () => {
  const { elementsFromWholeLeaf } = await el();
  assert.deepEqual(elementsFromWholeLeaf("permissions.ask", ["A", "B"], ["A", "U"]), {
    path: "permissions.ask",
    values: ["A"],
    declined: ["B"],
    createdArray: true,
  });
  assert.equal(elementsFromWholeLeaf("permissions.ask", ["A"], "A"), undefined, "not a list on disk");
  assert.equal(elementsFromWholeLeaf("permissions.ask", ["A"], undefined), undefined, "gone from disk");
});

test("elements: desired [] releases the path", async () => {
  const { mergeElements, pruneCreatedParents } = await el();
  const mine: Record<string, unknown> = { permissions: { ask: ["Mine", "A"] } };
  const r = mergeElements(mine, "permissions.ask", [], {
    path: "permissions.ask",
    values: ["A"],
    declined: ["B"],
    createdArray: false,
  });
  assert.deepEqual(mine, { permissions: { ask: ["Mine"] } }, "the user's rule stays");
  assert.deepEqual(r.dropped, ["A"]);
  assert.equal(r.owned, undefined, "declined empties with the path");
  const ours: Record<string, unknown> = { permissions: { ask: ["A"] } };
  mergeElements(ours, "permissions.ask", [], { path: "permissions.ask", values: ["A"], declined: [], createdArray: true });
  assert.deepEqual(ours, { permissions: {} }, "a created array that ends empty is deleted; parents are not touched here");
  pruneCreatedParents(ours, ["permissions"]);
  assert.deepEqual(ours, {}, "a created parent that ends empty is deleted");
});

// ---------- Ownership model Task 5: adopt, and rule (a) for elements ----------

test("elements: adopt owns a desired rule already present, unless another install owns it", async () => {
  const { mergeElements } = await el();
  const obj: Record<string, unknown> = { permissions: { ask: ["Bash(rm:*)", "WebFetch", "WebSearch"] } };
  // Options and result fields reached through casts, so the red run fails on
  // its assertions, not on a type.
  const opts = { adopt: true, ownedElsewhere: ["WebSearch"] } as { adopt: boolean };
  const r = mergeElements(obj, "permissions.ask", WEB, undefined, opts) as ReturnType<typeof mergeElements> & {
    adopted?: unknown[];
  };
  assert.deepEqual(r.adopted, ["WebFetch"]);
  assert.deepEqual(r.found, ["WebSearch"], "another install's rule stays found");
  assert.deepEqual(r.added, []);
  assert.deepEqual(r.owned, { path: "permissions.ask", values: ["WebFetch"], declined: [], createdArray: false });
  assert.deepEqual(obj, { permissions: { ask: ["Bash(rm:*)", "WebFetch", "WebSearch"] } }, "nothing written");
});
