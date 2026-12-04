// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Verification-gate tests. Run: node --experimental-strip-types --test src/verify/gate.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { verifyInstall } from "./gate.ts";

function setup(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-verify-"));
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content, "utf8");
  }
  return dir;
}

function check(r: ReturnType<typeof verifyInstall>, name: string): boolean {
  return r.checks.find((c) => c.name === name)!.pass;
}

test("verifyInstall starts only servers named in handshakeOnly, listed first", () => {
  // Made-up commands that resolve on no PATH: each is looked up, never started.
  const dir = setup({
    ".mcp.json": JSON.stringify({
      mcpServers: {
        b: { command: "cp-bogus-gate-b-xyz", args: [] },
        a: { command: "cp-bogus-gate-a-xyz", args: [] },
      },
    }),
  });
  const r = verifyInstall(dir, {
    files: [join(dir, ".mcp.json")],
    mcpHandshake: true,
    handshakeOnly: ["a"],
  });
  const hs = r.checks.find((c) => c.name === "mcp-servers-handshake")!;
  assert.ok(hs.detail.startsWith("a: not-on-path"), "the accepted server is checked and listed first: " + hs.detail);
  assert.ok(hs.detail.includes("b: not started (not in conduct's accepted set)"), "the other is named, not started: " + hs.detail);
  rmSync(dir, { recursive: true, force: true });
});

test("a clean, fully-personalized install passes all checks", () => {
  const dir = setup({
    "CLAUDE.md": "# Rules\n\nPlan before code. See [x](memory/x.md).",
    "memory/x.md": "a rule",
  });
  const r = verifyInstall(dir);
  assert.ok(r.allPass, JSON.stringify(r.checks));
  rmSync(dir, { recursive: true, force: true });
});

test("a leftover token fails the gate", () => {
  const dir = setup({ "CLAUDE.md": "Operator: {{USER_NAME}}" });
  assert.equal(check(verifyInstall(dir), "no-leftover-tokens"), false);
  rmSync(dir, { recursive: true, force: true });
});

test("a residual marker fails the gate", () => {
  const dir = setup({ "CLAUDE.md": "<!-- KIT_STATUS: INITIALIZED -->" });
  assert.equal(check(verifyInstall(dir), "no-residual-markers"), false);
  rmSync(dir, { recursive: true, force: true });
});

test("a broken relative link fails the gate", () => {
  const dir = setup({ "CLAUDE.md": "See [x](memory/missing.md)." });
  assert.equal(check(verifyInstall(dir), "links-resolve"), false);
  rmSync(dir, { recursive: true, force: true });
});

test("a secret-shaped value fails the gate (built at runtime)", () => {
  const secret = "sk-" + "A".repeat(30);
  const dir = setup({ "CLAUDE.md": "key '" + secret + "'" });
  assert.equal(check(verifyInstall(dir), "no-secrets"), false);
  rmSync(dir, { recursive: true, force: true });
});

test("the seeded CONTINUE_HERE token does not fail the gate", () => {
  const dir = setup({ "MEMORY.md": "## CONTINUE HERE\n{{CONTINUE_HERE}}" });
  assert.ok(check(verifyInstall(dir), "no-leftover-tokens"));
  rmSync(dir, { recursive: true, force: true });
});

test("scoped to installed files, the gate ignores the user's unrelated files (P6)", () => {
  const secret = "sk-" + "B".repeat(30);
  const dir = setup({
    "CLAUDE.md": "# Rules\n\nA clean install file.",
    "src/user-code.md": "broken [x](./nope.md) and a ${VAR} and key '" + secret + "'",
  });
  // Whole-tree mode (no files list) flags the user's unrelated file.
  assert.equal(verifyInstall(dir).allPass, false);
  // Scoped to only our installed artifact, the gate passes.
  const scoped = verifyInstall(dir, { files: [join(dir, "CLAUDE.md")] });
  assert.ok(scoped.allPass, JSON.stringify(scoped.checks));
  rmSync(dir, { recursive: true, force: true });
});

// --- ownership model Task 8: the content checks read conduct's own text (Decision 11) ---

// The options with targets, through a cast: the red run fails on an assertion,
// not on a type error, before `targets` exists.
type GateOpts = Parameters<typeof verifyInstall>[1];
function withTargets(targets: Array<{ path: string; text: string }>, extra: Record<string, unknown> = {}): GateOpts {
  return { ...extra, targets } as unknown as GateOpts;
}

test("gate: with targets, the content checks read the target text, not the file", () => {
  const dir = setup({
    "AGENTS.md": "# Mine\n\necho ${HOME}/bin and [guide](docs/guide.md)\n\n# Rules\n\nPlan before code.\n",
  });
  const r = verifyInstall(dir, withTargets([{ path: join(dir, "AGENTS.md"), text: "# Rules\n\nPlan before code." }]));
  assert.ok(r.allPass, JSON.stringify(r.checks));
  rmSync(dir, { recursive: true, force: true });
});

test("gate: a marker, a leftover token or a dead link inside the target text still fails", () => {
  const cases: Array<{ name: string; text: string }> = [
    { name: "no-residual-markers", text: "# Rules\n\nRun ${HOME}/x.\n" },
    { name: "no-leftover-tokens", text: "# Rules\n\nOperator: {{USER_NAME}}\n" },
    { name: "links-resolve", text: "# Rules\n\nSee [x](memory/missing.md).\n" },
  ];
  for (const c of cases) {
    // The file holds the same text, so a whole-file read fails too.
    const dir = setup({ "AGENTS.md": c.text });
    const r = verifyInstall(dir, withTargets([{ path: join(dir, "AGENTS.md"), text: c.text }]));
    assert.equal(check(r, c.name), false, `${c.name}: ` + JSON.stringify(r.checks));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gate: a link in target text resolves from the target file's folder", () => {
  const text = "# Index\n\n- [x](feedback_x.md)\n";
  const dir = setup({ "memory/MEMORY.md": text, "memory/feedback_x.md": "a rule" });
  const r = verifyInstall(dir, withTargets([{ path: join(dir, "memory", "MEMORY.md"), text }]));
  assert.ok(check(r, "links-resolve"), JSON.stringify(r.checks));
  rmSync(dir, { recursive: true, force: true });
});
