// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// The startup hook (payload/hooks/session-start), run as a harness runs it.
// Run: node --experimental-strip-types --test src/emit/session-start-hook.test.ts
// Each case builds a scratch project, runs the script under bash and parses its
// stdout. On Windows the bash is Git's, at the paths run-hook.cmd tries, never a
// bare `bash` (that can be WSL's); with none there, every case skips.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HOOK = join(REPO, "payload", "hooks", "session-start");
const HEADER = "CONTINUE HERE, from memory/MEMORY.md as last saved. Check it against the files before acting on it.";
const CUT = "(cut at 2,000 bytes; the rest is in memory/MEMORY.md)";
const CAP = 2000;

// On macOS the system bash 3.2 at /bin/bash, with /usr/bin first on PATH so the
// hook's awk is BSD awk, not a Homebrew gawk the runner may put ahead of it.
const DARWIN_PATH = "/usr/bin:/bin";

function hookBash(): string | undefined {
  if (process.platform === "darwin") return "/bin/bash";
  if (process.platform !== "win32") return "bash";
  return ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files (x86)\\Git\\bin\\bash.exe"].find((p) =>
    existsSync(p),
  );
}
const BASH = hookBash();
const SKIP = BASH ? false : "no Git bash at the paths run-hook.cmd tries";

// A scratch project; `index` (text or raw bytes) becomes memory/MEMORY.md.
function project(index?: string | Buffer, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-hook-"));
  if (index !== undefined) {
    mkdirSync(join(dir, "memory"), { recursive: true });
    writeFileSync(join(dir, "memory", "MEMORY.md"), index);
  }
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, "utf8");
  return dir;
}

// Run the hook. With `stdinCwd`, CLAUDE_PROJECT_DIR is unset and the project
// arrives as JSON on stdin, the way Codex passes it.
function runHook(dir: string, stdinCwd = false): { stdout: Buffer; status: number | null } {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env["CLAUDE_PROJECT_DIR"];
  if (!stdinCwd) env["CLAUDE_PROJECT_DIR"] = dir;
  if (process.platform === "darwin") env["PATH"] = DARWIN_PATH + ":" + (env["PATH"] ?? "");
  const r = spawnSync(BASH!, [HOOK], {
    env,
    input: stdinCwd ? JSON.stringify({ session_id: "x", cwd: dir, source: "startup" }) : "",
    timeout: 30_000,
  });
  return { stdout: r.stdout ?? Buffer.alloc(0), status: r.status };
}

// The context the hook injects; undefined when it printed nothing.
function context(dir: string, stdinCwd = false): string | undefined {
  const { stdout, status } = runHook(dir, stdinCwd);
  assert.equal(status, 0, "the hook always exits 0");
  const text = stdout.toString("utf8").trim();
  if (text === "") return undefined;
  const parsed = JSON.parse(text) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
  assert.equal(parsed.hookSpecificOutput?.hookEventName, "SessionStart");
  return parsed.hookSpecificOutput?.additionalContext;
}

// The lines of the injected body, the header line taken off.
function body(ctx: string | undefined): string[] {
  assert.ok(ctx !== undefined, "the hook printed context");
  const lines = ctx.split("\n");
  assert.equal(lines[0], HEADER);
  return lines.slice(1);
}

const index = (section: string, after = "## Sessions\n\n- [Example](sessions/x.md)\n"): string =>
  `# Memory Index: Example\n\nKeep entries to one line.\n\n## CONTINUE HERE\n${section}\n${after}`;
const SEED_LINE =
  "`{{CONTINUE_HERE}}` *(Set by the first-run bootstrap, then updated at the end of every session with current state + next steps. Until initialized, this is empty.)*";
const FILLED = "Working on the seed fix.\nNext: run the suite.\nThen: stop for S3.";

function withProject(index: string | Buffer | undefined, files: Record<string, string>, fn: (dir: string) => void): void {
  const dir = project(index, files);
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("hook: silent when the index is missing, holds only the seed token, or the section is blank", { skip: SKIP }, () => {
  withProject(undefined, {}, (dir) => assert.equal(context(dir), undefined, "missing"));
  withProject(index(SEED_LINE + "\n"), {}, (dir) => assert.equal(context(dir), undefined, "seed token"));
  withProject(index("\n\n"), {}, (dir) => assert.equal(context(dir), undefined, "blank"));
});

test("hook: a user's literal {{x}} in CLAUDE.md gets the CONTINUE HERE output, no reminder", { skip: SKIP }, () => {
  withProject(index(FILLED + "\n"), { "CLAUDE.md": "# Mine\n\nTemplate: {{x}}\n" }, (dir) => {
    const ctx = context(dir);
    assert.deepEqual(body(ctx), FILLED.split("\n"));
    assert.ok(!/not personalized/.test(ctx!), ctx);
  });
});

test("hook: a filled section of three lines is injected exactly, under the header", { skip: SKIP }, () => {
  withProject(index(FILLED + "\n"), {}, (dir) => {
    assert.equal(context(dir), HEADER + "\n" + FILLED);
  });
});

test("hook: quotes, a backslash, a tab and a non-ASCII character round-trip, and CRLF leaves no \\r", { skip: SKIP }, () => {
  const line = 'He said "go" \\ then\tleft · done';
  withProject(index(line + "\n").replace(/\n/g, "\r\n"), {}, (dir) => {
    const ctx = context(dir);
    assert.deepEqual(body(ctx), [line]);
    assert.ok(!ctx!.includes("\r"), "no carriage return");
  });
});

test("hook: a long section is cut on a line boundary at 2,000 bytes", { skip: SKIP }, () => {
  const lines = Array.from({ length: 62 }, (_, i) => `line ${String(i).padStart(3, "0")} ` + "x".repeat(70)); // 79 bytes + \n
  withProject(index(lines.join("\n") + "\n"), {}, (dir) => {
    const b = body(context(dir));
    assert.equal(b[b.length - 1], CUT);
    const kept = b.slice(0, -1);
    assert.ok(Buffer.byteLength(kept.join("\n"), "utf8") <= CAP, "at most 2,000 bytes");
    assert.deepEqual(kept, lines.slice(0, kept.length), "whole lines, in order");
    assert.ok(kept.length >= 24, `kept ${kept.length} lines`);
  });
});

test("hook: a first line over the cap with spaces is cut at a space", { skip: SKIP }, () => {
  const long = Array.from({ length: 500 }, (_, i) => `w${i}`).join(" ").padEnd(3000, " z").slice(0, 3000);
  withProject(index(long + "\nsecond line\n"), {}, (dir) => {
    const b = body(context(dir));
    assert.equal(b.length, 2, JSON.stringify(b));
    assert.equal(b[1], CUT);
    assert.ok(Buffer.byteLength(b[0]!, "utf8") <= CAP);
    assert.ok(long.startsWith(b[0]!), "a prefix of the line");
    assert.equal(long[b[0]!.length], " ", "cut at a space");
  });
});

test("hook: without CLAUDE_PROJECT_DIR, the project comes from cwd on stdin", { skip: SKIP }, () => {
  withProject(index(FILLED + "\n"), {}, (dir) => {
    assert.equal(context(dir, true), HEADER + "\n" + FILLED);
  });
});

test("hook: a dated heading, and a heading with a trailing space, both match", { skip: SKIP }, () => {
  for (const heading of ["## CONTINUE HERE (2026-12-02)", "## CONTINUE HERE "]) {
    const text = index(FILLED + "\n").replace("## CONTINUE HERE\n", heading + "\n");
    withProject(text, {}, (dir) => assert.equal(context(dir), HEADER + "\n" + FILLED, heading));
  }
  // Guard: a heading that only starts with the words is another section.
  const other = index(FILLED + "\n").replace("## CONTINUE HERE\n", "## CONTINUE HEREAFTER\n");
  withProject(other, {}, (dir) => assert.equal(context(dir), undefined, "HEREAFTER"));
});

test("hook: a seed token line above a real entry injects the entry only", { skip: SKIP }, () => {
  withProject(index(SEED_LINE + "\nThe real entry.\n"), {}, (dir) => {
    assert.equal(context(dir), HEADER + "\nThe real entry.");
  });
});

test("hook: an index over 64 KB with CONTINUE HERE first is cut at 2,000 bytes", { skip: SKIP }, () => {
  const lines = Array.from({ length: 1000 }, (_, i) => `entry ${i} ` + "y".repeat(70));
  const text = `# Memory Index\n\n## CONTINUE HERE\n${lines.join("\n")}\n\n## Sessions\n`;
  assert.ok(Buffer.byteLength(text) > 64 * 1024);
  withProject(text, {}, (dir) => {
    const b = body(context(dir));
    assert.equal(b[b.length - 1], CUT);
    assert.ok(Buffer.byteLength(b.slice(0, -1).join("\n"), "utf8") <= CAP);
    assert.equal(b[0], lines[0]);
  });
});

test("hook: a first line of multi-byte characters with no space is cut on a character boundary", { skip: SKIP }, () => {
  const long = "\u65e5".repeat(1000); // 3,000 bytes, no ASCII space
  withProject(index(long + "\n"), {}, (dir) => {
    const { stdout } = runHook(dir);
    new TextDecoder("utf-8", { fatal: true }).decode(stdout); // throws on a split character
    const b = body(context(dir));
    assert.equal(b[b.length - 1], CUT);
    assert.ok(Buffer.byteLength(b[0]!, "utf8") <= CAP);
    assert.ok(b[0]!.length > 0 && long.startsWith(b[0]!), "a whole-character prefix");
  });
});

test("hook: a cp1252 byte in the section exits 0 with JSON that parses after a lenient decode", { skip: SKIP }, () => {
  const bytes = Buffer.concat([
    Buffer.from(index("").split("## CONTINUE HERE\n")[0] + "## CONTINUE HERE\nCaf", "utf8"),
    Buffer.from([0xe9]),
    Buffer.from(" entry\n\n## Sessions\n", "utf8"),
  ]);
  withProject(bytes, {}, (dir) => {
    const b = body(context(dir));
    assert.equal(b.length, 1);
    assert.ok(b[0]!.startsWith("Caf") && b[0]!.endsWith(" entry"), JSON.stringify(b));
  });
});

test("hook: a heading-shaped line inside a fenced code block stays in the section", { skip: SKIP }, () => {
  const section = ["Next: build it.", "```bash", "# build the bundle", "## not a heading", "npm run build", "```", "Then: ship."];
  withProject(index(section.join("\n") + "\n"), {}, (dir) => {
    assert.deepEqual(body(context(dir)), section);
  });
});
