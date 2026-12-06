// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Repo hygiene test. Run: node --experimental-strip-types --test src/repo-hygiene.test.ts
// Scans every tracked and untracked-but-not-ignored text file for strings that must
// never ship: personal home paths, phone numbers, stray email addresses, and dated
// notes inside the rule payload. Every pattern is a generic shape; the one allowed
// email is read from package.json.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

// Names that read as obvious placeholders. Anything else after a Users or home
// segment is reported, not allowed.
const PLACEHOLDER_NAMES = new Set([
  "example", "you", "name", "user", "username", "yourname", "your-name", "your_name", "me",
]);

const RESERVED_DOMAINS = [/\.test$/i, /\.invalid$/i, /\.example$/i, /^example\.(com|org|net)$/i, /\.example\.(com|org|net)$/i];

const DRIVE_PATH = /[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)([^\\/\s"'`;,)]+)/gi;
const UNIX_USERS = /(?<![\w.~-])(?:\/[A-Za-z])?\/Users\/([^/\s"'`;,)]+)/g;
const UNIX_HOME = /(?<![\w.~-])\/home\/([^/\s"'`;,)]+)/g;
const PHONE = /(?<![\w.+-])(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w-])/g;
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const ISO_DATE = /(?<![\w-])\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![\w-])/g;

export type Finding = { file: string; line: number; cls: string };

function isPlaceholder(raw: string): boolean {
  const name = raw.replace(/[<>%${}\[\]]/g, "").toLowerCase();
  if (name === "" || !/[a-z0-9]/.test(name)) return true; // a glob or an empty slot
  return PLACEHOLDER_NAMES.has(name);
}

function authorEmail(): string {
  const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  const raw = typeof pkg.author === "string" ? pkg.author : pkg.author?.email ?? "";
  const m = /<([^>]+)>/.exec(raw);
  return (m ? m[1] : raw.includes("@") ? raw.trim() : "").toLowerCase();
}

function isReservedDomain(domain: string): boolean {
  return RESERVED_DOMAINS.some((re) => re.test(domain));
}

export function scanText(file: string, text: string, allowedEmail: string): Finding[] {
  const out: Finding[] = [];
  const seen = new Set<string>();
  const ruleContent = file.startsWith("payload/") || file.startsWith(".rulesync/");
  const lines = text.split(/\r?\n/);
  lines.forEach((ln, i) => {
    const at = (cls: string) => {
      if (seen.has(`${i}:${cls}`)) return;
      seen.add(`${i}:${cls}`);
      out.push({ file, line: i + 1, cls });
    };
    for (const re of [DRIVE_PATH, UNIX_USERS, UNIX_HOME]) {
      for (const m of ln.matchAll(re)) if (!isPlaceholder(m[1])) at("home-path");
    }
    for (const _ of ln.matchAll(PHONE)) at("phone");
    for (const m of ln.matchAll(EMAIL)) {
      if (m[0].toLowerCase() === allowedEmail) continue;
      if (isReservedDomain(m[1])) continue;
      at("email");
    }
    if (ruleContent) for (const _ of ln.matchAll(ISO_DATE)) at("iso-date");
  });
  return out;
}

function listFiles(): string[] {
  const raw = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: REPO,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return [...new Set(raw.split("\0").filter(Boolean))];
}

function readText(rel: string): string | null {
  const abs = join(REPO, rel);
  if (!existsSync(abs)) return null; // listed but deleted in the working tree
  if (!statSync(abs).isFile()) return null; // a nested repository is listed as a folder; its files never ship
  const buf = readFileSync(abs);
  if (buf.subarray(0, 8192).includes(0)) return null; // binary
  return buf.toString("utf8");
}

test("the scan fails closed on a bad file list", () => {
  const files = listFiles();
  assert.ok(files.length > 0, "git listed no files");
  assert.ok(files.includes("scaffold/MEMORY.md"), "scaffold/MEMORY.md is not in the file list");
});

test("the detectors flag what they should and pass what they should", () => {
  const sep = String.fromCharCode(92);
  const bad = [
    ["C:" + sep + "Users" + sep + "someone" + sep + "x", "home-path"],
    ["C:" + sep + sep + "Users" + sep + sep + "someone", "home-path"],
    ["C:/" + "Users/" + "someone/x", "home-path"],
    ["/Users/" + "someone/x", "home-path"],
    ["/home/" + "someone/x", "home-path"],
    ["/c/" + "Users/" + "someone/x", "home-path"],
    ["c:" + sep + "users" + sep + "someone" + sep + "x", "home-path"],
    ["cd /home/" + "someone", "home-path"],
    ["call " + ["(212)", "555", "0100"].join("-").replace(")-", ") "), "phone"],
    ["call " + ["1", "212", "555", "0100"].join("-"), "phone"],
    ["write to " + "someone" + "@" + "mail." + "co", "email"],
  ];
  for (const [text, cls] of bad) {
    assert.ok(scanText("docs/x.md", text, "").some((f) => f.cls === cls), `missed ${cls}: ${text}`);
  }
  assert.ok(scanText("payload/x.md", "noted " + ["2026", "01", "02"].join("-"), "").some((f) => f.cls === "iso-date"));
  assert.ok(scanText(".rulesync/x.md", "noted " + ["2026", "01", "02"].join("-"), "").some((f) => f.cls === "iso-date"));
  assert.equal(scanText("docs/x.md", "noted " + ["2026", "01", "02"].join("-"), "").length, 0, "dates are fine outside rule content");

  const good = [
    "C:" + sep + "Users" + sep + "you" + sep + "x",
    "/home/" + "example/x",
    "/Users/<user>/x",
    "C:" + sep + "Users" + sep + "<name>",
    "sha256 " + "a".repeat(64),
    "version 1.2.3 and 10.20.30",
    "stamp 1700000000000",
    "id " + ["123", "456", "7890123"].join("-"),
    "mail " + "someone" + "@" + "example.com",
    "mail " + "someone" + "@" + "host.test",
    "pkg " + "@types" + "/node",
    "see " + "https://" + "example.com/home/about",
    "the /home/ folder",
  ];
  for (const text of good) {
    assert.deepEqual(scanText("payload/x.md", text, ""), [], `false positive: ${text}`);
  }
  assert.deepEqual(scanText("payload/x.md", "from " + "me" + "@" + "own.dev", "me" + "@" + "own.dev"), [], "the allowed email passes");
});

test("no tracked or unignored file holds a home path, phone number, stray email or rule-content date", () => {
  const allowedEmail = authorEmail();
  const findings: Finding[] = [];
  for (const rel of listFiles()) {
    const text = readText(rel);
    if (text === null) continue;
    findings.push(...scanText(rel, text, allowedEmail));
  }
  const msg = findings.map((f) => `${f.file}:${f.line} ${f.cls}`).join("\n");
  assert.equal(findings.length, 0, `hygiene findings (${findings.length}):\n${msg}`);
});

test("no shipped file says the memory index is auto-loaded or that the payload stays small", () => {
  // Session state reaches a session through the startup hook where a harness
  // runs it, and through the rules' read-the-index step everywhere else; no
  // harness loads conduct's memory/MEMORY.md on its own.
  const shipped = (f: string): boolean =>
    (f.startsWith("payload/") ||
      f.startsWith("scaffold/") ||
      f.startsWith(".rulesync/") ||
      f === "README.md" ||
      f.startsWith("docs/")) &&
    !f.startsWith("docs/plans/");
  const hits: string[] = [];
  for (const f of listFiles().filter(shipped)) {
    const text = readText(f);
    if (text === null) continue;
    text.split(/\r?\n/).forEach((ln, i) => {
      if (/auto-loaded/i.test(ln) || /stays small/.test(ln)) hits.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(hits, []);
});

test("the bootstrap procedure lists every safety rule string for both emit paths", async () => {
  const { safetyFragment } = await import("./setup/safety.ts");
  const all = { attribution: "hide" as const, ruleFileAsk: true, gitAsk: true, envDeny: true };
  // The fallback path writes AGENTS.md and the memory corpus; the generator
  // path adds CLAUDE.md and the .claude/agents and .claude/commands folders.
  // The enterprise profile adds its own memory prefix.
  const fallback = ["AGENTS.md", "memory/feedback_x.md", "memory/user_x.md"];
  const generator = [...fallback, "CLAUDE.md", ".claude/agents/x.md", ".claude/commands/x.md", "memory/enterprise_x.md"];
  const doc = readFileSync(join(REPO, "docs", "bootstrap-procedure.md"), "utf8");
  const missing = new Set<string>();
  for (const p of [fallback, generator]) {
    const f = safetyFragment(all, p);
    for (const r of [...(f.permissions?.ask ?? []), ...(f.permissions?.deny ?? [])]) {
      if (!doc.includes("`" + r + "`")) missing.add(r);
    }
  }
  assert.deepEqual([...missing], []);
});
