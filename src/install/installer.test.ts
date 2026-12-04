// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Installer-helper tests. Run: node --experimental-strip-types --test src/install/installer.test.ts
// Cover the emitted-to-payload conversion, the companion-tool offer, the effective
// MCP set, and the corpus artifact mapping. The full install path is covered by
// the orchestrator integration test (src/setup/orchestrate.test.ts).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { payloadFromEmitted, corpusArtifacts, buildToolOffers, effectiveMcpServers, readClearedTools } from "./installer.ts";
import * as installer from "./installer.ts";
import { detect } from "../manifest/detect.ts";
import { MANIFEST } from "../manifest/manifest.ts";

test("detect finds node and git on this machine (runtime)", () => {
  const d = detect(["node", "git"]);
  assert.equal(d.present["node"], true);
  assert.equal(d.present["git"], true);
});

test("payloadFromEmitted maps markdown to a region and json to owned key paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-emit2-"));
  const md = join(dir, "AGENTS.md");
  const js = join(dir, ".mcp.json");
  writeFileSync(md, "# rules", "utf8");
  writeFileSync(js, '{"mcpServers":{"recall":{"command":"recall"}}}', "utf8");
  const arts = payloadFromEmitted([md, js]);
  const mdArt = arts.find((a) => a.path === md)!;
  const jsArt = arts.find((a) => a.path === js)!;
  assert.equal(mdArt.format, "markdown");
  assert.equal(mdArt.markdownRegion, "# rules");
  assert.equal(jsArt.format, "json");
  assert.deepEqual(jsArt.jsonKeyPaths, ["mcpServers.recall"], "server entries owned as subtrees");
  rmSync(dir, { recursive: true, force: true });
});

test("payloadFromEmitted owns server subtrees, leaf-owns the rest, and treats empty objects as leaves", () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-emit3-"));
  const js = join(dir, "settings.json");
  writeFileSync(
    js,
    JSON.stringify({
      mcpServers: { recall: { command: "recall-mcp", args: [], env: {} } },
      hooks: { SessionStart: "run", empty: {} },
    }),
    "utf8",
  );
  const arts = payloadFromEmitted([js]);
  const paths = arts[0]!.jsonKeyPaths!;
  assert.ok(paths.includes("mcpServers.recall"), "server subtree owned");
  assert.ok(!paths.some((p) => p.startsWith("mcpServers.recall.")), "no leaf paths under a server");
  assert.ok(paths.includes("hooks.SessionStart"), "non-server keys stay leaf-owned");
  assert.ok(paths.includes("hooks.empty"), "an empty object is itself a leaf");
  rmSync(dir, { recursive: true, force: true });
});

test("payloadFromEmitted marks permissions.allow, ask and deny as element paths, not key paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-emit4-"));
  const js = join(dir, "settings.json");
  writeFileSync(
    js,
    JSON.stringify({ permissions: { ask: ["WebFetch"], deny: ["Bash(rm:*)"], defaultMode: "plan" }, env: { A: "1" } }),
    "utf8",
  );
  const art = payloadFromEmitted([js])[0]! as unknown as Record<string, unknown>;
  assert.deepEqual(
    (installer as unknown as Record<string, unknown>)["ELEMENT_OWNED_PATHS"],
    ["permissions.allow", "permissions.ask", "permissions.deny"],
  );
  assert.deepEqual(art["jsonElementPaths"], ["permissions.ask", "permissions.deny"], "only the paths present");
  const keys = art["jsonKeyPaths"] as string[];
  assert.ok(!keys.includes("permissions.ask") && !keys.includes("permissions.deny"), JSON.stringify(keys));
  assert.ok(keys.includes("permissions.defaultMode") && keys.includes("env.A"), JSON.stringify(keys));
  rmSync(dir, { recursive: true, force: true });
});

test("every manifest entry has a valid install spec", () => {
  const methods = new Set(["builtin", "mcp", "package", "plugin", "subagent"]);
  for (const e of MANIFEST) {
    assert.ok(methods.has(e.install.method), `${e.name} method valid`);
    assert.ok(e.install.hint.length > 0, `${e.name} has a hint`);
    if (e.install.method === "mcp") assert.ok(e.mcp, `${e.name} (mcp) has mcp wiring`);
  }
});

test("buildToolOffers classifies builtin/wire/offer-install and reflects detect()", () => {
  const offers = buildToolOffers(["core"]);
  const byName = Object.fromEntries(offers.map((o) => [o.name, o]));
  // operating-rules ships with conduct-platform.
  assert.equal(byName["operating-rules"]!.action, "builtin");
  // recall is an MCP tool: wired if its prereq is present, else offered.
  const recall = byName["recall"]!;
  assert.equal(recall.method, "mcp");
  assert.equal(recall.action, recall.detected ? "wire" : "offer-install");
  // beads is a package tool: always offer-install, with the OS package managers attached.
  const beads = byName["beads"]!;
  assert.equal(beads.method, "package");
  assert.equal(beads.action, "offer-install");
  assert.ok(Array.isArray(beads.packageManagers));
});

// Item 4 (MCP consent): a core server is wired only when the user accepts it.
// This replaces the old "keeps core servers" test, which pinned wiring recall and
// context7 on every install.
test("effectiveMcpServers wires a core server only when accepted", () => {
  const core = { recall: { command: "recall" }, context7: { command: "npx", args: ["-y", "x"] } };
  assert.deepEqual(Object.keys(effectiveMcpServers(core, ["serena"]).servers), ["serena"]);
  const r = effectiveMcpServers(core, ["recall"]);
  assert.deepEqual(Object.keys(r.servers), ["recall"]);
  assert.equal(r.servers["recall"]!.type, "stdio");
  assert.deepEqual(r.blocked, []);
});

test("enterprise: an unaccepted third-party core server is still reported blocked", () => {
  const core = { recall: { command: "recall" }, context7: { command: "npx", args: ["-y", "x"] } };
  const r = effectiveMcpServers(core, [], { profile: "enterprise", clearedTools: [] });
  assert.deepEqual(r.servers, {});
  assert.deepEqual(r.blocked, ["context7"]);
});

test("dropEmptyMcpConfigs drops an MCP-only config with no servers and keeps everything else", () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-dropmcp-"));
  const emptyJson = join(dir, "a", ".mcp.json");
  const fullJson = join(dir, "b", ".mcp.json");
  const settings = join(dir, ".claude", "settings.json");
  const emptyToml = join(dir, ".codex", "config.toml");
  for (const [p, body] of [
    [emptyJson, '{"mcpServers":{}}'],
    [fullJson, '{"mcpServers":{"recall":{"command":"recall-mcp"}}}'],
    [settings, "{}"],
    [emptyToml, "[mcp_servers]\n"],
  ] as const) {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body, "utf8");
  }
  const r = installer.dropEmptyMcpConfigs([emptyJson, fullJson, settings, emptyToml]);
  assert.deepEqual(r.kept, [fullJson, settings]);
  assert.deepEqual(r.dropped, [emptyJson, emptyToml]);
  rmSync(dir, { recursive: true, force: true });
});

// --- enterprise arc commit 3: provenance gates the offers and the WHOLE mcp set ---

test("enterprise offers: third-party blocked pending approval; cleared list unblocks; first-party flows", () => {
  const offers = buildToolOffers(["core", "recommended"], { profile: "enterprise", clearedTools: ["serena"] });
  const by = (n: string) => offers.find((o) => o.name === n)!;
  assert.equal(by("beads").action, "blocked-pending-approval", "third-party blocked");
  assert.equal(by("impeccable").action, "blocked-pending-approval");
  assert.equal(by("context7").action, "blocked-pending-approval", "core-canonical third-party is still gated at the offer");
  assert.notEqual(by("serena").action, "blocked-pending-approval", "cleared tool unblocked");
  assert.notEqual(by("recall").action, "blocked-pending-approval", "first-party flows");
  assert.notEqual(by("loop").action, "blocked-pending-approval", "anthropic tier flows");
  assert.ok(by("beads").hint.includes("cleared-tools.json"), "the unblock path is named");
  assert.equal(by("beads").provenance.origin, "third-party", "provenance rides the offer");
});

// Rewritten for item 4: recall now needs consent too, so it is accepted here;
// the test still pins that enterprise gating covers the core set.
test("enterprise mcp gating covers the CORE set, not only accepted extras", () => {
  const core = { recall: { command: "recall" }, context7: { command: "npx", args: ["-y", "x"] } };
  const gated = effectiveMcpServers(core, ["recall", "context7", "serena", "voice"], {
    profile: "enterprise",
    clearedTools: ["serena"],
  });
  assert.ok(gated.servers["recall"], "first-party core stays");
  assert.equal(gated.servers["context7"], undefined, "third-party CORE server excluded");
  assert.ok(gated.servers["serena"], "cleared accepted server stays");
  assert.ok(gated.servers["voice"], "first-party accepted stays");
  assert.deepEqual(gated.blocked, ["context7"], "exclusion is reported");
});

test("readClearedTools fails closed: absent is empty, unparseable is empty with a note", () => {
  const root = mkdtempSync(join(tmpdir(), "cp-cleared-"));
  assert.deepEqual(readClearedTools(root), { names: [] }, "absent = nothing cleared");
  const dir = join(root, ".conduct-platform");
  writeFileSync(join(root, "x"), "", "utf8"); // ensure root exists on all platforms
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cleared-tools.json"), '{"clearedTools": [,]}', "utf8");
  const broken = readClearedTools(root);
  assert.deepEqual(broken.names, [], "unparseable = nothing cleared");
  assert.ok(broken.note && /fail closed/i.test(broken.note), "the failure is named");
  rmSync(root, { recursive: true, force: true });
});

test("corpusArtifacts maps a memory corpus dir to memory/ markdown artifacts", () => {
  const corpus = mkdtempSync(join(tmpdir(), "cp-corpus-"));
  writeFileSync(join(corpus, "feedback_x.md"), "rule x", "utf8");
  writeFileSync(join(corpus, "MEMORY.md"), "index", "utf8");
  const arts = corpusArtifacts(corpus, join(corpus, "memory"));
  assert.equal(arts.length, 2);
  assert.ok(arts.every((a) => a.format === "markdown"));
  assert.ok(arts.some((a) => a.path.endsWith("feedback_x.md")));
  rmSync(corpus, { recursive: true, force: true });
});

// --- pinning pass: the two context7 wiring sites must never drift apart ---

test("manifest mcp specs match the canonical mcp.json for names present in both", () => {
  const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const canonical = JSON.parse(readFileSync(join(repo, ".rulesync", "mcp.json"), "utf8"))
    .mcpServers as Record<string, { command: string; args?: string[] }>;
  for (const e of MANIFEST) {
    if (!e.mcp) continue;
    const core = canonical[e.name];
    if (!core) continue; // manifest-only servers (offered, not core) have one site
    assert.equal(e.mcp.command, core.command, `${e.name}: command drift between manifest and canonical`);
    assert.deepEqual(e.mcp.args, core.args ?? [], `${e.name}: args drift between manifest and canonical (accepted-tools wiring writes AFTER core, so the drifted pair resolves last-wins silently)`);
  }
});

test("scaffoldArtifacts lays the scaffold MEMORY.md as a seed", () => {
  const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const dest = join(repo, "_not-written", "memory"); // paths only; nothing is written
  const arts = installer.scaffoldArtifacts(join(repo, "scaffold"), dest);
  assert.equal(arts.length, 3, JSON.stringify(arts.map((a) => a.path)));
  const seeds = arts.filter((a) => (a as { seed?: boolean }).seed === true).map((a) => a.path);
  assert.deepEqual(seeds, [join(dest, "MEMORY.md")], "only the index is a seed");
});
