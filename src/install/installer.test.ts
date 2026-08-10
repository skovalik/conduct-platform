// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Installer-helper tests. Run: node --experimental-strip-types --test src/install/installer.test.ts
// Cover the emitted-to-payload conversion, the companion-tool offer, the effective
// MCP set, and the corpus artifact mapping. The full install path is covered by
// the orchestrator integration test (src/setup/orchestrate.test.ts).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { payloadFromEmitted, corpusArtifacts, buildToolOffers, effectiveMcpServers } from "./installer.ts";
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

test("effectiveMcpServers keeps core servers and adds only accepted optional ones", () => {
  const core = { recall: { command: "recall" }, context7: { command: "npx", args: ["-y", "x"] } };
  const eff = effectiveMcpServers(core, ["serena"]);
  assert.ok(eff["recall"], "core recall kept");
  assert.ok(eff["context7"], "core context7 kept");
  assert.ok(eff["serena"], "accepted serena added");
  assert.equal(eff["voice"], undefined, "non-accepted voice excluded");
  assert.equal(eff["recall"]!.type, "stdio");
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
