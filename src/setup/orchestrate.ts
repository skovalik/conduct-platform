// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// The orchestrator: the single entry point that composes the engine into a real
// install. It is the integration layer the engine was missing. Interaction stays
// with the agent (it gathers the token map + tool consent per the bootstrap
// procedure); this is the deterministic, testable half.
//
// Flow: stage the canonical source (never the destination) -> write the effective
// MCP set (only the servers the user accepted) -> emit (generator, else owned fallback) ->
// tokenize-last across emitted + corpus + scaffold -> remap staging paths to the
// destination -> lifecycle merge into the user's files (never clobbering) -> verify
// the gate scoped to ONLY our installed artifacts. Staging keeps an existing user
// file intact until the merge reads its original (fixes the emit-into-destination
// clobber); the gate scope keeps it from ever reading the user's unrelated files.

import {
  mkdtempSync,
  cpSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
  statSync,
  mkdirSync,
  copyFileSync,
  chmodSync,
  rmSync,
  rmdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, dirname, basename, isAbsolute } from "node:path";
import { emitReal } from "../emit/emit-real.ts";
import { emitHook, sessionStartCommand, AGENTS_BANNER, CODEX_TRUST_NOTE } from "../emit/hooks.ts";
import { GEMINI_IMPORT_STUB, GEMINI_MD_PATH, importsAgentsMd } from "../emit/emitters/gemini.ts";
import { formatFor, substituteEmitted } from "../emit/generate.ts";
import { readCanonical } from "../emit/emitters/canonical.ts";
import {
  buildToolOffers,
  effectiveMcpServers,
  payloadFromEmitted,
  corpusArtifacts,
  scaffoldArtifacts,
  readClearedTools,
  dropEmptyMcpConfigs,
  type ToolOffer,
} from "../install/installer.ts";
import { provenanceOf } from "../manifest/manifest.ts";
import {
  install as lifecycleInstall,
  uninstall as lifecycleUninstall,
  reliedOnCheck,
  ownersAt,
  type Payload,
  type PayloadArtifact,
  type OpResult,
  type LifecycleTestHooks,
} from "../lifecycle/lifecycle.ts";
import { readState, findInstall, corruptStateMessage, stateDir, sameRoot, samePath } from "../lifecycle/install-state.ts";
import { resolvePendingInState, keptNote, UNINSTALL_INTERRUPTED } from "../lifecycle/pending.ts";
import { valueAtPath } from "../lifecycle/merge/deep-merge.ts";
import { parse as parseToml } from "smol-toml";
import { verifyInstall, type VerifyResult, type GateTarget } from "../verify/gate.ts";
import { discoverabilitySheet } from "../onboarding/discoverability.ts";
import { renderGuidedRun } from "../onboarding/guided-run.ts";
import { renderOffer } from "../onboarding/rule-split.ts";
import { MANIFEST, type DepTier } from "../manifest/manifest.ts";
import type { Scope, InstallProfile, Artifact, InstallRecord, InstallState } from "../lifecycle/types.ts";
import { hashCanonical } from "../lifecycle/hash.ts";
import { stageSettings } from "./stage-settings.ts";
import {
  safetyFragment,
  installedRulePaths,
  safetyNoteLines,
  type SafetySelection,
} from "./safety.ts";

export type SetupVerb = "install" | "update" | "uninstall" | "resume" | "rollback" | "rules" | "doctor";

export interface SetupInput {
  root: string; // destination (project root or harness config dir)
  scope: Scope;
  harness: string;
  tokenMap: Record<string, string>;
  tiers: DepTier[];
  acceptedTools?: string[]; // names the user consented to (mcp tools get wired)
  hook?: boolean;
  // Opt-in safety settings, Claude Code only (src/setup/safety.ts). Omitted:
  // the record's choice is reused. {} turns every item off; an item turned
  // off has what it wrote removed.
  safety?: SafetySelection;
  committedAt: string; // supplied by the agent; never invented here
  packageRoot?: string; // where .rulesync/payload/scaffold live; default cwd
  statePath?: string; // override the install-state path (tests isolate it)
  emitRunner?: string; // test seam: a failing runner forces the owned fallback
  verifyMcp?: boolean; // gate handshakes the wired MCP servers (default true); tests pass false to stay hermetic
  // The install profile. Omitted: a prior record's profile wins (verb-
  // independent: install, update, and resume all resolve here), else personal.
  // An explicit profile that DIFFERS from the recorded one refuses: in-place
  // transitions are not supported in v1 (uninstall, then reinstall).
  profile?: InstallProfile;
  // After an interrupted install whose write could not be confirmed: the paths
  // (root-relative or absolute) whose edited copy of conduct's text the user
  // keeps as theirs. Conduct then owns none of it and adds nothing there.
  keep?: string[];
  // After a lost or deleted install state: record content found in place that
  // equals conduct's current payload exactly as conduct's (origin "adopted"),
  // so uninstall removes it. Content another install at this root owns stays
  // found. Default false: found content stays the user's.
  adopt?: boolean;
  // Test seam (like emitRunner): called around each lifecycle file write or
  // delete; a hook that throws simulates a crash. Never set in real installs.
  lifecycleTestHooks?: LifecycleTestHooks;
}

export interface Onboarding {
  discoverability: string;
  guidedRun: string;
  ruleOffer: string;
}

export interface SetupReport {
  verb: SetupVerb;
  op?: OpResult;
  verify?: VerifyResult;
  offers: ToolOffer[];
  usedFallback: boolean;
  onboarding: Onboarding;
  notes: string[];
  // Refusals: the verb declined to act (corrupt install state, disallowed
  // transition, an interrupted uninstall). A refusal may resolve pending writes
  // left by an earlier crash (the install state is written then), and writes
  // nothing else: no lifecycle write of this verb started, and any verify
  // present is not evidence of anything. The CLI maps this to its own exit
  // code so scripts never read a refusal as success.
  errors: string[];
}

// A refusal report: nothing staged, nothing verified, and nothing written
// beyond resolving pending writes an earlier crash left (see errors above).
function refuse(verb: SetupVerb, message: string): SetupReport {
  return {
    verb,
    offers: [],
    usedFallback: false,
    onboarding: onboarding(),
    notes: [],
    errors: [message],
  };
}


const SEEDED = new Set(["CONTINUE_HERE"]); // seeded, not filled at install

// Per-operation unique backup dir, beside the install-state ledger.
// committedAt is a confirmed DATE, never a timestamp (the never-invent-a-date
// rule), so same-day operations WOULD collide: gate-failure rollback, a retry,
// then an uninstall would overwrite and cross-contaminate one another's
// backups, and a restore would copy the union of dead generations. The
// refuse-reuse suffix keeps each operation's backup separate.
function backupDirFor(
  root: string,
  harness: string,
  committedAt: string,
  statePath?: string,
): string {
  const backupsRoot = statePath ? join(dirname(statePath), "backups") : join(stateDir(), "backups");
  const safeRoot =
    root
      .replace(/[^A-Za-z0-9-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(-60) || "root";
  const base = join(backupsRoot, `${committedAt}_${safeRoot}_${harness}`);
  let candidate = base;
  for (let i = 2; existsSync(candidate) && readdirSync(candidate).length > 0; i++) {
    candidate = `${base}-${i}`;
  }
  return candidate;
}

function listText(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) listText(p, acc);
    else if (formatFor(p)) acc.push(p);
  }
  return acc;
}

// The enterprise disclosure sheet: what this install is, who authored each
// piece, what data flows where, and what was deliberately turned off. Written
// with token placeholders; tokenize-last personalizes it like any staged file.
function renderDisclosureSheet(
  offers: ToolOffer[],
  wiredServers: string[],
  blockedServers: string[],
  harness: string,
  leftInPlace: string[] = [],
): string {
  const out: string[] = [
    "# Enterprise conduct: disclosure sheet",
    "",
    "For the owner of AI tooling approval at {{ORG_NAME}}. Generated at install for {{USER_NAME}} ({{ORG_ROLE}}); account tier as verified at install: {{ACCOUNT_TIER_VERIFIED}}. This install is a rules-and-configuration layer for the user's AI coding harness; the org's own policies outrank it everywhere.",
    "",
    "## What is installed, and who authored it",
    "",
  ];
  for (const o of offers) {
    const state =
      o.action === "builtin"
        ? "installed (ships with conduct-platform)"
        : o.action === "blocked-pending-approval"
          ? "BLOCKED pending org approval"
          : o.action === "wire"
            ? "offered (wired only on explicit consent)"
            : "offered (user installs separately on consent)";
    out.push(`- ${o.name}: ${state}. Author: ${o.provenance.author} (${o.provenance.origin}); source: ${o.provenance.source}; license: ${o.provenance.license}.`);
  }
  out.push(
    "",
    "## Data flows",
    "",
    `- The harness (${harness}) sends prompts and file context to its AI vendor under the account's terms; the verified tier above is the governing contract. conduct-platform itself has NO telemetry and sends nothing anywhere.`,
    `- MCP servers wired for this install (each an independent local process): ${wiredServers.length ? wiredServers.join(", ") : "none"}.`,
    ...(leftInPlace.length
      ? [
          `- Also in the harness's MCP config, left in place by an earlier install and not in the user's accepted set (the install check does not start them; uninstall removes the ones conduct wrote): ${leftInPlace.join(", ")}.`,
        ]
      : []),
    blockedServers.length
      ? `- Excluded pending org approval (third-party, not on the cleared list): ${blockedServers.join(", ")}.`
      : "- Nothing was excluded: no third-party servers were requested.",
    "- Session logs, memory files, and the searchable store live on this machine only, under the install root and the user profile.",
    "",
    ...(harness === "claude"
      ? [
          "## Deliberately turned off by this install's settings fragment",
          "",
          "- Vendor telemetry, error reporting, feedback surveys, and the feedback/bug/transcript-share commands (their transcripts carry long vendor retention).",
          "- Web fetch and web search run ask-first.",
          "",
        ]
      : [
          "## Harness settings",
          "",
          `- No settings fragment is written for this harness (${harness}) today; the deterministic controls above apply to Claude Code installs only. The boundary rules still apply in full, and turning off this harness's own telemetry and feedback flows is a manual step for the org to direct.`,
          "",
        ]),
    "## What this install does NOT cover (org-level by nature)",
    "",
    "- Contractual data terms with the AI vendor (the account tier is that contract), network controls and DLP, managed settings the org may deliver (they outrank this install by the harness's own precedence), vendor security review and procurement, validation and quality-system sign-off, credential issuance.",
    "",
    "The org's approval record for third-party companions lives at .conduct-platform/cleared-tools.json, maintained by the org side, never edited by conduct-platform, and it survives uninstall.",
  );
  return out.join("\n") + "\n";
}

// The destination MCP configs the enterprise blocked-server probe reads,
// per harness. Read-only; a named exception to artifact scoping.
function probeConfigPaths(dest: string, harness: string): string[] {
  if (harness === "claude") return [join(dest, ".mcp.json"), join(dest, ".claude", "settings.json")];
  if (harness === "codex") return [join(dest, ".codex", "config.toml")];
  if (harness === "gemini") return [join(dest, ".gemini", "settings.json")];
  return [join(dest, ".mcp.json")];
}

// Doctor's blocked set is computed from CURRENT reality, not the record: the
// manifest's third-party MCP-capable names minus whatever the on-disk cleared
// list approves today, so a revoked approval reads red on the next doctor run.
function doctorBlockedServers(root: string): string[] {
  const cleared = new Set(readClearedTools(root).names);
  return MANIFEST.filter(
    (e) => e.install.method === "mcp" && provenanceOf(e.name).origin === "third-party" && !cleared.has(e.name),
  ).map((e) => e.name);
}

// The server name in an owned MCP key path (`mcpServers.<name>` in JSON,
// `mcp_servers.<name>` in TOML), or undefined for any other key.
function mcpServerName(keyPath: string): string | undefined {
  return /^(?:mcpServers|mcp_servers)\.(.+)$/.exec(keyPath)?.[1];
}

// Whether a JSON or TOML config on disk holds a key path. Read-only; an
// unreadable or unparseable file reads as not holding it.
function configHasKey(path: string, format: string, keyPath: string): boolean {
  try {
    const raw = readFileSync(path, "utf8");
    const obj = (format === "toml" ? parseToml(raw) : JSON.parse(raw)) as Record<string, unknown>;
    return valueAtPath(obj, keyPath) !== undefined;
  } catch {
    return false;
  }
}

function onboarding(profile: "personal" | "enterprise" = "personal"): Onboarding {
  return {
    discoverability: discoverabilitySheet(profile),
    guidedRun: renderGuidedRun(profile),
    ruleOffer: renderOffer(profile),
  };
}

// install (and update: the lifecycle replaces our recorded regions in place).
// `unconfirmedEarlier` is internal: the unconfirmed paths a caller in this
// module (resume) already resolved in this run, before calling here.
// A key the removal step takes out, tagged with the step that listed it so
// its outcome is worded by that step (the lifecycle ignores the tag).
interface RemovalRequest {
  path: string;
  keyPaths: string[];
  // "handover": attribution lines the user changed or removed after conduct
  // wrote them; they become the user's, with no note per key.
  source: "enterprise" | "safety" | "handover";
}

function chooses(sel: SafetySelection): boolean {
  return sel.attribution === "hide" || !!sel.ruleFileAsk || !!sel.gitAsk || !!sel.envDeny;
}

function isAttributionKey(k: string): boolean {
  return k === "attribution" || k.startsWith("attribution.");
}

// The note for an attribution value the user's settings already hold: conduct
// writes none. For an object, Claude Code fills an unset commit or pr line
// with its default text, so the note names them.
function keptAttributionNote(value: unknown): string {
  let note = "safety: kept your attribution setting in .claude/settings.json; conduct wrote none";
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const unset = ["commit", "pr"].filter((k) => !(k in value));
    if (unset.length > 0) note += `; Claude Code adds its default text for ${unset.join(" and ")}`;
  }
  return note;
}

// The destination settings file's attribution value, when the file parses and
// holds the key.
function userAttribution(path: string): { value: unknown } | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const obj: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof obj === "object" && obj !== null && !Array.isArray(obj) && "attribution" in obj) {
      return { value: (obj as Record<string, unknown>)["attribution"] };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

// A root spelled differently from the recorded one names the same folder
// (sameRoot: another letter case on win32, a relative path, a trailing
// separator), but every path conduct builds starts from the root, and the
// lifecycle meets its record entries by exact path. So a run adopts the
// recorded spelling before it builds any path. This harness's record wins;
// with none, the first record at that root, so installs that share a folder
// converge on one spelling. A corrupt state is left to the refusal.
function withRecordedRoot(input: SetupInput): SetupInput {
  const { state, corrupt } = readState(input.statePath);
  if (corrupt) return input;
  const rec =
    findInstall(state, input.root, input.harness) ?? state.installs.find((i) => sameRoot(i.root, input.root));
  return rec && rec.root !== input.root ? { ...input, root: rec.root } : input;
}

export function runSetup(input: SetupInput, unconfirmedEarlier: string[] = []): SetupReport {
  input = withRecordedRoot(input);
  // Refuse a corrupt install state BEFORE staging: acting on the empty
  // fallback state would misread an update as a first install (and the gate,
  // run over a refusal's empty artifact list, would pass vacuously green).
  // A write a crashed run left pending is resolved first, so every later use
  // of the prior record sees what actually landed (a corrupt state is left
  // alone for the refusal below). The paths it could not confirm go to the
  // lifecycle, which would otherwise find nothing pending and insert there.
  const resolution = resolvePendingInState(input.statePath, input.root, input.harness);
  const unconfirmedNow = [...unconfirmedEarlier, ...(resolution?.unconfirmed ?? [])];
  const pre = readState(input.statePath);
  if (pre.corrupt) return refuse("install", corruptStateMessage(input.statePath));

  // Resolve the profile RECORD-FIRST and verb-independently: install-over-prior
  // is the engine's normal update path, so a bare install with no profile over
  // an enterprise root must stay enterprise (a verb-scoped rule would orphan
  // every enterprise artifact through the most common verb). An explicit
  // differing profile refuses; first install defaults personal.
  const priorRec = findInstall(pre.state, input.root, input.harness);
  // An interrupted uninstall: install or update would lay back down what it
  // already took out.
  if (priorRec?.uninstalling) return refuse("install", UNINSTALL_INTERRUPTED);
  const recordedProfile: InstallProfile | undefined = priorRec
    ? (priorRec.profile ?? "personal")
    : undefined;
  const profile: InstallProfile = input.profile ?? recordedProfile ?? "personal";
  if (recordedProfile && input.profile && input.profile !== recordedProfile) {
    return refuse(
      "install",
      `this root is installed under the "${recordedProfile}" profile; switching to ` +
        `"${input.profile}" in place is not supported. Uninstall (removes recorded ` +
        `artifacts cleanly), then reinstall under the new profile.`,
    );
  }

  const pkg = input.packageRoot ?? process.cwd();
  const dest = input.root;
  const notes: string[] = [];

  // The safety selection: what the input names, else what the record holds,
  // else nothing. Claude Code only.
  const safetySel: SafetySelection = input.safety ?? priorRec?.safety ?? {};
  const destSettings = join(dest, ".claude", "settings.json");
  const priorSettings = priorRec?.artifacts.find((a) => a.format === "json" && samePath(a.path, destSettings));

  // The accepted set: what the input names, else what the record holds, else
  // nothing (an explicit [] means nothing is accepted). `recordAccepted` is
  // what the new record keeps: the resolved set, [] on a first install, and
  // undefined over a record that predates consent tracking when the input
  // names no set, so "unknown" never turns into "declined".
  const acceptedSource: "input" | "record" | "none" = input.acceptedTools
    ? "input"
    : priorRec?.acceptedTools
      ? "record"
      : "none";
  let accepted: string[] = input.acceptedTools ?? priorRec?.acceptedTools ?? [];
  let recordAccepted: string[] | undefined =
    acceptedSource !== "none" ? [...accepted] : priorRec ? undefined : [];
  if (acceptedSource === "none" && priorRec) {
    notes.push(
      "update: this install predates consent tracking; run update with your accepted tools to re-enable MCP handshakes",
    );
  }

  // Enterprise gating inputs, resolved before ANYTHING runs: the cleared list
  // is fail-closed (absent = nothing cleared; unparseable = nothing cleared,
  // with the note surfaced), and a tool the INPUT names that is blocked
  // refuses the whole run pre-staging, because consent to a tool the org has
  // not approved is a contradiction the install must not paper over. A set
  // reused from the record is the org's revocation, not the user's choice:
  // its blocked names leave the set with a note instead of refusing.
  const clearedRead = profile === "enterprise" ? readClearedTools(dest) : { names: [] };
  if (clearedRead.note) notes.push(clearedRead.note);
  if (profile === "enterprise") {
    const blockedNow = (n: string): boolean =>
      provenanceOf(n).origin === "third-party" && !clearedRead.names.includes(n);
    if (acceptedSource === "input") {
      const blockedAccepted = accepted.filter(blockedNow);
      if (blockedAccepted.length > 0) {
        return refuse(
          "install",
          `accepted tool(s) are blocked in the enterprise profile pending org approval: ` +
            `${blockedAccepted.join(", ")}. Add them to .conduct-platform/cleared-tools.json ` +
            `after approval, or remove them from acceptedTools.`,
        );
      }
    } else {
      const revoked = accepted.filter(blockedNow);
      if (revoked.length > 0) {
        if (clearedRead.note) {
          // An unreadable list says nothing about approvals: keep the record,
          // but wire nothing blocked (fail closed).
          notes.push(
            "enterprise: cleared-tools.json could not be read; your accepted tools are kept and come back once it is fixed",
          );
        } else {
          for (const n of revoked) {
            notes.push(`enterprise: ${n} is no longer cleared; dropped from the accepted set`);
          }
          recordAccepted = recordAccepted?.filter((n) => !revoked.includes(n));
        }
        // The wiring set never holds a name that is blocked now, so the install
        // check never looks for it as an accepted server.
        accepted = accepted.filter((n) => !blockedNow(n));
      }
    }
  }
  const offers = buildToolOffers(input.tiers, { profile, clearedTools: clearedRead.names });

  const staging = mkdtempSync(join(tmpdir(), "cp-staging-"));
  let hookIntent: { destCfgPath: string; confidence: string } | undefined;
  try {
    // 1. stage the canonical source (so emission never touches the destination)
    cpSync(join(pkg, ".rulesync"), join(staging, ".rulesync"), { recursive: true });

    // 1b. enterprise profile: inject the boundary section into the staged ROOT
    // rule (reaching the generator AND the owned fallback identically, since
    // both emit from staging), and never stage it otherwise. Personal staging
    // simply never contains enterprise content or its tokens.
    if (profile === "enterprise") {
      const sectionSrc = join(pkg, "payload", "enterprise", "root-section.md");
      if (existsSync(sectionSrc)) {
        const section = readFileSync(sectionSrc, "utf8").replace(/^<!--[\s\S]*?-->\s*\n/, "");
        const rootRule = join(staging, ".rulesync", "rules", "operating-rules.md");
        writeFileSync(rootRule, readFileSync(rootRule, "utf8").trimEnd() + "\n\n" + section, "utf8");
        notes.push("enterprise: boundary section injected into the root rule.");
      } else {
        notes.push("enterprise: root-section.md missing from payload; boundary section NOT injected.");
      }
    }

    // 2. effective MCP set -> staged mcp.json. Only servers the user accepted
    // are wired, core servers included: nothing is wired without consent.
    // Enterprise gates the WHOLE set, core included (the core carries a
    // third-party server; gating only the extras would wave it through).
    const core = readCanonical(join(staging, ".rulesync")).mcpServers;
    const eff = effectiveMcpServers(core, accepted, {
      profile,
      clearedTools: clearedRead.names,
    });
    if (eff.blocked.length > 0) {
      notes.push(
        `enterprise: MCP server(s) excluded pending org approval: ${eff.blocked.join(", ")} ` +
          `(third-party, not on the cleared list).`,
      );
    }
    writeFileSync(
      join(staging, ".rulesync", "mcp.json"),
      JSON.stringify({ mcpServers: eff.servers }, null, 2) + "\n",
      "utf8",
    );

    // 2a. enterprise removal (Decision 6): every MCP server key the prior
    // record owned or found whose server is blocked NOW (by the gated set, or
    // by the current cleared list) is listed for removal. The lifecycle removes
    // an owned key if its value is unchanged, and never a found one (outcome
    // "found"). Paths are copied from the record, never rebuilt (record paths
    // use backslashes on Windows).
    let removeOwned: RemovalRequest[] | undefined;
    if (profile === "enterprise" && priorRec) {
      const blockedNow = new Set([...eff.blocked, ...doctorBlockedServers(dest)]);
      for (const a of priorRec.artifacts) {
        if (a.format !== "json" && a.format !== "toml") continue;
        const keys = [...(a.region.keyPaths ?? []), ...(a.region.foundKeyPaths ?? [])].filter((k) => {
          const name = mcpServerName(k);
          return name !== undefined && blockedNow.has(name);
        });
        if (keys.length > 0) (removeOwned ??= []).push({ path: a.path, keyPaths: keys, source: "enterprise" });
      }
    }
    // 2b. safety removal: attribution turned off takes out the keys the prior
    // record owns, whether or not this run stages a settings file. The array
    // rules need nothing here: the lifecycle releases an element path the
    // payload stops carrying. Paths are copied from the record.
    if (input.harness === "claude" && priorSettings && safetySel.attribution !== "hide") {
      const keys = (priorSettings.region.keyPaths ?? []).filter(isAttributionKey);
      if (keys.length > 0) (removeOwned ??= []).push({ path: priorSettings.path, keyPaths: keys, source: "safety" });
    }
    // 2c. attribution still chosen, and the settings file still holds an
    // attribution value: the lines conduct wrote that the user has changed or
    // removed since become the user's (listed for removal, which leaves a
    // changed value in place and disowns it), and conduct keeps writing only
    // the lines still as it wrote them, so nothing the user took out comes
    // back. A whole attribution key deleted is repaired, as any missing key
    // conduct owns.
    let attributionKept: string[] | undefined;
    if (input.harness === "claude" && priorSettings && safetySel.attribution === "hide") {
      const owned = (priorSettings.region.keyPaths ?? []).filter(isAttributionKey);
      const mine = owned.length > 0 ? userAttribution(destSettings) : undefined;
      if (mine) {
        const disk = { attribution: mine.value };
        const recorded = priorSettings.region.recordedJson ?? {};
        const changed = owned.filter((k) => {
          const v = valueAtPath(disk, k);
          return v === undefined || JSON.stringify(v) !== JSON.stringify(valueAtPath(recorded, k));
        });
        attributionKept = owned.filter((k) => !changed.includes(k));
        if (changed.length > 0) {
          (removeOwned ??= []).push({ path: priorSettings.path, keyPaths: changed, source: "handover" });
          notes.push(keptAttributionNote(mine.value));
        }
      }
    }
    // Servers an earlier install wired that stay in the destination config:
    // not in the accepted set, not listed for removal, still on disk. They are
    // not started and (on Claude) not pinned, but the disclosure sheet names
    // them, because they are still in the harness's MCP config.
    const removing = new Set((removeOwned ?? []).flatMap((ro) => ro.keyPaths.map((k) => ro.path + "\u0000" + k)));
    const leftInPlace = new Set<string>();
    for (const a of priorRec?.artifacts ?? []) {
      for (const k of a.region.keyPaths ?? []) {
        const name = mcpServerName(k);
        if (name === undefined || name in eff.servers || removing.has(a.path + "\u0000" + k)) continue;
        if (configHasKey(a.path, a.format, k)) leftInPlace.add(name);
      }
    }

    // 3. emit into staging (generator, else the owned fallback)
    const emit = emitReal(staging, input.harness, { runner: input.emitRunner });
    notes.push(...emit.notes);
    // With nothing accepted the generator still writes an MCP config holding
    // an empty server table; never lay down a file the user did not ask for.
    const mcpTrim = dropEmptyMcpConfigs(emit.files);
    emit.files = mcpTrim.kept;
    for (const f of mcpTrim.dropped) {
      notes.push(`mcp: no server accepted; ${relative(staging, f).replace(/\\/g, "/")} not written`);
    }

    // Gemini: a GEMINI.md the user already has that imports AGENTS.md gets
    // nothing added. Merging our identical line would record it as ours (the
    // markdown merge reports "unchanged" for text already present), so
    // uninstall would remove the user's own line; a different spelling would
    // import AGENTS.md twice. An entry in the prior record means the file is
    // conduct's own or holds conduct's region: then the update proceeds as usual.
    if (input.harness === "gemini") {
      const destGemini = join(dest, GEMINI_MD_PATH);
      const recorded = priorRec?.artifacts.some((a) => a.path === destGemini) ?? false;
      if (!recorded && existsSync(destGemini)) {
        const text = readFileSync(destGemini, "utf8");
        const stagedGemini = join(staging, GEMINI_MD_PATH);
        if (importsAgentsMd(text)) {
          emit.files = emit.files.filter((f) => f !== stagedGemini);
          notes.push("gemini: your GEMINI.md already imports AGENTS.md; nothing added");
        } else if (text.includes(GEMINI_IMPORT_STUB.trimEnd())) {
          // The stub's text is already in the file but is not an import (inside
          // code, or touching other text). Merging would report "unchanged" and
          // record the user's text as ours, so uninstall would cut it out of
          // their file. Add nothing and say how to load the rules.
          emit.files = emit.files.filter((f) => f !== stagedGemini);
          notes.push(
            "gemini: your GEMINI.md contains the text @./AGENTS.md but does not import it; nothing added, so Gemini CLI does not load the rules: add a line holding only @./AGENTS.md to your GEMINI.md",
          );
        }
      }
    }

    // 3a. enterprise + claude: the DETERMINISTIC half of the boundary. The
    // judgment rules are advisory; this fragment is what the harness enforces:
    // vendor-bound feedback and telemetry flows off, the project MCP set pinned
    // to exactly what survived the gate, and web tools set to ask. Staged at
    // the harness path via the hook-config precedent so it flows substitution,
    // ownership (per-key env, leaf arrays), and the merge (a user's existing
    // settings collide-and-preserve, never clobbered). The hook step below
    // spreads into this same staged file, so both compose.
    if (profile === "enterprise" && input.harness === "claude") {
      const fragPath = join(staging, ".claude", "settings.json");
      // Staged env keys win over these defaults; the pinned MCP set replaces
      // whole (an exact set); the ask rules join any staged ones.
      stageSettings(
        fragPath,
        {
          env: {
            DISABLE_TELEMETRY: "1",
            DISABLE_ERROR_REPORTING: "1",
            CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
            DISABLE_FEEDBACK_COMMAND: "1",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          },
          enabledMcpjsonServers: Object.keys(eff.servers),
          permissions: { ask: ["WebFetch", "WebSearch"] },
        },
        { replace: ["enabledMcpjsonServers"] },
      );
      if (!emit.files.includes(fragPath)) emit.files.push(fragPath);
      notes.push(
        "enterprise: settings fragment staged (.claude/settings.json): feedback and telemetry flows off, MCP set pinned to the gated set, web tools ask-first.",
      );
    }

    // Honesty: a fallback other than Codex's and Gemini's is the AGENTS.md floor
    // only, so any accepted MCP tools were written to the staged mcp.json but not
    // emitted. Say so. (Gemini's MCP settings are conduct-owned on both paths.)
    if (emit.usedFallback && input.harness !== "codex" && input.harness !== "gemini") {
      const mcpAccepted = accepted.filter((n) =>
        MANIFEST.some((e) => e.name === n && e.install.method === "mcp"),
      );
      if (mcpAccepted.length) {
        notes.push(
          `accepted MCP tool(s) not wired in the ${input.harness} fallback (the floor has no MCP; rich emission needs the generator): ${mcpAccepted.join(", ")}`,
        );
      }
    }

    // 3b. SessionStart hook (opt-in). Hook-capable harnesses get the native config
    // with the launcher installed to a conduct-owned dir and referenced by absolute
    // path; everyone else gets the AGENTS.md banner. The orchestrator owns this
    // because it knows the destination path the launcher command needs. The native
    // config is written into staging so it flows through substitution and merge
    // (so it never clobbers, e.g., a Gemini settings.json that also holds MCP).
    if (input.hook) {
      const klass = emitHook(input.harness);
      if (klass.supportsHooks && klass.configPath) {
        const launcherDir = join(dest, ".conduct-platform", "hooks");
        mkdirSync(launcherDir, { recursive: true });
        let copied = 0;
        for (const f of LAUNCHER_FILES) {
          const src = join(pkg, "payload", "hooks", f);
          if (existsSync(src)) {
            copyFileSync(src, join(launcherDir, f));
            if (process.platform !== "win32") chmodSync(join(launcherDir, f), 0o755);
            copied++;
          }
        }
        if (copied > 0) {
          const launcherCmd = `"${join(launcherDir, "run-hook.cmd")}" session-start`;
          const cfg = emitHook(input.harness, launcherCmd).config as Record<string, unknown>;
          const stagedCfg = join(staging, klass.configPath);
          // Every top-level key of the hook config replaces whole, as its
          // spread over the staged file always did.
          stageSettings(stagedCfg, cfg, { replace: Object.keys(cfg) });
          if (!emit.files.includes(stagedCfg)) emit.files.push(stagedCfg);
          // The wired/not-wired note is decided AFTER the merge (step 7): at
          // this point nothing has merged, and a user's own SessionStart entry
          // can still collide and leave ours un-installed. Printing "wired"
          // here was a lie whenever that happened.
          hookIntent = { destCfgPath: join(dest, klass.configPath), confidence: klass.confidence };
        } else {
          notes.push("hook: requested, but the launcher scripts were not found in payload/hooks.");
        }
      } else {
        const agents = join(staging, "AGENTS.md");
        if (existsSync(agents)) {
          const cur = readFileSync(agents, "utf8");
          if (!cur.includes(AGENTS_BANNER)) writeFileSync(agents, AGENTS_BANNER + "\n\n" + cur, "utf8");
          notes.push(`hook: AGENTS.md banner reminder applied (${input.harness} has no startup hook).`);
        }
      }
    }

    // 4. stage the corpus + scaffold so they are substituted and laid down too
    const stagedMemory = join(staging, "memory");
    if (existsSync(join(pkg, "payload", "memory"))) {
      cpSync(join(pkg, "payload", "memory"), stagedMemory, { recursive: true });
    }
    const stagedScaffold = join(staging, "scaffold");
    if (existsSync(join(pkg, "scaffold"))) {
      cpSync(join(pkg, "scaffold"), stagedScaffold, { recursive: true });
    }

    // 4b. enterprise profile: the on-demand boundary detail file rides the
    // corpus plumbing (substitution, ownership, gate, uninstall) into memory/.
    if (profile === "enterprise") {
      const detailSrc = join(pkg, "payload", "enterprise", "enterprise_data-boundary.md");
      if (existsSync(detailSrc)) {
        mkdirSync(stagedMemory, { recursive: true });
        copyFileSync(detailSrc, join(stagedMemory, "enterprise_data-boundary.md"));
      } else {
        notes.push("enterprise: enterprise_data-boundary.md missing from payload; detail file NOT staged.");
      }

      // 4c. The disclosure sheet: the one-pager the user hands to whoever owns
      // AI tooling approval at the org. Generated from live install data
      // (offers with provenance, the gated MCP set, what the fragment turned
      // off), written into staged memory so substitution personalizes it and
      // the lifecycle owns it like any corpus file. Token placeholders are
      // deliberate: step 5 fills them.
      mkdirSync(stagedMemory, { recursive: true });
      writeFileSync(
        join(stagedMemory, "enterprise_disclosure-sheet.md"),
        renderDisclosureSheet(offers, Object.keys(eff.servers), eff.blocked, input.harness, [...leftInPlace]),
        "utf8",
      );
      notes.push("enterprise: disclosure sheet generated (memory/enterprise_disclosure-sheet.md).");
    }

    // 4d. the safety offers (opt-in, Claude Code only): staged into the same
    // settings file as the enterprise fragment and the hook, so they flow
    // through substitution, ownership (array rules element by element) and
    // the merge. The rule-file asks cover the markdown this install lays down
    // and the earlier install's files still on disk.
    let safetyInstalled: string[] = [];
    if (chooses(safetySel) && input.harness === "claude") {
      const md = (p: string): boolean => p.toLowerCase().endsWith(".md");
      const rel = (base: string, p: string): string => relative(base, p).replace(/\\/g, "/");
      const current = [
        ...emit.files.filter(md).map((f) => rel(staging, f)),
        ...listText(stagedMemory).filter(md).map((f) => "memory/" + rel(stagedMemory, f)),
        ...listText(stagedScaffold).filter(md).map((f) => "memory/" + rel(stagedScaffold, f)),
      ];
      const prior = (priorRec?.artifacts ?? [])
        .filter((a) => a.format === "markdown")
        .map((a) => rel(dest, a.path))
        .filter((p) => !p.startsWith("../") && !isAbsolute(p));
      safetyInstalled = installedRulePaths(current, prior, (p) => existsSync(join(dest, p)));
      const fragment = safetyFragment(safetySel, safetyInstalled);
      // Attribution as a unit: a settings file that already holds an
      // attribution key (and none of it conduct's) keeps it whole. After a
      // hand-over (2c), only the lines conduct still owns are written.
      if (fragment.attribution && attributionKept) {
        const kept = attributionKept;
        const leaves = Object.fromEntries(
          Object.entries(fragment.attribution).filter(([k]) => kept.includes("attribution." + k)),
        );
        if (Object.keys(leaves).length > 0) (fragment as Record<string, unknown>)["attribution"] = leaves;
        else delete fragment.attribution;
      } else if (fragment.attribution && !(priorSettings?.region.keyPaths ?? []).some(isAttributionKey)) {
        const mine = userAttribution(destSettings);
        if (mine) {
          delete fragment.attribution;
          notes.push(keptAttributionNote(mine.value));
        }
      }
      if (Object.keys(fragment).length > 0) {
        const stagedSettings = join(staging, ".claude", "settings.json");
        stageSettings(stagedSettings, fragment as Record<string, unknown>);
        if (!emit.files.includes(stagedSettings)) emit.files.push(stagedSettings);
      }
    } else if (chooses(safetySel)) {
      notes.push(`safety: Claude Code only; nothing written for ${input.harness}`);
    }

    // 5. tokenize-last across emitted + corpus + scaffold; seeded tokens stay
    const missing = new Set<string>();
    const toFill = [...emit.files, ...listText(stagedMemory), ...listText(stagedScaffold)];
    for (const s of substituteEmitted(toFill, input.tokenMap)) {
      for (const m of s.missing) if (!SEEDED.has(m)) missing.add(m);
    }
    if (missing.size) notes.push(`unfilled token value(s): ${[...missing].join(", ")}`);

    // 6. build artifacts with DESTINATION paths (content read from staging)
    const artifacts: PayloadArtifact[] = [];
    for (const a of payloadFromEmitted(emit.files)) {
      artifacts.push({ ...a, path: join(dest, relative(staging, a.path)) });
    }
    artifacts.push(...corpusArtifacts(stagedMemory, join(dest, "memory")));
    artifacts.push(...scaffoldArtifacts(stagedScaffold, join(dest, "memory")));

    // 7. merge into the destination (never clobbering the user's own content)
    const payload: Payload = {
      harness: input.harness,
      scope: input.scope,
      root: dest,
      formatVersion: "0.0.0",
      tokenMap: input.tokenMap,
      artifacts,
      profile,
      acceptedTools: recordAccepted,
      removeOwned,
      ...(input.safety ? { safety: input.safety } : {}),
      ...(input.keep ? { keep: input.keep } : {}),
      ...(input.adopt === true ? { adopt: true } : {}),
      ...(unconfirmedNow.length > 0 ? { unconfirmedNow } : {}),
    };
    const op = lifecycleInstall(payload, input.committedAt, input.statePath, input.lifecycleTestHooks);
    notes.push(...op.notes);

    // What the removal step did, one note per key, worded by the step that
    // listed it ("absent" needs none: the key is already gone).
    const removalSource = new Map<string, RemovalRequest["source"]>();
    for (const ro of removeOwned ?? []) for (const k of ro.keyPaths) removalSource.set(ro.path + "\u0000" + k, ro.source);
    for (const x of op.removed ?? []) {
      const source = removalSource.get(x.path + "\u0000" + x.key);
      if (source === "handover") {
        // The kept-attribution note (2c) already says it; only a file that
        // could not be parsed needs its own line.
        if (x.outcome === "unparseable") notes.push(`conflict: ${x.path} could not be parsed; ${x.key} was not removed`);
        continue;
      }
      if (source === "safety") {
        if (x.outcome === "removed") notes.push(`safety: removed ${x.key} from ${x.path}`);
        else if (x.outcome === "left") notes.push(`safety: you changed ${x.key} in ${x.path}, so it stays; it is yours now`);
        else if (x.outcome === "unparseable") notes.push(`conflict: ${x.path} could not be parsed; ${x.key} was not removed`);
        continue;
      }
      const name = mcpServerName(x.key) ?? x.key;
      if (x.outcome === "removed") notes.push(`enterprise: ${name} is not cleared; removed from ${x.path}`);
      else if (x.outcome === "left") {
        notes.push(`enterprise: ${name} is not cleared; you changed its entry in ${x.path}, so it stays; remove it`);
      } else if (x.outcome === "found") {
        notes.push(
          `enterprise: ${name} is not cleared; its entry in ${x.path} was there before conduct installed, so it stays; remove it`,
        );
      } else if (x.outcome === "unparseable") {
        notes.push(`conflict: ${x.path} could not be parsed; ${name} was not removed`);
      }
    }

    // Name every MCP server an earlier install wired that is not in the
    // accepted set now (and that the removal above did not handle): the
    // check never starts it, and the user decides what happens to it. Only
    // owned keys (keyPaths) are named: a found key (foundKeyPaths) was the
    // user's before the install, so it is never reported here.
    for (const a of priorRec?.artifacts ?? []) {
      for (const k of a.region.keyPaths ?? []) {
        const name = mcpServerName(k);
        if (name === undefined || name in eff.servers || removing.has(a.path + "\u0000" + k)) continue;
        const stillOwned = op.record?.artifacts.find((x) => x.path === a.path)?.region.keyPaths?.includes(k);
        if (stillOwned) {
          notes.push(
            `mcp: ${name} was wired by an earlier install and is not in the accepted set; the install check does not start it; uninstall removes it, or delete it from ${a.path}`,
          );
        } else if (configHasKey(a.path, a.format, k)) {
          notes.push(
            `mcp: ${name} is not in the accepted set; you changed its entry in ${a.path}, so it is yours now; delete it there if you no longer want it`,
          );
        }
      }
    }

    // The safety report: what landed per chosen item, from what the merge did.
    // The lifecycle notes a release, a drop, a user's removal and a collision.
    if (chooses(safetySel) && input.harness === "claude") {
      const entry = op.record?.artifacts.find((a) => samePath(a.path, destSettings));
      notes.push(
        ...safetyNoteLines(
          safetySel,
          safetyInstalled,
          (op.elements ?? []).filter((o) => samePath(o.file, destSettings)),
          entry?.region.elements ?? [],
        ),
      );
    }

    // Hook outcome, decided by what the merge ACTUALLY did (see 3b above).
    if (hookIntent) {
      const entry = op.record?.artifacts.find((a) => a.path === hookIntent!.destCfgPath);
      const owned = entry?.region.keyPaths ?? [];
      if (entry && !entry.standingConflict && owned.some((k) => k.startsWith("hooks"))) {
        notes.push(
          `hook: native SessionStart wired (${input.harness}); launcher at .conduct-platform/hooks (${hookIntent.confidence}).`,
        );
        if (input.harness === "codex") notes.push(CODEX_TRUST_NOTE);
      } else if (entry && !entry.standingConflict && (entry.region.foundKeyPaths ?? []).some((k) => k.startsWith("hooks."))) {
        // The user's file already held an entry identical to conduct's: it
        // is theirs (found), and it already runs the launcher.
        notes.push(
          "hook: a SessionStart entry identical to conduct's is already in place (yours); launcher at .conduct-platform/hooks.",
        );
        if (input.harness === "codex") notes.push(CODEX_TRUST_NOTE);
      } else if (entry?.standingConflict) {
        notes.push(
          `hook: NOT wired: ${hookIntent.destCfgPath} could not be merged (standing conflict); repair the file, then resume.`,
        );
      } else {
        notes.push(
          `hook: NOT wired: your settings file already carries a SessionStart entry (preserved as yours); add the launcher manually or clear it and re-run install.`,
        );
      }
    }

    // 8. verify, scoped to ONLY our installed artifacts (never the user's tree).
    // The lifecycle commits as its last write, so we gate after and roll back on
    // failure: a failed gate never leaves a verified-looking install behind.
    // Standing-conflict entries are EXCLUDED: those files are the user's
    // untouched content, and a marker- or secret-shaped string in a file this
    // run deliberately did not write must not flip a conflict-skip into a
    // gate-fail rollback. They surface through op.conflicts instead.
    // The content checks read only what conduct wrote (gateTargets); the
    // files feed the two whole-file checks (blocked servers, server discovery).
    const installedPaths = gatedPaths(op.record?.artifacts ?? []);
    const verify = verifyInstall(dest, {
      files: installedPaths,
      targets: op.record ? gateTargets(op.record, readState(input.statePath).state) : [],
      mcpHandshake: input.verifyMcp !== false,
      profile,
      sectionFiles: sectionFiles(op.record, profile),
      blockedServers: eff.blocked,
      probeConfigs: probeConfigPaths(dest, input.harness),
      handshakeOnly: Object.keys(eff.servers), // start only what was accepted and wired
    });
    if (!verify.allPass) {
      const ownLauncher = launcherRefOf(op.record?.artifacts ?? []);
      const rb = lifecycleUninstall(
        dest,
        input.harness,
        { backupDir: backupDirFor(dest, input.harness, input.committedAt, input.statePath) },
        input.statePath,
        input.lifecycleTestHooks,
      );
      notes.push("verification gate failed; rolled back the install.");
      notes.push(...rb.notes);
      // The launcher was copied before the lifecycle ran: release it as the
      // uninstall verb does, so a rolled-back install leaves none behind.
      notes.push(...launcherReleaseNotes(dest, input.statePath, ownLauncher));
    }

    // Enterprise: scaffold the cleared-tools file once, on a successful
    // install, written DIRECTLY (never a lifecycle artifact): it is the org's
    // approval record, user-maintained, and it survives uninstall by design.
    if (profile === "enterprise" && verify.allPass && op.record) {
      const clearedPath = join(dest, ".conduct-platform", "cleared-tools.json");
      if (!existsSync(clearedPath)) {
        mkdirSync(dirname(clearedPath), { recursive: true });
        writeFileSync(
          clearedPath,
          JSON.stringify(
            {
              _readme:
                "Org-approved companion tools for the enterprise conduct profile. Each entry unblocks one tool by manifest name. This file is yours: conduct-platform scaffolds it once and never edits or removes it.",
              clearedTools: [],
            },
            null,
            2,
          ) + "\n",
          "utf8",
        );
        notes.push("enterprise: cleared-tools.json scaffolded (empty; org approvals go here).");
      }
    }

    return {
      verb: "install",
      op,
      verify,
      offers,
      usedFallback: emit.usedFallback,
      onboarding: onboarding(profile),
      notes,
      errors: op.refused ? [op.refused] : [],
    };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

// The files the gate and doctor check: every recorded artifact except one with
// a standing conflict (the user's untouched content) and a seeded file the
// user has edited (theirs now: a `${...}` line or a dead link in their memory
// index must never fail the gate or roll the install back).
function gatedPaths(artifacts: Artifact[]): string[] {
  return artifacts
    .filter((a) => !a.standingConflict)
    .filter((a) => {
      if (!a.seed) return true;
      try {
        return hashCanonical(readFileSync(a.path, "utf8")) === a.sha256;
      } catch {
        return true; // a missing seed is the gate's to report
      }
    })
    .map((a) => a.path);
}

// What the gate and doctor check in each file gatedPaths keeps: the text
// conduct wrote, never the user's text around it, so a `${...}` or a dead link
// of the user's in a file conduct merges into can never fail the gate, roll
// the install back, or fail doctor.
//   - markdown: the recorded region text (written, adopted, or taken over),
//     or, for a found entry, the found text while the file holds it. A found
//     entry waiting under rule (b) has its new block not on disk yet: it
//     gives the current region text of an owner of the same profile while the
//     file holds it (conduct's own text, which the install relies on
//     meanwhile), else no target.
//   - config: conduct's owned and found keys with their recorded values (on a
//     record from before recordedJson, their values in the file), and the
//     array elements it owns, as JSON.
// A kept or unconfirmed entry, or one that holds nothing of conduct's, gives
// no target. Two checks read whole files on purpose: the enterprise
// blocked-server probe reads each destination MCP config (`probeConfigs`)
// whole, since a blocked server there fails compliance whoever wrote it, and
// the handshake's server discovery reads the gated `files` whole, since it
// starts only the accepted set, so a user's own server never fails it. The
// enterprise detail file is judged by its path among the gated `files`, and
// an enterprise AGENTS.md entry in conflict or kept is read for the section's
// heading only (sectionFiles).
// `state` is the install state holding `rec`, to find a rule (b) owner.
export function gateTargets(rec: InstallRecord, state: InstallState): GateTarget[] {
  const keep = new Set(gatedPaths(rec.artifacts));
  const out: GateTarget[] = [];
  for (const a of rec.artifacts) {
    if (!keep.has(a.path) || a.kept || a.unconfirmed) continue;
    if (a.format === "markdown") {
      const owned = a.region.recordedText ?? "";
      if (owned !== "") {
        out.push({ path: a.path, text: owned });
        continue;
      }
      const found = a.origin === "found" ? a.region.foundText ?? "" : "";
      if (found === "") continue;
      const onDisk = readTextOr(a.path);
      if (onDisk.includes(found)) {
        out.push({ path: a.path, text: found });
      } else if (a.region.waitingOn) {
        // Only an owner of the same profile: an enterprise owner's text holds
        // the enterprise section, which a personal install must not carry.
        const profile = rec.profile ?? "personal";
        const owner = ownersAt(state, rec.root, rec.harness, a.path)
          .filter((o) => (findInstall(state, rec.root, o.harness)?.profile ?? "personal") === profile)
          .map((o) => o.artifact.region.recordedText ?? "")
          .find((t) => t !== "" && onDisk.includes(t));
        if (owner !== undefined) out.push({ path: a.path, text: owner });
      }
      continue;
    }
    // A record from before recordedJson holds no values: its own key paths
    // are read from the file instead (only those paths, never the user's keys).
    // An unparseable file gives no values.
    const recorded = (a.region.recordedJson ?? onDiskConfig(a)) as Record<string, unknown>;
    const ours: Record<string, unknown> = {};
    let any = false;
    for (const k of [...(a.region.keyPaths ?? []), ...(a.region.foundKeyPaths ?? [])]) {
      const v = valueAtPath(recorded, k);
      if (v === undefined) continue;
      setAtPath(ours, k, v);
      any = true;
    }
    for (const e of a.region.elements ?? []) {
      if (e.values.length === 0) continue;
      setAtPath(ours, e.path, e.values);
      any = true;
    }
    if (any) out.push({ path: a.path, text: JSON.stringify(ours) });
  }
  return out;
}

// Enterprise: the AGENTS.md entries that give no gate target because they are
// in conflict or kept (a standing conflict, unconfirmed, or kept). The gate
// reads each only for the enterprise section's heading, so a user's edit to
// conduct's block, or the copy they kept, never reads as a missing section
// and rolls the install back. Personal installs get none.
function sectionFiles(rec: InstallRecord | undefined, profile: InstallProfile): string[] {
  if (!rec || profile !== "enterprise") return [];
  return rec.artifacts
    .filter(
      (a) =>
        a.format === "markdown" &&
        basename(a.path).toLowerCase() === "agents.md" &&
        (!!a.standingConflict || !!a.unconfirmed || !!a.kept),
    )
    .map((a) => a.path);
}

function onDiskConfig(a: Artifact): Record<string, unknown> {
  try {
    const raw = readFileSync(a.path, "utf8");
    const parsed: unknown = a.format === "toml" ? parseToml(raw) : JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readTextOr(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function setAtPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur = obj;
  for (const part of parts.slice(0, -1)) {
    const next = cur[part];
    if (next === null || typeof next !== "object" || Array.isArray(next)) cur[part] = {};
    cur = cur[part] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value;
}

// The hook launcher: one copy per root in <root>/.conduct-platform/hooks,
// shared by every hook install in that folder.
const LAUNCHER_FILES = ["run-hook.cmd", "session-start"] as const;

// One install's reference to the launcher: the SessionStart command it
// recorded, and the settings file that command went into.
interface LauncherRef {
  cmd: string;
  cfgPath: string;
}

function launcherRefOf(artifacts: Artifact[]): LauncherRef | undefined {
  let cmd: string | undefined;
  let cfgPath: string | undefined;
  for (const a of artifacts) {
    const hooks = (a.region.recordedJson as { hooks?: { SessionStart?: unknown } } | undefined)
      ?.hooks?.SessionStart;
    if (Array.isArray(hooks)) {
      const first = hooks[0] as { command?: string; hooks?: Array<{ command?: string }> } | undefined;
      cmd = sessionStartCommand(first);
      cfgPath = a.path;
    }
  }
  return cmd && cfgPath ? { cmd, cfgPath } : undefined;
}

// Whether the recorded command is still in that settings file on disk.
// Structural check, not substring: the on-disk JSON escapes backslashes, so a
// raw Windows launcher path never matches the file text. An unreadable or
// unparseable file (a standing conflict) may still hold the entry.
function launcherWiring(ref: LauncherRef): "wired" | "gone" | "unreadable" {
  if (!existsSync(ref.cfgPath)) return "gone";
  try {
    const parsed = JSON.parse(readFileSync(ref.cfgPath, "utf8")) as {
      hooks?: { SessionStart?: Array<{ command?: string; hooks?: Array<{ command?: string }> }> };
    };
    const entries = parsed.hooks?.SessionStart;
    return Array.isArray(entries) && entries.some((e) => sessionStartCommand(e) === ref.cmd) ? "wired" : "gone";
  } catch {
    return "unreadable";
  }
}

// Release the shared launcher after an install left this root (its uninstall,
// or a gate-fail rollback), reading the state that run wrote. The launcher
// stays while any install still recorded at this root has its SessionStart
// entry in its settings file (an unreadable file keeps it too); otherwise
// <root>/.conduct-platform/hooks goes, and <root>/.conduct-platform with it
// when nothing else is left there (the enterprise cleared-tools.json keeps
// it, by design). A corrupt state cannot say who uses the launcher: it stays.
export function releaseLauncher(root: string, statePath: string | undefined): { removed: boolean; keptFor: string[] } {
  const { state, corrupt } = readState(statePath);
  if (corrupt) return { removed: false, keptFor: [] };
  const keptFor: string[] = [];
  for (const rec of state.installs) {
    if (!sameRoot(rec.root, root) || keptFor.includes(rec.harness)) continue;
    const ref = launcherRefOf(rec.artifacts);
    if (ref && launcherWiring(ref) !== "gone") keptFor.push(rec.harness);
  }
  if (keptFor.length > 0) return { removed: false, keptFor };
  const base = join(root, ".conduct-platform");
  const hooksDir = join(base, "hooks");
  const existed = existsSync(hooksDir);
  try {
    rmSync(hooksDir, { recursive: true, force: true });
  } catch {
    // nothing to remove
  }
  try {
    if (existsSync(base) && readdirSync(base).length === 0) rmdirSync(base);
  } catch {
    // not empty, or not removable: it stays
  }
  return { removed: existed && !existsSync(hooksDir), keptFor };
}

// The launcher notes after an install left: the leaving install's own entry
// first (still in its settings file: the launcher stays, today's note), then
// the release rule for every install still recorded at this root.
function launcherReleaseNotes(root: string, statePath: string | undefined, own: LauncherRef | undefined): string[] {
  if (own && launcherWiring(own) !== "gone") {
    return [
      "hook launcher kept: a SessionStart entry still references it in your settings file; remove the entry, then delete .conduct-platform/hooks",
    ];
  }
  const r = releaseLauncher(root, statePath);
  if (r.keptFor.length > 0) {
    return [`hook launcher kept: the ${r.keptFor.join(", ")} install(s) in this folder still use it`];
  }
  return [];
}

// doctor: an install whose SessionStart entry is still in its settings file
// runs the launcher at every session start, so both launcher files must be
// there. Applies only when the entry is found in the parsed file.
function launcherPresentCheck(root: string, artifacts: Artifact[]): { name: string; pass: boolean; detail: string } | undefined {
  const ref = launcherRefOf(artifacts);
  if (!ref || launcherWiring(ref) !== "wired") return undefined;
  const missing = LAUNCHER_FILES.filter((f) => !existsSync(join(root, ".conduct-platform", "hooks", f)));
  return {
    name: "hook-launcher-present",
    pass: missing.length === 0,
    detail:
      missing.length === 0
        ? ".conduct-platform/hooks holds the launcher your SessionStart entry runs"
        : `your SessionStart entry runs the launcher, but .conduct-platform/hooks is missing ${missing.join(", ")}; run update with hook: true to restore it`,
  };
}

// doctor: re-run the verification gate (including MCP handshakes) against an
// existing install's recorded artifacts, any time, changing nothing. This is the
// post-install repair loop the first user lacked: dead wiring shows up in one
// command instead of a by-hand JSON-RPC session.
export function runDoctor(input: SetupInput): SetupReport {
  input = withRecordedRoot(input);
  const { state, corrupt } = readState(input.statePath);
  // Doctor is where every refusal note sends the user; it must lead with the
  // corruption rather than report "no install record" over the empty fallback
  // state (which invites deleting the very history the refusals protect).
  if (corrupt) return refuse("doctor", corruptStateMessage(input.statePath));
  const rec = findInstall(state, input.root, input.harness);
  const notes: string[] = [];
  if (!rec) {
    notes.push("doctor: no install record for this root and harness; nothing to check");
    return { verb: "doctor", offers: [], usedFallback: false, onboarding: onboarding(), notes, errors: [] };
  }
  const files = gatedPaths(rec.artifacts);
  const docProfile = rec.profile ?? "personal";
  const docBlocked = docProfile === "enterprise" ? doctorBlockedServers(input.root) : undefined;
  // Doctor starts only the servers the user accepted (minus, on enterprise, any
  // the org blocks today). A record without a set starts nothing.
  if (!rec.acceptedTools) {
    notes.push(
      "doctor: this install predates consent tracking; run update with your accepted tools to re-enable MCP handshakes",
    );
  }
  const verify = verifyInstall(input.root, {
    files,
    targets: gateTargets(rec, state),
    mcpHandshake: true,
    profile: docProfile,
    sectionFiles: sectionFiles(rec, docProfile),
    blockedServers: docBlocked,
    probeConfigs: probeConfigPaths(input.root, input.harness),
    handshakeOnly: (rec.acceptedTools ?? []).filter((n) => !(docBlocked ?? []).includes(n)),
  });
  // The content this install relies on (found), where another install may own
  // it: doctor only, never the install gate. A failure joins the checks (exit 1).
  const relied = reliedOnCheck(state, rec);
  if (relied.applies) {
    verify.checks.push({ name: "relied-on-content-present", pass: relied.pass, detail: relied.detail });
    verify.allPass = verify.allPass && relied.pass;
  }
  // The launcher a wired hook runs (the files the gate reads never include it).
  const launcher = launcherPresentCheck(input.root, rec.artifacts);
  if (launcher) {
    verify.checks.push(launcher);
    verify.allPass = verify.allPass && launcher.pass;
  }
  notes.push(
    `doctor: ${verify.allPass ? "all checks pass" : "issues found"} across ${files.length} recorded artifact(s); nothing was changed`,
  );
  notes.push(...relied.notes);
  const conflicts: string[] = [];
  for (const a of rec.artifacts) {
    if (a.standingConflict) {
      conflicts.push(a.path);
      notes.push(
        a.standingConflict === "install"
          ? `standing conflict (install): ${a.path} never received our content; repair the file, then run resume`
          : `standing conflict (uninstall): ${a.path} still holds our content; repair the file, then re-run uninstall`,
      );
    }
    if (a.kept) notes.push(keptNote(a.path));
  }
  // A write a crashed run left pending (doctor changes nothing, so it only
  // names it), and an uninstall under way: both reach exit code 3.
  for (const p of rec.pendingWrites ?? []) {
    notes.push(`interrupted ${p.kind === "remove" ? "removal" : "write"} at ${p.path}; re-run the verb you ran last`);
    if (!conflicts.includes(p.path)) conflicts.push(p.path);
  }
  if (rec.uninstalling) {
    notes.push(UNINSTALL_INTERRUPTED);
    for (const a of rec.artifacts) if (!conflicts.includes(a.path)) conflicts.push(a.path);
    // Every artifact already left the record: the root stands for it, so the
    // exit code still reads 3.
    if (conflicts.length === 0) conflicts.push(rec.root);
  }
  // Feed op.conflicts so exitCodeFor's existing mapping catches this (code 3):
  // the file it found was skipped over a conflict, same as install/uninstall.
  const op = { record: rec, conflicts, collisions: [], notes: [] };
  return { verb: "doctor", op, verify, offers: [], usedFallback: false, onboarding: onboarding(rec.profile ?? "personal"), notes, errors: [] };
}

// Verb dispatch. install/update/resume run the (idempotent) install; uninstall and
// rollback remove only our recorded content; rules re-asserts without file changes;
// doctor re-checks an existing install without touching it.
export function runVerb(verb: SetupVerb, input: SetupInput): SetupReport {
  // The one entry every verb passes through (the CLI calls only this).
  input = withRecordedRoot(input);
  switch (verb) {
    case "install":
    case "update":
      return { ...runSetup(input), verb };
    case "resume": {
      // The real fast path: a resume against an already-complete install must
      // touch NOTHING. Re-running the pipeline was mostly waste, but its gate
      // could fail transiently (an MCP handshake on a bad day) and the failure
      // path would roll back a healthy install. Corrupt-aware (a mismatched
      // state can still parse with a stale commitPoint) and conflict-aware
      // (standing conflicts mean the install is NOT complete). A write a
      // crashed run left pending is resolved first.
      const resolution = resolvePendingInState(input.statePath, input.root, input.harness);
      const pre = readState(input.statePath);
      if (pre.corrupt) return refuse("resume", corruptStateMessage(input.statePath));
      const rec = findInstall(pre.state, input.root, input.harness);
      if (rec && rec.commitPoint) {
        const uninstallPending = rec.artifacts.filter((a) => a.standingConflict === "uninstall");
        if (uninstallPending.length > 0) {
          // Re-running the pipeline here would REINSTALL what a conflicted
          // uninstall already removed; the pending operation is an uninstall.
          // That refusal is scoped to those artifacts, not the whole record,
          // so install-direction conflicts still belong in the report.
          const installPending = rec.artifacts.filter((a) => a.standingConflict === "install");
          const notes = [
            "a conflicted uninstall stands; repair the listed file(s), then re-run uninstall (resume will not reinstall them)",
          ];
          if (installPending.length > 0) {
            notes.push(
              `install-direction conflict(s) also stand: ${installPending.map((a) => a.path).join(", ")}; repair them too, then resume again once the uninstall above is resolved`,
            );
          }
          return {
            verb,
            op: {
              record: rec,
              conflicts: [...uninstallPending, ...installPending].map((a) => a.path),
              collisions: [],
              notes,
            },
            offers: [],
            usedFallback: false,
            onboarding: onboarding(input.profile ?? "personal"),
            notes,
            errors: [],
          };
        }
      }
      // An interrupted uninstall: the pending operation is the uninstall. The
      // same shape as the conflicted-uninstall branch above (exit 3).
      if (rec?.uninstalling) {
        const notes = [UNINSTALL_INTERRUPTED];
        const paths = rec.artifacts.map((a) => a.path);
        return {
          verb,
          op: { record: rec, conflicts: paths.length > 0 ? paths : [rec.root], collisions: [], notes },
          offers: [],
          usedFallback: false,
          onboarding: onboarding(input.profile ?? "personal"),
          notes,
          errors: [],
        };
      }
      if (rec && rec.commitPoint) {
        const installPending = rec.artifacts.some((a) => a.standingConflict === "install");
        if (!installPending && !rec.pendingWrites?.length) {
          return {
            verb,
            op: { record: rec, conflicts: [], collisions: [], notes: [] },
            offers: [],
            usedFallback: false,
            onboarding: onboarding(input.profile ?? "personal"),
            notes: ["already complete; run doctor to re-verify"],
            errors: [],
          };
        }
        // Install-direction standing conflicts: the repaired files need their
        // content, so fall through to the full pipeline.
      }
      // The paths this resume's resolve could not confirm: runSetup's own
      // resolve finds nothing pending, so they are handed on.
      return { ...runSetup(input, resolution?.unconfirmed ?? []), verb };
    }
    case "doctor":
      return runDoctor(input);
    case "uninstall":
    case "rollback": {
      // Refuse a corrupt state before ANY write, including the launcher
      // removal below: a refused uninstall must truly write nothing. A write
      // a crashed run left pending is resolved first (never on a corrupt state).
      resolvePendingInState(input.statePath, input.root, input.harness);
      const pre = readState(input.statePath);
      if (pre.corrupt) return refuse(verb, corruptStateMessage(input.statePath));
      // Read-back guard for the launcher: remember the recorded launcher
      // command BEFORE the uninstall (the record may be gone after), so we can
      // check whether the SessionStart entry actually left the settings file.
      const ownLauncher = launcherRefOf(findInstall(pre.state, input.root, input.harness)?.artifacts ?? []);
      const op = lifecycleUninstall(
        input.root,
        input.harness,
        { backupDir: backupDirFor(input.root, input.harness, input.committedAt, input.statePath) },
        input.statePath,
        input.lifecycleTestHooks,
      );
      op.notes.push(...launcherReleaseNotes(input.root, input.statePath, ownLauncher));
      return {
        verb,
        op,
        offers: [],
        usedFallback: false,
        onboarding: onboarding(input.profile ?? "personal"),
        notes: op.notes,
        errors: op.refused ? [op.refused] : [],
      };
    }
    case "rules":
      return {
        verb,
        offers: buildToolOffers(input.tiers, {
          profile: input.profile ?? "personal",
          clearedTools: readClearedTools(input.root).names,
        }),
        usedFallback: false,
        onboarding: onboarding(input.profile ?? "personal"),
        notes: ["rules re-asserted into the session (no file changes)"],
        errors: [],
      };
  }
}
