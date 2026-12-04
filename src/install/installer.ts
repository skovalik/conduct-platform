// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Install helpers consumed by the orchestrator (setup/orchestrate.ts): turn
// emitted, corpus, and scaffold files into lifecycle payload artifacts; build the
// per-tool companion offer; and compute the effective MCP set. Each stays small and
// individually testable; the orchestrator composes them into a full install.

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { detect, detectPackageManagers } from "../manifest/detect.ts";
import {
  MANIFEST,
  provenanceOf,
  type DepTier,
  type InstallMethod,
  type Provenance,
} from "../manifest/manifest.ts";
import { formatFor } from "../emit/generate.ts";
import type { PayloadArtifact } from "../lifecycle/lifecycle.ts";
import { valueAtPath, type Json } from "../lifecycle/merge/deep-merge.ts";

// The array values conduct owns element by element: its rules join a user's
// own list there, and uninstall takes out only conduct's. A new element path
// is one entry here.
export const ELEMENT_OWNED_PATHS = ["permissions.allow", "permissions.ask", "permissions.deny"];

function leafPaths(obj: Json, prefix: string, out: string[]): void {
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    const p = prefix ? prefix + "." + k : k;
    // An empty object is a leaf: it has no paths beneath it, but the key itself
    // must be owned or an `env: {}` we wrote survives every uninstall.
    if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v as Json).length > 0) {
      leafPaths(v as Json, p, out);
    } else {
      out.push(p);
    }
  }
}

// Convert emitted files into lifecycle payload artifacts. Markdown files install
// as a whole owned region; JSON/TOML install as owned key paths (so a user's
// existing config is merged into, never overwritten).
export function payloadFromEmitted(files: string[]): PayloadArtifact[] {
  const artifacts: PayloadArtifact[] = [];
  for (const path of files) {
    const fmt = formatFor(path);
    if (fmt === "markdown") {
      artifacts.push({ path, format: "markdown", markdownRegion: readFileSync(path, "utf8") });
    } else if (fmt === "json" || fmt === "toml") {
      const raw = readFileSync(path, "utf8");
      let obj: Json = {};
      try {
        obj = (fmt === "json" ? JSON.parse(raw) : parseToml(raw)) as Json;
      } catch {
        obj = {};
      }
      const keyPaths: string[] = [];
      // MCP server entries are wholly ours, so own mcpServers.<name> (mcp_servers
      // in TOML) as one subtree each: uninstall then removes the whole entry, env
      // and all, and never strands a husk. Everything else stays leaf-owned so a
      // user's sibling keys are never swept up.
      const rest: Json = { ...obj };
      for (const topKey of ["mcpServers", "mcp_servers"]) {
        const sub = obj[topKey];
        if (sub && typeof sub === "object" && !Array.isArray(sub)) {
          for (const name of Object.keys(sub as Json)) keyPaths.push(`${topKey}.${name}`);
          delete rest[topKey];
        }
      }
      leafPaths(rest, "", keyPaths);
      // A JSON artifact's element paths (those present) are owned element by
      // element, so they are not key paths.
      const elementPaths = fmt === "json" ? ELEMENT_OWNED_PATHS.filter((p) => valueAtPath(obj, p) !== undefined) : [];
      const ownedKeys = keyPaths.filter((k) => !elementPaths.some((e) => k === e || k.startsWith(e + ".")));
      artifacts.push({
        path,
        format: fmt,
        json: obj,
        jsonKeyPaths: ownedKeys,
        ...(elementPaths.length > 0 ? { jsonElementPaths: elementPaths } : {}),
      });
    }
  }
  return artifacts;
}

// Lay the on-demand memory rule corpus (conduct's payload) down as whole owned
// markdown files under the install's memory/ directory.
export function corpusArtifacts(corpusDir: string, destMemoryDir: string): PayloadArtifact[] {
  const arts: PayloadArtifact[] = [];
  if (!existsSync(corpusDir)) return arts;
  const walkMd = (dir: string, rel: string): void => {
    for (const e of readdirSync(dir)) {
      const abs = join(dir, e);
      const r = rel ? rel + "/" + e : e;
      if (statSync(abs).isDirectory()) walkMd(abs, r);
      else if (e.toLowerCase().endsWith(".md")) {
        arts.push({ path: join(destMemoryDir, r), format: "markdown", markdownRegion: readFileSync(abs, "utf8") });
      }
    }
  };
  walkMd(corpusDir, "");
  return arts;
}

// Lay the name-free scaffold under the install's memory/ directory: the state
// index (MEMORY.md, CONTINUE HERE and links, no rules) and an example session
// and wiki page. The index is a seed: written once, the user's once edited
// (the rule index lives in the always-loaded rules). Recurses, so sessions/
// and wiki/ land at the same relative paths under memory/.
export function scaffoldArtifacts(scaffoldDir: string, destMemoryDir: string): PayloadArtifact[] {
  const arts: PayloadArtifact[] = [];
  if (!existsSync(scaffoldDir)) return arts;
  const walkMd = (dir: string, rel: string): void => {
    for (const e of readdirSync(dir)) {
      const abs = join(dir, e);
      const r = rel ? rel + "/" + e : e;
      if (statSync(abs).isDirectory()) {
        walkMd(abs, r);
      } else if (e.toLowerCase().endsWith(".md")) {
        const art: PayloadArtifact = {
          path: join(destMemoryDir, r),
          format: "markdown",
          markdownRegion: readFileSync(abs, "utf8"),
        };
        if (rel === "" && e === "MEMORY.md") art.seed = true;
        arts.push(art);
      }
    }
  };
  walkMd(scaffoldDir, "");
  return arts;
}

export interface ToolOffer {
  name: string;
  tier: DepTier;
  method: InstallMethod;
  summary: string;
  hint: string;
  detected: boolean; // all prereqs present
  missingPrereqs: string[];
  action: "builtin" | "wire" | "offer-install" | "blocked-pending-approval";
  packageManagers?: string[]; // package/plugin methods: what is available on this OS
  provenance: Provenance; // who authored it; drives the enterprise gate and the disclosure sheet
}

// The org-approved unblock list for the enterprise profile, user-maintained at
// <root>/.conduct-platform/cleared-tools.json. Fail closed on every edge:
// absent = nothing cleared; unparseable = nothing cleared, with a note the
// caller surfaces (a broken approvals file must gate, not wave through).
export interface ClearedTools {
  names: string[];
  note?: string;
}

export function readClearedTools(root: string): ClearedTools {
  const path = join(root, ".conduct-platform", "cleared-tools.json");
  if (!existsSync(path)) return { names: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      clearedTools?: Array<{ name?: string }>;
    };
    const names = (parsed.clearedTools ?? [])
      .map((e) => e?.name)
      .filter((n): n is string => typeof n === "string" && n.length > 0);
    return { names };
  } catch {
    return {
      names: [],
      note: `cleared-tools.json at ${path} could not be parsed; treating NOTHING as cleared (fail closed). Fix the file to unblock approved tools.`,
    };
  }
}

// The per-tool offer setup presents. For each manifest entry in the chosen tiers:
// its detected state and the action. builtin = ships with conduct-platform; wire =
// an MCP tool whose prereqs are present (added to the harness MCP config on
// consent); offer-install = external, shown with an honest hint to
// install-with-consent or skip-with-instructions. Setup never auto-installs an
// external tool. Pure over detect(), so it is testable without side effects.
export interface OfferOptions {
  profile?: "personal" | "enterprise";
  clearedTools?: string[]; // names the org approved (enterprise profile)
}

export function buildToolOffers(tiers: DepTier[], opts: OfferOptions = {}): ToolOffer[] {
  const pms = detectPackageManagers().available;
  const enterprise = opts.profile === "enterprise";
  const cleared = new Set(opts.clearedTools ?? []);
  const offers: ToolOffer[] = [];
  for (const e of MANIFEST) {
    if (!tiers.includes(e.tier)) continue;
    const d = detect(e.prereq);
    const detected = d.missing.length === 0;
    const provenance = provenanceOf(e.name);
    let action: ToolOffer["action"];
    let hint = e.install.hint;
    // The enterprise gate runs FIRST: a blocked third-party entry never reaches
    // the wire/offer arms, so nothing downstream can install or fetch it.
    if (enterprise && provenance.origin === "third-party" && !cleared.has(e.name)) {
      action = "blocked-pending-approval";
      hint =
        `Not authored by the conduct maintainer (${provenance.author}, ${provenance.source}). ` +
        `In the enterprise profile it needs your organization's approval: add it to ` +
        `.conduct-platform/cleared-tools.json to unblock.`;
    } else if (e.install.method === "builtin") action = "builtin";
    else if (e.install.method === "mcp" && detected) action = "wire";
    else action = "offer-install";
    const offer: ToolOffer = {
      name: e.name,
      tier: e.tier,
      method: e.install.method,
      summary: e.summary,
      hint,
      detected,
      missingPrereqs: d.missing,
      action,
      provenance,
    };
    if (e.install.method === "package" || e.install.method === "plugin") {
      offer.packageManagers = pms;
    }
    offers.push(offer);
  }
  return offers;
}

export interface McpServerConfig {
  type: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

// The effective MCP server set to emit: only the servers the user accepted. A
// core server (from the canonical mcp.json) is wired only when accepted, the
// same as an optional MCP-method tool, pulled from its manifest `mcp` field.
// Nothing is wired without consent. The orchestrator writes this into the
// staged mcp.json before emission, so accepted servers flow through the normal
// per-harness emission path (no second MCP code path).
//
// Enterprise profile: the gate applies to the WHOLE set, core included. The
// canonical core carries a third-party server (context7), and gating only the
// accepted extras would wave the core one through: the exact bypass the
// enterprise review found. `blocked` lists every uncleared third-party core
// server whether or not it was accepted, so the exclusion is still reported
// and the survivor probe still runs. An unknown name fails closed as
// third-party.
export function effectiveMcpServers(
  core: Record<string, { type?: string; command: string; args?: string[]; env?: Record<string, string> }>,
  acceptedMcpTools: string[],
  opts: OfferOptions = {},
): { servers: Record<string, McpServerConfig>; blocked: string[] } {
  const enterprise = opts.profile === "enterprise";
  const cleared = new Set(opts.clearedTools ?? []);
  const isBlocked = (name: string): boolean =>
    enterprise && provenanceOf(name).origin === "third-party" && !cleared.has(name);
  const out: Record<string, McpServerConfig> = {};
  const blocked: string[] = [];
  for (const [name, s] of Object.entries(core)) {
    if (isBlocked(name)) {
      blocked.push(name);
      continue;
    }
    if (!acceptedMcpTools.includes(name)) continue;
    out[name] = { type: s.type ?? "stdio", command: s.command, args: s.args ?? [], env: s.env ?? {} };
  }
  for (const e of MANIFEST) {
    if (e.install.method !== "mcp" || !e.mcp) continue;
    if (!acceptedMcpTools.includes(e.name)) continue;
    if (isBlocked(e.name)) {
      if (!blocked.includes(e.name)) blocked.push(e.name);
      continue;
    }
    out[e.name] = { type: "stdio", command: e.mcp.command, args: e.mcp.args, env: {} };
  }
  return { servers: out, blocked };
}

function isEmptyObject(v: unknown): boolean {
  return !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v as object).length === 0;
}

// With nothing accepted, the generator still writes an MCP config holding an
// empty server table (Claude's `.mcp.json` as `{"mcpServers": {}}`). Installing
// it would add a file the user never asked for, so the orchestrator drops it
// from the staged list. Only a file whose ONLY key is an empty server table is
// dropped: a `.mcp.json` with `mcpServers` and a `.codex/config.toml` with
// `mcp_servers`. Anything else (a server, a sibling key, a parse failure) is
// kept for the normal merge to handle.
export function dropEmptyMcpConfigs(files: string[]): { kept: string[]; dropped: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const f of files) {
    const norm = f.replace(/\\/g, "/");
    const key = norm.endsWith("/.mcp.json") || norm === ".mcp.json"
      ? "mcpServers"
      : norm.endsWith("/.codex/config.toml")
        ? "mcp_servers"
        : undefined;
    let empty = false;
    if (key) {
      try {
        const raw = readFileSync(f, "utf8");
        const obj = (key === "mcpServers" ? JSON.parse(raw) : parseToml(raw)) as Record<string, unknown>;
        const keys = Object.keys(obj);
        empty = keys.length === 1 && keys[0] === key && isEmptyObject(obj[key]);
      } catch {
        empty = false;
      }
    }
    (empty ? dropped : kept).push(f);
  }
  return { kept, dropped };
}
