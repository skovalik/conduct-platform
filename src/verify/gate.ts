// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// The post-install verification gate (conduct's Phase-5 gate, adapted). After an
// install personalizes the files, this runs before the install is marked complete
// (the lifecycle commit point). On any failure the install stays incomplete. This
// gate checks install COMPLETENESS plus secret-shaped values; proper-noun and PII
// checks are out of its scope.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { TOKEN_NAMES } from "../emit/substitute.ts";
import { mcpHandshake, wiredServersIn } from "./handshake.ts";

export interface Check {
  name: string;
  pass: boolean;
  detail: string;
}
export interface VerifyResult {
  checks: Check[];
  allPass: boolean;
}

const SECRET_RES: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/,
];

// Residual in-band markers that must not survive into a finished install:
// conduct's KIT_STATUS / BOOTSTRAP_STATUS, a literal plugin-path var, or any
// unresolved shell-style ${...}.
const MARKER_RES: RegExp[] = [
  /KIT_STATUS/,
  /BOOTSTRAP_STATUS/,
  /CLAUDE_PLUGIN_ROOT/,
  /\$\{[A-Za-z_]/,
];

const TEXT_EXT = [".md", ".json", ".toml", ".txt", ".yml", ".yaml"];

function walk(root: string, acc: string[]): string[] {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return acc;
  }
  for (const e of entries) {
    if (e === "node_modules" || e === ".git") continue;
    const p = join(root, e);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(p, acc);
    else if (TEXT_EXT.some((x) => e.toLowerCase().endsWith(x))) acc.push(p);
  }
  return acc;
}

function existsFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

// One piece of content the checks read: `text` is what conduct wrote into the
// file at `path` (its region text, or its own config keys and values), never
// the user's text around it. Links in it resolve from the folder of `path`.
export interface GateTarget {
  path: string;
  text: string;
}

export function verifyInstall(
  root: string,
  opts: {
    seededTokens?: string[];
    files?: string[];
    // With targets, the content checks (tokens, markers, links, secrets, the
    // enterprise section) read each target's text, never the file (the one
    // exception is the heading check over `sectionFiles`). A target
    // whose path no longer exists is skipped. `files` still feeds the
    // handshake's server discovery.
    targets?: GateTarget[];
    mcpHandshake?: boolean;
    // The install profile: enterprise asserts the boundary content is present;
    // personal asserts it is absent. Omitted (unit tests, legacy callers) skips
    // the check entirely.
    profile?: "personal" | "enterprise";
    // Enterprise only: files the section check reads for the
    // "## Enterprise Conduct:" heading and nothing else (a presence check, as
    // the detail file's path check is). The orchestrator names an AGENTS.md
    // entry here when it gives no target because it is in conflict or kept
    // (a standing conflict, unconfirmed, or kept). No other check reads them.
    sectionFiles?: string[];
    // Enterprise: servers the gate must prove ABSENT from the destination's
    // live MCP configs. A named exception to artifact scoping: the fallback
    // path records no MCP artifact, and a survivor from a prior install lives
    // in the DESTINATION config, so the probe reads the named dest paths
    // read-only. Unparseable probe content fails closed: an unverifiable
    // config cannot prove a blocked server absent.
    blockedServers?: string[];
    probeConfigs?: string[];
    // The servers the handshake may start: conduct's accepted set. Every other
    // server found in the files is listed as not started, never spawned (an
    // older install may have wired a server the user never accepted).
    // Undefined keeps the old behavior: every wired server is handshaken.
    handshakeOnly?: string[];
  } = {},
): VerifyResult {
  // With an explicit file list (the install record's artifacts) scan ONLY those,
  // so the gate never reads or false-fails on the user's unrelated files. Without
  // it, walk(root) keeps the simple whole-tree mode (used by the unit tests).
  const isText = (f: string): boolean => TEXT_EXT.some((x) => f.toLowerCase().endsWith(x));
  const files = opts.files ? opts.files.filter((f) => isText(f) && existsFile(f)) : walk(root, []);
  // What the content checks read: the targets' text (conduct's own content in
  // each file, as the install record holds it), or each file whole.
  const contents: GateTarget[] = opts.targets
    ? opts.targets.filter((t) => isText(t.path) && existsFile(t.path))
    : files.map((f) => ({ path: f, text: readFileSync(f, "utf8") }));
  const seeded = new Set(opts.seededTokens ?? ["CONTINUE_HERE"]);
  const checks: Check[] = [];

  // 1. No leftover tokens (an unfilled {{TOKEN}} means a partial install).
  const tokenHits: string[] = [];
  for (const { path: f, text: t } of contents) {
    for (const name of TOKEN_NAMES) {
      if (seeded.has(name)) continue;
      if (t.includes("{{" + name + "}}")) tokenHits.push(`${relative(root, f)} {{${name}}}`);
    }
  }
  checks.push({
    name: "no-leftover-tokens",
    pass: tokenHits.length === 0,
    detail: tokenHits.slice(0, 5).join("; ") || "no unfilled tokens",
  });

  // 2. No residual markers or plugin-path literals.
  const markerHits: string[] = [];
  for (const { path: f, text: t } of contents) {
    if (MARKER_RES.some((re) => re.test(t))) markerHits.push(relative(root, f));
  }
  checks.push({
    name: "no-residual-markers",
    pass: markerHits.length === 0,
    detail: [...new Set(markerHits)].slice(0, 5).join("; ") || "no markers or plugin-path literals",
  });

  // 3. Relative markdown links resolve (the memory index points to real files).
  const broken: string[] = [];
  for (const { path: f, text: t } of contents.filter((x) => x.path.toLowerCase().endsWith(".md"))) {
    const linkRe = /\]\(([^)]+\.md)\)/g;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(t)) !== null) {
      const target = m[1]!;
      if (/^[a-z]+:/i.test(target)) continue; // skip URLs
      try {
        statSync(join(dirname(f), target));
      } catch {
        broken.push(`${relative(root, f)} -> ${target}`);
      }
    }
  }
  checks.push({
    name: "links-resolve",
    pass: broken.length === 0,
    detail: broken.slice(0, 5).join("; ") || "all relative links resolve",
  });

  // 4. No secret-shaped values.
  const secretHits: string[] = [];
  for (const { path: f, text: t } of contents) {
    if (SECRET_RES.some((re) => re.test(t))) secretHits.push(relative(root, f));
  }
  checks.push({
    name: "no-secrets",
    pass: secretHits.length === 0,
    detail: [...new Set(secretHits)].slice(0, 5).join("; ") || "no secret-shaped values",
  });

  // 4c. Blocked servers are absent from the destination's live MCP configs.
  // This reads each probe config whole, never a target: a blocked server in
  // the destination config fails compliance whoever wrote it.
  if (opts.profile === "enterprise" && (opts.blockedServers?.length ?? 0) > 0) {
    const hits: string[] = [];
    const unverifiable: string[] = [];
    for (const cfg of opts.probeConfigs ?? []) {
      if (!existsFile(cfg)) continue;
      const raw = readFileSync(cfg, "utf8");
      let names: string[] = [];
      try {
        if (cfg.toLowerCase().endsWith(".toml")) {
          const m = raw.match(/^\s*\[mcp_servers\.([A-Za-z0-9_-]+)\]/gm) ?? [];
          names = m.map((s) => s.replace(/^\s*\[mcp_servers\./, "").replace(/\]$/, ""));
        } else {
          const parsed = JSON.parse(raw) as {
            mcpServers?: Record<string, unknown>;
            mcp_servers?: Record<string, unknown>;
          };
          names = [
            ...Object.keys(parsed.mcpServers ?? {}),
            ...Object.keys(parsed.mcp_servers ?? {}),
          ];
        }
      } catch {
        unverifiable.push(relative(root, cfg));
        continue;
      }
      for (const b of opts.blockedServers!) {
        if (names.includes(b)) hits.push(`${relative(root, cfg)}: ${b}`);
      }
    }
    checks.push({
      name: "blocked-servers-absent",
      pass: hits.length === 0 && unverifiable.length === 0,
      detail:
        hits.length > 0
          ? `blocked server(s) present: ${hits.slice(0, 5).join("; ")}`
          : unverifiable.length > 0
            ? `cannot verify (unparseable config): ${unverifiable.join("; ")}`
            : "no blocked servers in the destination configs",
    });
  }

  // 4b. Enterprise content matches the profile: the boundary section and the
  // detail file are present exactly when the profile says they should be. A
  // personal install carrying enterprise content (or the inverse) is a staging
  // bug this catches at the gate, not at the user's first session.
  if (opts.profile) {
    const wantEnterprise = opts.profile === "enterprise";
    const SECTION = "## Enterprise Conduct:";
    // The section is read from the content checked, and on enterprise also
    // from the sectionFiles, for the heading only.
    const sectionPresent =
      contents.some((c) => c.path.toLowerCase().endsWith(".md") && c.text.includes(SECTION)) ||
      (wantEnterprise &&
        (opts.sectionFiles ?? []).some(
          (f) => f.toLowerCase().endsWith(".md") && existsFile(f) && readFileSync(f, "utf8").includes(SECTION),
        ));
    // The detail file is judged by its path among the gate's files (a path is
    // never the user's text).
    const detailPresent = files.some((f) =>
      f.replace(/\\/g, "/").endsWith("/enterprise_data-boundary.md"),
    );
    const pass = wantEnterprise ? sectionPresent && detailPresent : !sectionPresent && !detailPresent;
    checks.push({
      name: "enterprise-content-matches-profile",
      pass,
      detail: wantEnterprise
        ? `enterprise: section ${sectionPresent ? "present" : "MISSING"}, detail file ${detailPresent ? "present" : "MISSING"}`
        : `personal: enterprise section ${sectionPresent ? "PRESENT (must not be)" : "absent"}, detail file ${detailPresent ? "PRESENT (must not be)" : "absent"}`,
    });
  }

  // 5. (opt-in) Wired MCP servers actually handshake. This is the check the first
  // release lacked: an unrunnable launch command shipped clean because nothing
  // ever spawned it. Only a definitive non-handshake (the process exits without
  // an initialize response) fails: a tool not yet on PATH and an indeterminate
  // timeout are honest notes, never a rollback.
  // Server discovery reads the files whole, never a target: it starts only the
  // accepted set (handshakeOnly), so a user's own server is never started and
  // cannot fail it.
  if (opts.mcpHandshake) {
    const wired = wiredServersIn(
      files.filter((f) => f.toLowerCase().endsWith(".json") || f.toLowerCase().endsWith(".toml")),
    );
    const only = opts.handshakeOnly ? new Set(opts.handshakeOnly) : undefined;
    const failures: string[] = [];
    const details: string[] = [];
    const notStarted: string[] = [];
    for (const s of wired) {
      if (only && !only.has(s.name)) {
        notStarted.push(`${s.name}: not started (not in conduct's accepted set)`);
        continue;
      }
      const h = mcpHandshake(s.command, s.args);
      details.push(`${s.name}: ${h.status} (${h.detail})`);
      if (h.status === "no-handshake") failures.push(s.name);
    }
    checks.push({
      name: "mcp-servers-handshake",
      pass: failures.length === 0,
      detail: wired.length
        ? [...details.slice(0, 5), ...notStarted].join("; ")
        : "no wired MCP servers to handshake",
    });
  }

  return { checks, allPass: checks.every((c) => c.pass) };
}
