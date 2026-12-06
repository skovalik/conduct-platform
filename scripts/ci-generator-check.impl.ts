// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// The strip-types implementation behind ci-generator-check.mjs. Runs the real
// generator through the orchestrator once per named harness and asserts, for
// each: it did NOT fall back, the gate passed, AGENTS.md exists under
// Antigravity's 24,000-byte rule-file cap, and the harness got exactly the
// files it should (MCP configs only for accepted servers; Gemini's GEMINI.md
// import stub), and memory/MEMORY.md is the state index (the seed token, no
// rule links). The claude hook case also runs the installed startup hook on a
// filled CONTINUE HERE and wants JSON that carries it. The claude safety case
// wants every safety rule in .claude/settings.json, the generator path's
// Edit(/CLAUDE.md) included; the plain claude case prints the settings file
// the generator writes on its own (or that there is none), so whether it
// emits permissions lists is seen, not assumed. Exit 1 on any failure so CI
// goes red.
//
// --no-mcp-handshake turns the gate's MCP handshake off (verifyMcp: false).
// Local runs MUST pass it: a handshake starts the wired server, and context7
// starts through npx, which downloads it. CI omits the flag and keeps exactly
// one live handshake (claude with context7 accepted).

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runSetup } from "../src/setup/orchestrate.ts";
import { ENV_DENY_RULES, GIT_ASK_RULES, type SafetySelection } from "../src/setup/safety.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const AGENTS_MD_CAP = 24_000; // Antigravity truncates a rule file over 24,000 bytes

const TOKENS: Record<string, string> = {
  USER_NAME: "CI", ROLE_BACKGROUND: "ci", USER_FOCUS: "ci", NEUROTYPE: "neutral",
  OS: "linux", SHELL: "bash", WORKSPACE_ROOT: "/ci", MEMORY_PATH: "/ci/memory",
  TASK_TRACKER: "none", REFERENCE_FILES: "none", COMMIT_ATTRIBUTION: "single-author",
  SCREENSHOT_PATH: "/tmp", DETECTED_TOOLING: "none",
};

// The six enterprise tokens at the top of the 60-to-120-character range, so the
// AGENTS.md size check runs against the largest realistic enterprise install.
const pad = (s: string): string => (s + " " + "x".repeat(120)).slice(0, 120);
const ENTERPRISE_TOKENS: Record<string, string> = {
  ...TOKENS,
  ORG_NAME: pad("Example Organization"),
  ORG_ROLE: pad("clinical development"),
  ACCOUNT_TIER_VERIFIED: pad("Enterprise workspace, verified via /status"),
  DATA_NEVER_PASTE: pad("unreleased trial data, regulatory correspondence, credentials"),
  COMPLIANCE_CONTACT: pad("the org compliance office"),
  ORG_POLICY_STATE: pad("written AI policy pending; conservative defaults apply"),
};

export interface CheckOpts {
  noHandshake: boolean;
  accepted?: string[];
  profile?: "enterprise";
  hook?: boolean;
  safety?: SafetySelection;
}

function mcpServerNames(path: string): string[] {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Record<string, unknown> };
  return Object.keys(parsed.mcpServers ?? {}).sort();
}

// The bash the hook runs under. On Windows, Git's bash at the paths
// run-hook.cmd tries first, never a bare `bash` (that can be WSL's); on macOS
// the system bash 3.2 at /bin/bash, run with /usr/bin first on PATH so the
// hook's awk is BSD awk; elsewhere `bash`. Undefined when Windows has neither.
function hookBash(): string | undefined {
  if (process.platform === "darwin") return "/bin/bash";
  if (process.platform !== "win32") return "bash";
  return ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files (x86)\\Git\\bin\\bash.exe"].find((p) =>
    existsSync(p),
  );
}

// Fill CONTINUE HERE, run the installed startup hook as Claude Code does (with
// CLAUDE_PROJECT_DIR), and check it prints JSON that carries the section.
function checkHookPrints(dest: string, index: string, label: string): string[] {
  const bash = hookBash();
  if (!bash) {
    console.log(`SKIP: ${label}: no Git bash at the paths run-hook.cmd tries; the hook output is not checked.`);
    return [];
  }
  const nonce = "ci-continue-here-nonce: the startup hook carries this line";
  const lines = readFileSync(index, "utf8").split("\n");
  writeFileSync(index, lines.map((l) => (l.includes("{{CONTINUE_HERE}}") ? nonce : l)).join("\n"), "utf8");
  const run = spawnSync(bash, [join(dest, ".conduct-platform", "hooks", "session-start")], {
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: dest,
      ...(process.platform === "darwin" ? { PATH: "/usr/bin:/bin:" + (process.env["PATH"] ?? "") } : {}),
    },
    input: "",
    encoding: "utf8",
  });
  const out = (run.stdout ?? "").trim();
  if (out === "") return [`${label}: the startup hook printed nothing for a filled CONTINUE HERE`];
  try {
    const ctx = (JSON.parse(out) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput
      ?.additionalContext;
    if (!ctx || !ctx.includes(nonce)) return [`${label}: the startup hook's JSON does not carry CONTINUE HERE: ${out}`];
  } catch {
    return [`${label}: the startup hook printed output that is not JSON: ${out}`];
  }
  return [];
}

// One harness, one temp destination. Returns failure lines; empty means pass.
export function checkHarness(harness: string, opts: CheckOpts): string[] {
  const accepted = opts.accepted ?? [];
  const label =
    `${harness} ${JSON.stringify(accepted)}${opts.profile ? " " + opts.profile : ""}${opts.hook ? " hook" : ""}` +
    (opts.safety ? " safety" : "");
  const fail: string[] = [];
  const dest = mkdtempSync(join(tmpdir(), "cp-ci-gen-"));
  try {
    const report = runSetup({
      root: dest,
      scope: "project",
      harness,
      tokenMap: opts.profile === "enterprise" ? ENTERPRISE_TOKENS : TOKENS,
      tiers: ["core"],
      acceptedTools: accepted,
      committedAt: "2026-01-01",
      packageRoot: REPO,
      statePath: join(dest, "state.json"),
      verifyMcp: !opts.noHandshake,
      hook: opts.hook,
      profile: opts.profile,
      safety: opts.safety,
    });

    if (report.errors.length > 0) fail.push(`${label}: refused: ${report.errors.join("; ")}`);
    if (report.usedFallback) {
      const note = report.notes.find((n) => /generator/i.test(n)) ?? "(no generator note)";
      fail.push(`${label}: the generator fell back (rulesync did not run through the orchestrator): ${note}`);
    }
    if (!report.verify || !report.verify.allPass) {
      fail.push(`${label}: the verification gate did not pass: ${JSON.stringify(report.verify?.checks)}`);
    }

    const agents = join(dest, "AGENTS.md");
    if (!existsSync(agents)) fail.push(`${label}: AGENTS.md is missing`);
    else if (statSync(agents).size >= AGENTS_MD_CAP) {
      fail.push(`${label}: AGENTS.md is ${statSync(agents).size} bytes, not under ${AGENTS_MD_CAP}`);
    }

    const mcpJson = join(dest, ".mcp.json");
    const codexToml = join(dest, ".codex", "config.toml");
    const geminiMd = join(dest, "GEMINI.md");
    const geminiSettings = join(dest, ".gemini", "settings.json");

    if (harness === "claude") {
      if (!existsSync(join(dest, "CLAUDE.md"))) fail.push(`${label}: CLAUDE.md is missing`);
      if (accepted.length === 0) {
        if (existsSync(mcpJson)) fail.push(`${label}: .mcp.json exists with nothing accepted`);
      } else {
        const want = [...accepted].sort();
        const got = existsSync(mcpJson) ? mcpServerNames(mcpJson) : [];
        if (JSON.stringify(got) !== JSON.stringify(want)) {
          fail.push(`${label}: .mcp.json holds ${JSON.stringify(got)}, want exactly ${JSON.stringify(want)}`);
        }
        if (!opts.noHandshake) {
          const hs = report.verify?.checks.find((c) => c.name === "mcp-servers-handshake");
          if (!hs) fail.push(`${label}: no mcp-servers-handshake check ran`);
          else if (!hs.pass) fail.push(`${label}: handshake failed: ${hs.detail}`);
        }
      }
    }
    const claudeSettings = join(dest, ".claude", "settings.json");
    if (harness === "claude" && !opts.safety && !opts.hook && !opts.profile && accepted.length === 0) {
      const text = existsSync(claudeSettings) ? readFileSync(claudeSettings, "utf8").trim() : "(none)";
      console.log(`INFO: ${label}: the generator's .claude/settings.json: ${text}`);
    }
    if (harness === "claude" && opts.safety) {
      const cfg = existsSync(claudeSettings)
        ? (JSON.parse(readFileSync(claudeSettings, "utf8")) as {
            permissions?: { ask?: string[]; deny?: string[] };
            attribution?: unknown;
          })
        : {};
      const ask = cfg.permissions?.ask ?? [];
      const deny = cfg.permissions?.deny ?? [];
      const want = ["Edit(/CLAUDE.md)", "Edit(/AGENTS.md)", "Edit(/.claude/settings.json)", ...GIT_ASK_RULES];
      const missing = [...want.filter((r) => !ask.includes(r)), ...ENV_DENY_RULES.filter((r) => !deny.includes(r))];
      if (missing.length > 0) fail.push(`${label}: .claude/settings.json lacks ${JSON.stringify(missing)}`);
      if (JSON.stringify(cfg.attribution) !== JSON.stringify({ commit: "", pr: "", sessionUrl: false })) {
        fail.push(`${label}: .claude/settings.json attribution is ${JSON.stringify(cfg.attribution)}`);
      }
    }
    if (harness === "codex" && accepted.length === 0 && existsSync(codexToml)) {
      fail.push(`${label}: .codex/config.toml exists with nothing accepted`);
    }
    if (harness === "gemini") {
      if (!existsSync(geminiMd)) fail.push(`${label}: GEMINI.md is missing`);
      else if (readFileSync(geminiMd, "utf8").trim() !== "@./AGENTS.md") {
        fail.push(`${label}: GEMINI.md is not the one-line import stub`);
      }
      if (accepted.length === 0 && !opts.hook && existsSync(geminiSettings)) {
        fail.push(`${label}: .gemini/settings.json exists with nothing accepted and no hook`);
      }
    }
    if (harness === "antigravity") {
      if (existsSync(geminiMd)) fail.push(`${label}: GEMINI.md exists`);
      if (existsSync(geminiSettings)) fail.push(`${label}: .gemini/settings.json exists`);
    }

    // The memory index holds state only: the seed token, and no rule links
    // (the rule index lives once, in the always-loaded rules).
    const index = join(dest, "memory", "MEMORY.md");
    if (!existsSync(index)) fail.push(`${label}: memory/MEMORY.md is missing`);
    else {
      const text = readFileSync(index, "utf8");
      if (!text.includes("{{CONTINUE_HERE}}")) fail.push(`${label}: memory/MEMORY.md has no {{CONTINUE_HERE}} seed`);
      if (/\]\((feedback|user)_/.test(text)) fail.push(`${label}: memory/MEMORY.md still lists the rule links`);
      if (harness === "claude" && opts.hook) fail.push(...checkHookPrints(dest, index, label));
    }

    if (fail.length === 0) {
      const size = existsSync(agents) ? statSync(agents).size : 0;
      console.log(`OK: ${label}: real rulesync emitted through the orchestrator, the gate passed, AGENTS.md ${size} bytes.`);
    }
    return fail;
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
}

const noHandshake = process.argv.includes("--no-mcp-handshake");
const cases: Array<[string, Omit<CheckOpts, "noHandshake">]> = [
  ["claude", { accepted: [] }],
  ["claude", { accepted: ["context7"] }],
  ["claude", { accepted: [], hook: true }],
  ["claude", { accepted: [], safety: { attribution: "hide", ruleFileAsk: true, gitAsk: true, envDeny: true } }],
  ["codex", { accepted: [] }],
  ["gemini", { accepted: [] }],
  ["antigravity", { accepted: [] }],
  ["antigravity", { accepted: [], profile: "enterprise", hook: true }],
];

const failures: string[] = [];
for (const [harness, o] of cases) failures.push(...checkHarness(harness, { ...o, noHandshake }));
if (failures.length > 0) {
  for (const f of failures) console.error("FAIL: " + f);
  process.exit(1);
}
console.log(`OK: ${cases.length} harness case(s) pass${noHandshake ? " (MCP handshakes off)" : ""}.`);
