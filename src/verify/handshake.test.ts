// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Handshake-probe tests. Run: node --experimental-strip-types --test src/verify/handshake.test.ts
// Fixture servers are throwaway node scripts spawned via process.execPath, so the
// tests never depend on PATH contents or the network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpHandshake, resolvesOnPath, wiredServersIn } from "./handshake.ts";
import { verifyInstall } from "./gate.ts";

const GOOD_SERVER = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  const i = buf.indexOf("\\n");
  if (i < 0) return;
  const msg = JSON.parse(buf.slice(0, i));
  process.stdout.write(JSON.stringify({
    jsonrpc: "2.0", id: msg.id,
    result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fixture", version: "1.0.0" } },
  }) + "\\n");
  process.exit(0);
});
`;

const CHATTER = `console.log("hello, definitely not JSON-RPC"); process.exit(0);`;
const HANG = `setInterval(() => {}, 1000);`;

function fixtures(): { dir: string; good: string; chatter: string; hang: string } {
  const dir = mkdtempSync(join(tmpdir(), "cp-handshake-"));
  const good = join(dir, "good.mjs");
  const chatter = join(dir, "chatter.mjs");
  const hang = join(dir, "hang.mjs");
  writeFileSync(good, GOOD_SERVER, "utf8");
  writeFileSync(chatter, CHATTER, "utf8");
  writeFileSync(hang, HANG, "utf8");
  return { dir, good, chatter, hang };
}

test("a responding stdio server handshakes ok", () => {
  const f = fixtures();
  const r = mcpHandshake(process.execPath, [f.good]);
  assert.equal(r.status, "ok", r.detail);
  assert.ok(r.detail.includes("fixture"));
  rmSync(f.dir, { recursive: true, force: true });
});

test("non-JSON chatter that exits is a no-handshake failure", () => {
  const f = fixtures();
  const r = mcpHandshake(process.execPath, [f.chatter]);
  assert.equal(r.status, "no-handshake", r.detail);
  rmSync(f.dir, { recursive: true, force: true });
});

test("a silent hang is reported as an indeterminate timeout, not a failure", () => {
  const f = fixtures();
  const r = mcpHandshake(process.execPath, [f.hang], 1500);
  assert.equal(r.status, "timeout", r.detail);
  rmSync(f.dir, { recursive: true, force: true });
});

test("an unresolvable command is not-on-path (wired, tool not installed)", () => {
  const r = mcpHandshake("cp-definitely-not-a-real-command-xyz", []);
  assert.equal(r.status, "not-on-path");
});

test("resolvesOnPath checks paths on disk and bare names via where/which", () => {
  assert.equal(resolvesOnPath(process.execPath), true, "absolute path to node");
  assert.equal(resolvesOnPath("cp-definitely-not-a-real-command-xyz"), false);
});

test("wiredServersIn reads mcpServers from JSON and mcp_servers from TOML", () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-wired-"));
  const js = join(dir, ".mcp.json");
  const tm = join(dir, "config.toml");
  writeFileSync(js, JSON.stringify({ mcpServers: { a: { command: "x", args: ["y"] } } }), "utf8");
  writeFileSync(tm, '[mcp_servers.b]\ncommand = "z"\n', "utf8");
  const wired = wiredServersIn([js, tm, join(dir, "absent.json")]);
  assert.deepEqual(
    wired.map((w) => [w.name, w.command, w.args]),
    [["a", "x", ["y"]], ["b", "z", []]],
  );
  rmSync(dir, { recursive: true, force: true });
});

test("the gate's mcp-servers-handshake check passes on ok and fails on bad wiring", () => {
  const f = fixtures();
  const dir = mkdtempSync(join(tmpdir(), "cp-gate-hs-"));
  const cfg = join(dir, ".mcp.json");
  const good = { mcpServers: { fixture: { command: process.execPath, args: [f.good] } } };
  writeFileSync(cfg, JSON.stringify(good), "utf8");
  const pass = verifyInstall(dir, { files: [cfg], mcpHandshake: true });
  assert.ok(pass.checks.find((c) => c.name === "mcp-servers-handshake")!.pass, JSON.stringify(pass.checks));

  const bad = { mcpServers: { fixture: { command: process.execPath, args: [f.chatter] } } };
  writeFileSync(cfg, JSON.stringify(bad), "utf8");
  const fail = verifyInstall(dir, { files: [cfg], mcpHandshake: true });
  assert.equal(fail.checks.find((c) => c.name === "mcp-servers-handshake")!.pass, false);

  const missing = { mcpServers: { fixture: { command: "cp-definitely-not-a-real-command-xyz", args: [] } } };
  writeFileSync(cfg, JSON.stringify(missing), "utf8");
  const note = verifyInstall(dir, { files: [cfg], mcpHandshake: true });
  const check = note.checks.find((c) => c.name === "mcp-servers-handshake")!;
  assert.ok(check.pass, "a not-yet-installed tool must not fail the gate");
  assert.ok(check.detail.includes("not-on-path"));

  rmSync(dir, { recursive: true, force: true });
  rmSync(f.dir, { recursive: true, force: true });
});

test("without the flag, the gate does not add the handshake check", () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-gate-nohs-"));
  writeFileSync(join(dir, "CLAUDE.md"), "# Rules\n", "utf8");
  const r = verifyInstall(dir);
  assert.equal(r.checks.find((c) => c.name === "mcp-servers-handshake"), undefined);
  rmSync(dir, { recursive: true, force: true });
});
