// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// The lifecycle verbs: install, uninstall, resume, rollback. They operate on a
// generic Payload (the artifacts to write), so the actual content can come from
// any source (the emission layer plugs in later). Ordered writes: each artifact
// is written, verified, and ledgered; the commit point is the LAST write, so a
// crash before it leaves a resumable partial install.

import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  copyFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
} from "node:fs";
import { dirname, join, basename, relative, isAbsolute, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  Scope,
  ArtifactFormat,
  Artifact,
  InstallRecord,
  InstallState,
  InstallProfile,
  OwnedElements,
  ElementOutcome,
  SafetySelection,
} from "./types.ts";
import { hashCanonical, sha256 } from "./hash.ts";
import {
  ledgeredWrite,
  resolvePendingWrites,
  unconfirmedNote,
  keptNote,
  objectHolds,
  type LifecycleTestHooks,
} from "./pending.ts";
import {
  readState,
  writeState,
  findInstall,
  upsertInstall,
  removeInstall,
  corruptStateMessage,
  sameRoot,
  samePath,
} from "./install-state.ts";
import { collisionState } from "./collision.ts";
import { upsertMarkdownRegion, removeMarkdownRegion } from "./merge/markdown.ts";
import { mergeJsonWithRecord, divergentOwnedPaths, type Json } from "./merge/json.ts";
import { mergeTomlWithRecord, divergentOwnedPathsToml } from "./merge/toml.ts";
import { ownedAfterCollisions, valueAtPath, deletePath, isPlainObject } from "./merge/deep-merge.ts";
import { mergeElements, removeElements, pruneCreatedParents, elementsFromWholeLeaf } from "./merge/elements.ts";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

export interface PayloadArtifact {
  path: string;
  format: ArtifactFormat;
  markdownRegion?: string; // markdown: the region text to insert or replace
  json?: Json; // json: the object to merge in
  jsonKeyPaths?: string[]; // json: the dotted paths we own (for uninstall)
  // json/toml: dotted paths whose array value conduct owns element by element
  // (merge/elements.ts). They leave `json` before the whole-value merge, and
  // `jsonKeyPaths` with every key path at or under them. On update, an element
  // path the prior record owns that the payload no longer carries is released.
  jsonElementPaths?: string[];
  // markdown: seed the file once (the memory index); see install's seed rules.
  seed?: boolean;
}

// A memory index section the startup hook reads: "## CONTINUE HERE" at the
// end of the line or before a character that is not a letter or digit.
const CONTINUE_HEADING = /^## CONTINUE HERE(?![A-Za-z0-9])/m;

// Is a seeded file unedited since conduct last wrote it? Judged on the whole
// file's canonical hash against the record, never by searching for the
// region text, so an edit anywhere in the file counts.
function seedUnedited(existing: string, entry: Artifact): boolean {
  return hashCanonical(existing) === entry.sha256;
}

export interface Payload {
  harness: string;
  scope: Scope;
  root: string;
  formatVersion: string;
  tokenMap: Record<string, string>;
  artifacts: PayloadArtifact[];
  // Resolved by the orchestrator (input, else the recorded profile, else
  // personal); the lifecycle records it verbatim and never resolves defaults.
  profile?: InstallProfile;
  // The accepted tool set the orchestrator resolved. Undefined keeps the prior
  // record's set (or none), so an unknown set never turns into "declined".
  acceptedTools?: string[];
  // The safety settings the orchestrator resolved. Undefined keeps the prior
  // record's choice (or none).
  safety?: SafetySelection;
  // Keys to take out after every artifact is processed and before the commit
  // point (the enterprise removal for servers the org blocks now). Each key is
  // judged against the PRIOR record, whether or not its file is still in the
  // payload: only a key it owns (keyPaths) whose value equals the recorded one
  // is removed; any other listed key stays ("found" or "left"). `path` is
  // copied from the prior record.
  removeOwned?: Array<{ path: string; keyPaths: string[] }>;
  // Paths (root-relative or absolute) whose unconfirmed entry the user keeps as
  // their own copy of conduct's text: the entry owns nothing, its conflict
  // clears, and no later update inserts there. Acts only on an unconfirmed entry.
  keep?: string[];
  // After a lost or deleted install state: content found in place that equals
  // conduct's current payload exactly is recorded as conduct's (origin
  // "adopted"), so uninstall removes it. Never a partial or different value,
  // never an edited seed, and never content another install at this root owns
  // (it stays found). Default false: found content stays the user's.
  adopt?: boolean;
  // Internal: set only by the orchestrator, never by a caller's input. The
  // paths whose pending write the orchestrator resolved as unconfirmed in this
  // run (it resolves before the lifecycle does, so the lifecycle's own resolve
  // finds nothing pending). They are reported and skipped exactly as the
  // lifecycle's own unconfirmed paths are: nothing is inserted there this run.
  unconfirmedNow?: string[];
}

export type { LifecycleTestHooks } from "./pending.ts";

// "found": the prior record does not own the key (content found in place, or
// any key the caller lists that conduct never wrote); it is never removed.
export type RemovalOutcome = "removed" | "absent" | "left" | "unparseable" | "found";

export interface OpResult {
  record?: InstallRecord;
  conflicts: string[]; // paths where our region diverged (user edited it)
  collisions: string[]; // json leaf paths where the user's value was preserved
  notes: string[];
  // A refusal: the verb declined to act (corrupt state, disallowed transition)
  // and wrote NOTHING (the lifecycle refuses before it resolves any pending
  // write). The orchestrator lifts this into SetupReport.errors (whose own
  // refusals may resolve pending writes first; see there) so
  // scripted callers see a distinct outcome instead of vacuous success.
  refused?: string;
  // One entry per key listed in payload.removeOwned. The lifecycle adds no
  // notes for these; the caller words them.
  removed?: Array<{ path: string; key: string; outcome: RemovalOutcome }>;
  // One per element path the payload carries, and one per released path, for
  // callers that word their own notes.
  elements?: ElementOutcome[];
}

function readFileOr(path: string, fallback: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return fallback;
  }
}

function writeAtomic(path: string, content: string): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = path + ".tmp";
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, path);
}

// Parse a JSON or TOML config; empty text is an empty object, and anything
// unparseable is undefined.
function parseConfig(format: ArtifactFormat, text: string): Json | undefined {
  try {
    if (!text.trim()) return {};
    const o: unknown = format === "toml" ? parseToml(text) : JSON.parse(text);
    return isPlainObject(o) ? o : undefined;
  } catch {
    return undefined;
  }
}

function serializeConfig(format: ArtifactFormat, obj: Json): string {
  return format === "toml" ? stringifyToml(obj) + "\n" : JSON.stringify(obj, null, 2) + "\n";
}

// Set the value at a dotted path, creating missing parents. A non-object
// parent is left alone (nothing to attach to).
function setPath(obj: Json, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur: Json = obj;
  for (const part of parts.slice(0, -1)) {
    if (cur[part] === undefined) cur[part] = {};
    const next = cur[part];
    if (!isPlainObject(next)) return;
    cur = next;
  }
  cur[parts[parts.length - 1]!] = value;
}

function priorRegionText(
  prior: InstallRecord | undefined,
  path: string,
): string {
  const a = prior?.artifacts.find((x) => x.path === path);
  return a?.region.recordedText ?? "";
}

// Replace the record entry at this path, or add it. The record is seeded from
// the prior install, so a processed artifact REPLACES its seeded entry (which
// also clears an install-direction standingConflict on success), while
// unprocessed seeds stay tracked.
function upsertArtifact(rec: InstallRecord, art: Artifact): void {
  const idx = rec.artifacts.findIndex((a) => a.path === art.path);
  if (idx >= 0) rec.artifacts[idx] = art;
  else rec.artifacts.push(art);
}

// The entry relies on content the file already held when this install first
// met it (Decision 7: an absent origin reads as "written").
export function isFound(a: Artifact): boolean {
  return a.origin === "found";
}

// Does an element entry own anything on disk: a value, or the array itself?
function ownsElement(e: OwnedElements): boolean {
  return e.values.length > 0 || e.createdArray;
}

// Does the entry own any content in its file: region text (markdown), or key
// paths or array elements (config)? A kept copy owns nothing.
export function ownsContent(a: Artifact): boolean {
  if (a.kept) return false;
  if (a.format === "markdown") return (a.region.recordedText ?? "") !== "";
  return (a.region.keyPaths ?? []).length > 0 || (a.region.elements ?? []).some(ownsElement);
}

// Every other install at this root whose entry at `path` owns content, in
// state order.
export function ownersAt(
  state: InstallState,
  root: string,
  harness: string,
  path: string,
): Array<{ harness: string; artifact: Artifact }> {
  const out: Array<{ harness: string; artifact: Artifact }> = [];
  for (const i of state.installs) {
    if (!sameRoot(i.root, root) || i.harness === harness) continue;
    const a = i.artifacts.find((x) => samePath(x.path, path));
    if (a && ownsContent(a)) out.push({ harness: i.harness, artifact: a });
  }
  return out;
}

// Another install at this root whose entry at `path` owns content (the first
// in state order), or undefined.
export function ownerAt(
  state: InstallState,
  root: string,
  harness: string,
  path: string,
): { harness: string; artifact: Artifact } | undefined {
  return ownersAt(state, root, harness, path)[0];
}

// Every parent of a dotted path, outermost first ("a.b.c": "a", "a.b").
function parentsOf(path: string): string[] {
  const parts = path.split(".");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("."));
}

// The union of recorded parent paths, outermost first.
function unionParents(a: string[], b: string[]): string[] {
  const out = [...a];
  for (const p of b) if (!out.includes(p)) out.push(p);
  return out.sort((x, y) => x.split(".").length - y.split(".").length);
}

// The payload object without its element paths. deletePath folds a parent
// that ends empty (`permissions: {}` once both rule lists are out), so the
// whole-value merge never creates an empty parent itself.
function withoutElementPaths(json: Json, elementPaths: string[]): Json {
  if (elementPaths.length === 0) return json;
  const out = structuredClone(json) as Json;
  for (const e of elementPaths) deletePath(out, e.split("."));
  return out;
}

// adopt's note per adopted artifact; `what` is "block" or "N key(s)".
function adoptedNote(path: string, what: string): string {
  return `adopted ${path}: conduct now owns its ${what}, and uninstall removes it`;
}

// Does the first occurrence of `block` (the one uninstall removes) stand on
// lines of its own: it starts at the file start or right after a line break,
// and ends at the file end or right before one? A block that runs into the
// user's text on the same line is never adopted: uninstall would cut it out of
// the user's line.
function onOwnLines(text: string, block: string): boolean {
  return onOwnLinesAt(text, text.indexOf(block), block.length);
}

// The same for the occurrence of `len` characters at `at` (none when at < 0).
function onOwnLinesAt(text: string, at: number, len: number): boolean {
  if (at < 0) return false;
  const end = at + len;
  const startOk = at === 0 || text[at - 1] === "\n";
  const endOk = end === text.length || text.startsWith("\n", end) || text.startsWith("\r\n", end);
  return startOk && endOk;
}

// A release or a drop that took no rule off disk gets no note.
function elementNotes(file: string, o: ElementOutcome, desiredCount: number): string[] {
  const notes: string[] = [];
  if (o.collision) notes.push(`${file}: ${o.path} is not a list; conduct added none of its ${desiredCount} rule(s) there`);
  if (o.userRemoved.length > 0) {
    notes.push(
      `${file}: you removed ${o.userRemoved.length} of conduct's rule(s) from ${o.path}; conduct will not add them back`,
    );
  }
  if (o.dropped.length > 0) {
    notes.push(`${file}: removed conduct's ${o.dropped.length} rule(s) from ${o.path} (no longer selected)`);
  }
  return notes;
}

// install also serves as update: when a prior record exists, the recorded region
// text drives a replace rather than an insert.
export function install(
  payload: Payload,
  committedAt: string,
  statePath?: string,
  hooks?: LifecycleTestHooks,
): OpResult {
  const { state, corrupt } = readState(statePath);
  if (corrupt) {
    // Acting on the fallback state would misread this update as a first
    // install and permanently overwrite whatever history the file held.
    return { conflicts: [], collisions: [], notes: [], refused: corruptStateMessage(statePath) };
  }
  const prior = findInstall(state, payload.root, payload.harness);
  // A write a crashed run left pending is resolved before anything else, so
  // the prior record below holds what actually landed.
  const resolved = prior?.pendingWrites?.length ? resolvePendingWrites(state, prior) : undefined;
  if (prior && resolved) {
    upsertInstall(state, prior);
    writeState(state, statePath);
  }
  const conflicts: string[] = [];
  const collisions: string[] = [];
  const notes: string[] = [];

  const rec: InstallRecord = {
    id: prior?.id ?? randomUUID(),
    scope: payload.scope,
    harness: payload.harness,
    // A prior record found under another spelling of this root keeps its
    // stored root (sameRoot): it is never rewritten.
    root: prior?.root ?? payload.root,
    formatVersion: payload.formatVersion,
    tokenMap: payload.tokenMap,
    committedAt,
    // Seed the prior entries so the ledger-open write below does not destroy the
    // carry-forward source on disk: a crash mid-update would otherwise leave
    // resume seeing an empty record and misreading the update as a first
    // install (synthesizing not-owned entries for keys we own). Each entry is
    // replaced as its artifact processes; entries whose paths left the payload
    // remain tracked (stale but removable) rather than becoming orphans.
    artifacts: prior ? prior.artifacts.map((a) => ({ ...a, region: { ...a.region } })) : [],
    commitPoint: false,
    profile: payload.profile ?? prior?.profile,
    // An interrupted uninstall's flag is carried (the orchestrator refuses
    // install and update while it is set).
    ...(prior?.uninstalling ? { uninstalling: true as const } : {}),
  };
  const acceptedTools = payload.acceptedTools ?? prior?.acceptedTools;
  if (acceptedTools) rec.acceptedTools = [...acceptedTools];
  const safety = payload.safety ?? prior?.safety;
  if (safety) rec.safety = { ...safety };

  // keep: an unconfirmed entry whose path the user names becomes their own
  // copy of conduct's text. It owns nothing, and its conflict clears.
  const keep = new Set((payload.keep ?? []).map((k) => resolve(payload.root, k)));
  // This run's unconfirmed paths: from the lifecycle's own resolve, and from
  // the orchestrator's when it resolved first (only paths still unconfirmed).
  const unconfirmedNow = new Set([
    ...(resolved?.unconfirmed ?? []),
    ...(payload.unconfirmedNow ?? []).filter((p) => rec.artifacts.some((a) => a.path === p && a.unconfirmed)),
  ]);
  rec.artifacts = rec.artifacts.map((a) => {
    if (!a.unconfirmed || !keep.has(a.path)) return a;
    unconfirmedNow.delete(a.path);
    const kept: Artifact = {
      ...a,
      region: { format: a.format, recordedText: "", hash: hashCanonical("") },
      writtenAndVerified: false,
      kept: true,
    };
    delete kept.unconfirmed;
    delete kept.standingConflict;
    return kept;
  });
  // A markdown write this run could not confirm waits for the user: this run
  // inserts nothing there (a second copy is the bug), and says what to do.
  for (const p of unconfirmedNow) {
    conflicts.push(p);
    notes.push(unconfirmedNote(p, payload.root));
  }
  upsertInstall(state, rec);
  writeState(state, statePath); // open the ledger (commitPoint still false)

  // Markdown files that already held conduct's block (found): one note for
  // all of them after the loop, not one per file.
  const foundFiles: string[] = [];
  // The same, where another install owns that text: one note per owner.
  const ownedFound = new Map<string, string[]>();
  // Markdown files where an update added conduct's current block beside the
  // user's copy of an earlier one: one note for all of them, as above.
  const copyFiles: string[] = [];
  // What each element path did this run (OpResult.elements).
  const elementOutcomes: ElementOutcome[] = [];
  for (const pa of payload.artifacts) {
    // A path the user kept as theirs, or one this run could not confirm.
    if (rec.artifacts.some((a) => a.path === pa.path && a.kept)) {
      notes.push(keptNote(pa.path));
      continue;
    }
    if (unconfirmedNow.has(pa.path)) continue;
    const existedBefore = existsSync(pa.path);
    const existing = readFileOr(pa.path, "");
    const cs = collisionState(pa.path, prior);
    let merged: string;
    let region: Artifact["region"];
    // Set for a seed laid over an absent file: conduct created it, whatever a
    // prior entry said, so uninstall can remove it again.
    let createdNow: boolean | undefined;
    // config: the key paths this write adds or repairs (its pending entry's
    // addedKeys).
    let writeKeys: string[] | undefined;
    // config: the array elements this write adds (its pending entry's
    // addedElements).
    let writeElements: { path: string; values: unknown[] }[] | undefined;
    // The entry's origin: conduct's write, unless a config entry owns nothing
    // and relies on found keys.
    let origin: Artifact["origin"] = "written";
    // adopt: what this run adopted in the artifact, for its note ("block" or
    // "N key(s)"); undefined when it adopted nothing.
    let adoptedWhat: string | undefined;

    if (pa.format === "markdown") {
      const priorArt = prior?.artifacts.find((x) => x.path === pa.path);
      let r: ReturnType<typeof upsertMarkdownRegion> | undefined;
      if (pa.seed) {
        // The seed rules. A seeded file is written once and is the user's as
        // soon as they edit it: never rewritten, never a conflict.
        if (!existedBefore) {
          r = upsertMarkdownRegion("", "", pa.markdownRegion ?? "");
          createdNow = true;
        } else if (
          !priorArt &&
          payload.adopt &&
          existing.trimEnd() === (pa.markdownRegion ?? "").trimEnd() &&
          ownersAt(state, payload.root, payload.harness, pa.path).length === 0
        ) {
          // adopt: an unedited seed (the whole file is conduct's seed) that no
          // other install's record owns is conduct's again. It is recorded
          // with no separator, so uninstall uses the join and deletes the file.
          r = { merged: existing, status: "unchanged" };
          createdNow = true;
          origin = "adopted";
          adoptedWhat = "block";
        } else if (!priorArt) {
          // The user's own file, or another harness's seed: never appended to
          // or owned, so no uninstall of this harness can empty it.
          const tail = CONTINUE_HEADING.test(existing.replace(/\r/g, ""))
            ? ""
            : `; add a "## CONTINUE HERE" section for the startup hook`;
          notes.push(`kept your ${pa.path}${tail}`);
          continue;
        } else if (priorArt.created === true) {
          // A file conduct created (a seed, or the old rule index): replaced
          // while unedited. An equal hash whose region text is no longer found
          // (CRLF, a stripped trailing space) counts as edited.
          if (seedUnedited(existing, priorArt)) {
            const u = upsertMarkdownRegion(existing, priorArt.region.recordedText ?? "", pa.markdownRegion ?? "");
            if (u.status !== "conflict") r = u;
          }
          if (!r) {
            const kept: Artifact = { ...priorArt, region: { ...priorArt.region }, seed: true };
            delete kept.standingConflict;
            upsertArtifact(rec, kept);
            notes.push(`kept ${pa.path}: it is yours now; conduct never rewrites an edited memory index`);
            upsertInstall(state, rec);
            writeState(state, statePath);
            continue;
          }
        } else {
          // conduct's old rule index appended to the user's own file: take it
          // out when found, else leave the file. Either way the file is the
          // user's again, as a fresh install over it would leave it. Two
          // cases leave the bytes alone and only drop the entry: another
          // harness in this root created the file (this harness only adopted
          // that harness's index), or taking the region out would empty the
          // file (it held nothing but conduct's text).
          const recorded = priorArt.region.recordedText ?? "";
          const createdElsewhere = state.installs.some(
            (i) =>
              sameRoot(i.root, payload.root) &&
              i.harness !== payload.harness &&
              i.artifacts.some((a) => samePath(a.path, pa.path) && a.created === true),
          );
          let rm =
            recorded === "" || createdElsewhere
              ? undefined
              : removeMarkdownRegion(existing, recorded, priorArt.region.separator);
          if (rm && rm.status === "removed" && contentEmpty("markdown", rm.merged)) rm = undefined;
          if (rm && rm.status === "removed") {
            const out = rm.merged;
            if (out !== existing) {
              ledgeredWrite(
                state,
                rec,
                statePath,
                { path: pa.path, kind: "remove", preSha: sha256(existing), postSha: sha256(out) },
                () => writeAtomic(pa.path, out),
                hooks,
              );
            }
            notes.push(`removed conduct's old rule index from your ${pa.path}; the rules carry it now`);
          } else if (rm) {
            notes.push(`kept your ${pa.path} as it is; conduct's old index in it was edited`);
          } else {
            notes.push(`kept your ${pa.path}`);
          }
          rec.artifacts = rec.artifacts.filter((a) => a.path !== pa.path);
          upsertInstall(state, rec);
          writeState(state, statePath);
          continue;
        }
      }
      if (!r) r = upsertMarkdownRegion(existing, priorRegionText(prior, pa.path), pa.markdownRegion ?? "");
      const block = (pa.markdownRegion ?? "").trimEnd();
      // One owner per region: another install at this root owns text here.
      // The rules, in order: (a) its text equals or contains this block: this
      // install relies on it (found) and writes nothing; (c) this block
      // contains its text, which is in the file: this install replaces that
      // text with its block in place and owns it, and the other install now
      // relies on it; (b) this install was found on text the owner still
      // holds, and ships a different block: the owner is behind, so this
      // install waits (found) and inserts nothing. Otherwise the two installs
      // ship different blocks, and this one goes on as a fresh install would.
      // A seed never meets these rules (the memory index stays the first
      // install's).
      const priorText = priorRegionText(prior, pa.path);
      const owners =
        !pa.seed && block !== "" && r.status !== "conflict" ? ownersAt(state, payload.root, payload.harness, pa.path) : [];
      if (owners.length > 0) {
        const textOf = (o: { artifact: Artifact }): string => o.artifact.region.recordedText ?? "";
        // This install's own earlier block comes out first, so neither rule
        // leaves it behind as a stale copy. Judged by position: the first copy
        // of its text that does not lie inside an owner's text in the file. A
        // copy only inside an owner's text (two installs that claimed one
        // region before the one-owner rules) is the owner's, and stays.
        let base = existing;
        if (priorText !== "") {
          const spans = owners
            .map((o) => [existing.indexOf(textOf(o)), textOf(o).length] as const)
            .filter(([at]) => at >= 0);
          const inside = (at: number): boolean =>
            spans.some(([start, len]) => at >= start && at + priorText.length <= start + len);
          let at = existing.indexOf(priorText);
          while (at >= 0 && inside(at)) at = existing.indexOf(priorText, at + 1);
          if (at >= 0) {
            const rm = removeMarkdownRegion(existing, priorText, priorArt?.region.separator, at);
            if (rm.status === "removed") base = rm.merged;
          }
        }
        // Rule (a). When this install owns its own block here, it relies on an
        // owner (and takes its own block out) only while the owner's text is
        // in the file: relying on text the user deleted would leave conduct's
        // rules owned by no one, or take out the only copy. A found or fresh
        // install relies on the owner's recorded text even when the user
        // deleted it (I4): doctor then reports the missing content.
        const holder = owners.find(
          (o) => textOf(o).includes(block) && (priorText === "" || existing.includes(textOf(o))),
        );
        const inner = holder
          ? undefined
          : owners.find((o) => textOf(o) !== block && block.includes(textOf(o)) && base.includes(textOf(o)));
        const priorFound = priorText === "" && priorArt && isFound(priorArt) ? priorArt.region.foundText ?? "" : "";
        const behind =
          holder || inner || priorFound === ""
            ? undefined
            : owners.find((o) => textOf(o).includes(priorFound) && !block.includes(textOf(o)));
        const relyOn = holder ?? behind;
        if (relyOn) {
          const entry: Artifact = {
            path: pa.path,
            format: "markdown",
            sha256: hashCanonical(base),
            region: {
              format: "markdown",
              recordedText: "",
              foundText: block,
              ...(behind ? { waitingOn: hashCanonical(textOf(behind)) } : {}),
              hash: hashCanonical(pa.markdownRegion ?? ""),
            },
            writtenAndVerified: true,
            created: false,
            origin: "found",
          };
          if (holder && base.includes(block)) {
            ownedFound.set(holder.harness, [...(ownedFound.get(holder.harness) ?? []), pa.path]);
          }
          if (behind) {
            notes.push(
              `${pa.path}: the ${behind.harness} install owns conduct's text here and is on an older version; update that install`,
            );
          }
          // A file this install created stays conduct's to delete: when its own
          // block came out, the owner whose text stays takes `created`, so the
          // last install out still removes the file.
          const passCreated =
            base !== existing && priorArt?.created === true && relyOn.artifact.created !== true
              ? [{ harness: relyOn.harness, artifact: { ...relyOn.artifact, created: true } }]
              : [];
          if (base === existing) {
            upsertArtifact(rec, entry);
            upsertInstall(state, rec);
            writeState(state, statePath);
          } else {
            const out = base;
            ledgeredWrite(
              state,
              rec,
              statePath,
              {
                path: pa.path,
                kind: "write",
                preSha: sha256(existing),
                postSha: sha256(out),
                artifact: entry,
                ...(passCreated.length > 0 ? { others: passCreated } : {}),
              },
              () => writeAtomic(pa.path, out),
              hooks,
            );
          }
          continue;
        }
        if (inner) {
          const t = textOf(inner);
          const at = base.indexOf(t);
          // The file may already hold this install's whole block around the
          // owner's text (after a lost state, the other install adopted the
          // inner text first). Replacing the inner text would write the block
          // twice, so nothing is written. Under adopt, an occurrence on lines
          // of its own is taken over in place: its start was not this
          // install's insert, so it records no separator (uninstall uses the
          // join), and it is created when the file holds nothing but the
          // block. Otherwise the occurrence is found content: without adopt it
          // stays the user's (unless this install already owned its block
          // here), and under adopt a block that shares a line with the user's
          // text is never taken. A found entry owns nothing, and the other
          // install keeps owning its text.
          const blockAt = at >= 0 ? base.lastIndexOf(block, at) : -1;
          const inPlace = blockAt >= 0 && at + t.length <= blockAt + block.length;
          const takeInPlace = payload.adopt === true ? onOwnLinesAt(base, blockAt, block.length) : priorText !== "";
          if (inPlace && !takeInPlace) {
            const out = base;
            const found: Artifact = {
              path: pa.path,
              format: "markdown",
              sha256: hashCanonical(out),
              region: { format: "markdown", recordedText: "", foundText: block, hash: hashCanonical(pa.markdownRegion ?? "") },
              writtenAndVerified: true,
              created: false,
              origin: "found",
            };
            foundFiles.push(pa.path);
            if (out === existing) {
              upsertArtifact(rec, found);
              upsertInstall(state, rec);
              writeState(state, statePath);
            } else {
              // This install's own old block came out above.
              ledgeredWrite(
                state,
                rec,
                statePath,
                { path: pa.path, kind: "write", preSha: sha256(existing), postSha: sha256(out), artifact: found },
                () => writeAtomic(pa.path, out),
                hooks,
              );
            }
            continue;
          }
          const out = inPlace ? base : base.slice(0, at) + block + base.slice(at + t.length);
          const was = inner.artifact;
          const adoptedHere = inPlace && payload.adopt === true;
          const created = adoptedHere ? out.trimEnd() === block : was.created;
          const entry: Artifact = {
            path: pa.path,
            format: "markdown",
            sha256: hashCanonical(out),
            region: {
              format: "markdown",
              recordedText: block,
              ...(!inPlace && was.region.separator !== undefined ? { separator: was.region.separator } : {}),
              hash: hashCanonical(pa.markdownRegion ?? ""),
            },
            writtenAndVerified: true,
            ...(created !== undefined ? { created } : {}),
            origin: adoptedHere ? "adopted" : "written",
          };
          const former: Artifact = {
            ...was,
            region: { format: "markdown", recordedText: "", foundText: t, hash: was.region.hash },
            created: false,
            origin: "found",
          };
          delete former.standingConflict;
          notes.push(
            inPlace
              ? `${pa.path}: took over conduct's text from the ${inner.harness} install; that install now relies on it`
              : `${pa.path}: took over conduct's text from the ${inner.harness} install to add this install's part; that install now relies on it`,
          );
          if (adoptedHere) notes.push(adoptedNote(pa.path, "block"));
          if (out === existing) {
            // In place, nothing to write: both entries change in one state write.
            upsertArtifact(rec, entry);
            const formerInst = findInstall(state, payload.root, inner.harness);
            if (formerInst) upsertArtifact(formerInst, former);
            upsertInstall(state, rec);
            writeState(state, statePath);
            continue;
          }
          ledgeredWrite(
            state,
            rec,
            statePath,
            {
              path: pa.path,
              kind: "write",
              preSha: sha256(existing),
              postSha: sha256(out),
              artifact: entry,
              others: [{ harness: inner.harness, artifact: former }],
            },
            () => {
              writeAtomic(pa.path, out);
              const verify = readFileOr(pa.path, "");
              return { sha256: hashCanonical(verify), writtenAndVerified: hashCanonical(verify) === hashCanonical(out) };
            },
            hooks,
          );
          continue;
        }
      }
      if (
        payload.adopt &&
        !pa.seed &&
        existedBefore &&
        block !== "" &&
        r.status === "unchanged" &&
        priorRegionText(prior, pa.path) === "" &&
        onOwnLines(existing, block)
      ) {
        // adopt: the block found in place, on lines of its own, is conduct's
        // again (no other install owns text here that holds it: rule (a)
        // above took that case). A block that shares a line with the user's
        // text stays found (onOwnLines). It is
        // recorded with no separator, so uninstall uses the join for such
        // records. A file that holds nothing but the block is created, so
        // uninstall deletes it instead of leaving it empty. Nothing is written.
        upsertArtifact(rec, {
          path: pa.path,
          format: "markdown",
          sha256: hashCanonical(existing),
          region: { format: "markdown", recordedText: block, hash: hashCanonical(pa.markdownRegion ?? "") },
          writtenAndVerified: true,
          created: existing.trimEnd() === block,
          origin: "adopted",
        });
        notes.push(adoptedNote(pa.path, "block"));
        upsertInstall(state, rec);
        writeState(state, statePath);
        continue;
      }
      if (!pa.seed && existedBefore && block !== "" && r.status === "unchanged" && priorRegionText(prior, pa.path) === "") {
        // Found: the file already holds conduct's block and this install owns
        // no text in it. The block stays the user's: nothing is written, the
        // entry owns nothing, and uninstall leaves the file. The entry is
        // recorded so the gate and doctor still see the file. (A seed never
        // gets here: its own rules above decide it.)
        upsertArtifact(rec, {
          path: pa.path,
          format: "markdown",
          sha256: hashCanonical(existing),
          region: { format: "markdown", recordedText: "", foundText: block, hash: hashCanonical(pa.markdownRegion ?? "") },
          writtenAndVerified: true,
          created: false,
          origin: "found",
        });
        foundFiles.push(pa.path);
        upsertInstall(state, rec);
        writeState(state, statePath);
        continue;
      }
      if (r.status === "conflict") {
        conflicts.push(pa.path);
        notes.push(`conflict: ${pa.path} (our markdown region was edited)`);
        // The outcome must outlive this OpResult: flag the carried prior entry
        // (its ownership data stays byte-for-byte), or record a fresh entry
        // that owns nothing when there is no prior (first-install conflict).
        const seeded = rec.artifacts.find((a) => a.path === pa.path);
        if (seeded) {
          seeded.standingConflict = "install";
        } else {
          upsertArtifact(rec, {
            path: pa.path,
            format: "markdown",
            sha256: hashCanonical(pa.markdownRegion ?? ""), // the intended content, never written
            region: { format: "markdown", recordedText: "", hash: hashCanonical("") },
            writtenAndVerified: false,
            created: false,
            standingConflict: "install",
          });
        }
        upsertInstall(state, rec);
        writeState(state, statePath);
        continue;
      }
      merged = r.merged;
      // An update inserts conduct's current block beside the user's copy of an
      // earlier block (the prior entry was found, and its text is still here):
      // the copy stays the user's, and the run says so once.
      const priorFound = priorArt && isFound(priorArt) ? priorArt.region.foundText ?? "" : "";
      if (r.status === "inserted" && priorFound !== "" && existing.includes(priorFound)) copyFiles.push(pa.path);
      // An insert records the separator it wrote; a replace or an unchanged
      // update carries the prior entry's (or its absence, for older records).
      const separator =
        r.status === "inserted"
          ? r.separator
          : prior?.artifacts.find((x) => x.path === pa.path)?.region.separator;
      region = {
        format: "markdown",
        recordedText: (pa.markdownRegion ?? "").trimEnd(),
        ...(separator !== undefined ? { separator } : {}),
        hash: hashCanonical(pa.markdownRegion ?? ""),
      };
      notes.push(
        adoptedWhat
          ? adoptedNote(pa.path, adoptedWhat)
          : createdNow
            ? `seeded ${pa.path}`
            : `${cs}: ${r.status} markdown region in ${pa.path}`,
      );
    } else if (pa.format === "json" || pa.format === "toml") {
      // The recorded prior object is what lets update REPAIR an owned value we
      // shipped wrong: on-disk == recorded means ours-untouched (replace);
      // anything else is the user's (preserve, report). A prior record without
      // recordedJson cannot attribute values, so it stays add-only and says so.
      const priorArt = prior?.artifacts.find((x) => x.path === pa.path);
      const merge = pa.format === "json" ? mergeJsonWithRecord : mergeTomlWithRecord;
      // Element paths are owned element by element (merge/elements.ts): they
      // leave the whole-value merge, the key paths and the carry list, so they
      // never meet the found and put-back rules below.
      const elementPaths = [...new Set(pa.jsonElementPaths ?? [])];
      const atOrUnderElement = (k: string): boolean => elementPaths.some((e) => k === e || k.startsWith(e + "."));
      const wholeJson = withoutElementPaths(pa.json ?? {}, elementPaths);
      // The one-owner rule (a) for keys: a desired key this install does not
      // own, absent from the file, that another install at this root owns with
      // an equal recorded value, is found: it leaves the merge, so nothing is
      // written for it, and the record lists it in foundKeyPaths.
      const onDiskBefore = parseConfig(pa.format, existing) ?? {};
      const otherEntries = state.installs
        .filter((i) => sameRoot(i.root, payload.root) && i.harness !== payload.harness)
        .map((i) => i.artifacts.find((a) => samePath(a.path, pa.path)))
        .filter((a): a is Artifact => a !== undefined);
      const ownedElsewhere = (pa.jsonKeyPaths ?? []).filter(
        (k) =>
          !atOrUnderElement(k) &&
          !(priorArt?.region.keyPaths ?? []).includes(k) &&
          valueAtPath(wholeJson, k) !== undefined &&
          valueAtPath(onDiskBefore, k) === undefined &&
          otherEntries.some(
            (a) =>
              (a.region.keyPaths ?? []).includes(k) &&
              !!a.region.recordedJson &&
              objectHolds(a.region.recordedJson, wholeJson, [k]) &&
              objectHolds(wholeJson, a.region.recordedJson, [k]),
          ),
      );
      let mergeJson = wholeJson;
      if (ownedElsewhere.length > 0) {
        mergeJson = structuredClone(wholeJson) as Json;
        for (const k of ownedElsewhere) deletePath(mergeJson, k.split("."));
      }
      const r = merge(existing, mergeJson, priorArt?.region.recordedJson);
      if (r.status === "parse-conflict") {
        // The user's file is non-empty and unparseable (a trailing comma is
        // enough). Old behavior treated it as an empty base and WIPED it; now
        // it is a conflict: file untouched, outcome recorded, run continues.
        conflicts.push(pa.path);
        notes.push(`conflict: ${pa.path} (existing content could not be parsed; left untouched)`);
        const seeded = rec.artifacts.find((x) => x.path === pa.path);
        if (seeded) {
          seeded.standingConflict = "install";
        } else {
          const intended = hashCanonical(JSON.stringify(pa.json ?? {}));
          upsertArtifact(rec, {
            path: pa.path,
            format: pa.format,
            sha256: intended, // the intended payload content; never written
            region: { format: pa.format, keyPaths: [], hash: intended },
            writtenAndVerified: false,
            created: false,
            standingConflict: "install",
          });
        }
        upsertInstall(state, rec);
        writeState(state, statePath);
        continue;
      }
      merged = r.merged;
      collisions.push(...r.collisions);
      // Ownership derives from what the merge ACTUALLY did: a collision on a
      // path, an ancestor, or a descendant disowns it, so uninstall can never
      // delete a value the user owns. The desired list alone recorded collided
      // keys as ours, and uninstall then deleted the user's values.
      const newPaths = (pa.jsonKeyPaths ?? []).filter((k) => !atOrUnderElement(k));
      // Carry: an owned key this payload stopped shipping stays owned (so
      // uninstall still removes it) when it is still on disk with the value we
      // recorded. A changed value is the user's; a key listed for removal is
      // the removal step's to decide, never carried. A key at or under an
      // element path is never carried: a leaf a prior record owned whole is
      // converted to element ownership below.
      const removing = new Set(
        (payload.removeOwned ?? []).filter((ro) => ro.path === pa.path).flatMap((ro) => ro.keyPaths),
      );
      const dropped = (priorArt?.region.keyPaths ?? []).filter(
        (k) => !newPaths.includes(k) && !removing.has(k) && !atOrUnderElement(k),
      );
      let carried: string[] = [];
      const priorRecorded = priorArt?.region.recordedJson;
      if (dropped.length > 0 && !priorRecorded) {
        notes.push(
          `cannot carry owned keys from a record that predates recorded values (${pa.path}); uninstall + install to repair`,
        );
      } else if (dropped.length > 0 && priorRecorded) {
        const div =
          pa.format === "json"
            ? divergentOwnedPaths(r.merged, dropped, priorRecorded)
            : divergentOwnedPathsToml(r.merged, dropped, priorRecorded);
        const mergedObj = parseConfig(pa.format, r.merged) ?? {};
        carried = dropped.filter(
          (k) => !div.divergent.includes(k) && valueAtPath(mergedObj, k) !== undefined,
        );
      }
      // A fresh parse of the existing text: what was on disk before the merge.
      const before = parseConfig(pa.format, existing) ?? {};
      // Conduct owns what it added (a path absent before the merge), what it
      // owned before (repaired as needed), and what it carries, and nothing it
      // found. Collisions still disown.
      const priorOwned = new Set(priorArt?.region.keyPaths ?? []);
      const owned = ownedAfterCollisions(
        [
          ...newPaths.filter(
            (k) => (valueAtPath(before, k) === undefined && !ownedElsewhere.includes(k)) || priorOwned.has(k),
          ),
          ...carried,
        ],
        r.collisions,
      );
      // Every other desired path that was on disk before the merge is the
      // user's. Equal means the merge added, replaced and collided nothing at
      // or under the path (key order never matters): found. Any other value
      // goes back to its value before the merge, so conduct never edits inside
      // an entry it does not own: keys the merge added or repaired inside it
      // never reach the file. A found path the record does not own is never
      // repaired: a repair under it puts it back, and it stops being found.
      const atOrUnder = (k: string) => (key: string): boolean => key === k || key.startsWith(k + ".");
      const userPaths = newPaths.filter((k) => !owned.includes(k) && valueAtPath(before, k) !== undefined);
      const touched = (k: string): boolean =>
        [...r.addedKeys, ...r.replacedKeys, ...r.collisions].some(atOrUnder(k));
      // adopt: an equal path (one the merge left untouched, whose value on
      // disk equals conduct's both ways, so a superset such as the user's own
      // extra env stays theirs) that no other install at this root owns is
      // conduct's again; one another install owns stays found (rule (a)). A
      // put-back path, partial or different, is never adopted.
      const otherOwnsKey = (k: string): boolean =>
        otherEntries.some((a) => (a.region.keyPaths ?? []).some((o) => atOrUnder(o)(k) || atOrUnder(k)(o)));
      const equalOnDisk = (k: string): boolean => objectHolds(before, wholeJson, [k]) && objectHolds(wholeJson, before, [k]);
      const untouched = userPaths.filter((k) => !touched(k));
      const adoptedKeys = payload.adopt ? untouched.filter((k) => equalOnDisk(k) && !otherOwnsKey(k)) : [];
      owned.push(...adoptedKeys);
      const foundPaths = untouched.filter((k) => !adoptedKeys.includes(k));
      const putBack = userPaths.filter((k) => touched(k));
      const underUser = (key: string): boolean => userPaths.some((k) => atOrUnder(k)(key));
      const addedKeys = r.addedKeys.filter((k) => !underUser(k));
      const replacedKeys = r.replacedKeys.filter((k) => !underUser(k));
      if (putBack.length > 0) {
        const mergedObj = parseConfig(pa.format, r.merged) ?? {};
        // The value is written as parsed, never cloned: structuredClone turns
        // smol-toml's TomlDate into a plain Date, which writes a different value.
        for (const k of putBack) setPath(mergedObj, k, valueAtPath(before, k));
        merged = serializeConfig(pa.format, mergedObj);
      }
      // Elements, after the whole-value merge: each element path the payload
      // carries is merged, and each one the prior record owns that the
      // payload no longer carries is released (desired []). A record from
      // before element ownership that owned the leaf whole is converted first.
      const priorElements = priorArt?.region.elements ?? [];
      const releasing = priorElements.filter((e) => !elementPaths.includes(e.path));
      const ownedElements: OwnedElements[] = [];
      let createdParents = [...(priorArt?.region.createdParents ?? [])];
      let elementsAdded = 0;
      let elementsRemoved = 0;
      let elementsChanged = false;
      const adoptedElements: { path: string; values: unknown[] }[] = [];
      const elNotes: string[] = []; // pushed after the merge note
      if (elementPaths.length > 0 || releasing.length > 0 || createdParents.length > 0) {
        const converted = new Map<string, OwnedElements>();
        for (const k of (priorArt?.region.keyPaths ?? []).filter((k) => elementPaths.includes(k))) {
          const c = elementsFromWholeLeaf(k, valueAtPath(priorRecorded ?? {}, k), valueAtPath(before, k));
          if (!c) continue;
          converted.set(k, c);
          if (priorArt?.created) createdParents = unionParents(createdParents, parentsOf(k));
        }
        const obj = parseConfig(pa.format, merged) ?? {};
        const snapshot = JSON.stringify(obj);
        for (const ep of elementPaths) {
          const dv = valueAtPath(pa.json ?? {}, ep);
          const desired = Array.isArray(dv) ? dv : [];
          // adopt takes a rule already in the list unless another install at
          // this root owns it there (rule (a)).
          const elsewhere = otherEntries.flatMap((a) =>
            (a.region.elements ?? []).filter((e) => e.path === ep).flatMap((e) => e.values),
          );
          const m = mergeElements(obj, ep, desired, priorElements.find((e) => e.path === ep) ?? converted.get(ep), {
            adopt: payload.adopt === true,
            ownedElsewhere: elsewhere,
          });
          if (m.owned) ownedElements.push(m.owned);
          if (m.adopted.length > 0) adoptedElements.push({ path: ep, values: m.adopted });
          createdParents = unionParents(createdParents, m.createdParents);
          elementsAdded += m.added.length;
          elementsRemoved += m.dropped.length;
          const o: ElementOutcome = {
            file: pa.path,
            path: ep,
            added: m.added,
            dropped: m.dropped,
            found: m.found,
            userRemoved: m.userRemoved,
            collision: m.collision,
          };
          elementOutcomes.push(o);
          elNotes.push(...elementNotes(pa.path, o, new Set(desired.map((v) => JSON.stringify(v))).size));
        }
        for (const e of releasing) {
          const m = mergeElements(obj, e.path, [], e);
          elementsRemoved += m.dropped.length;
          const o: ElementOutcome = {
            file: pa.path,
            path: e.path,
            added: [],
            dropped: m.dropped,
            found: [],
            userRemoved: [],
            collision: false,
          };
          elementOutcomes.push(o);
          elNotes.push(...elementNotes(pa.path, o, 0));
        }
        // Once per artifact, after every element path: created parents that
        // end empty go.
        createdParents = pruneCreatedParents(obj, createdParents).kept;
        // A deleted empty array or parent changes the file with no value
        // counted, so the change itself is compared too.
        elementsChanged = JSON.stringify(obj) !== snapshot;
        if (elementsChanged) merged = serializeConfig(pa.format, obj);
      }
      // "Nothing changed" comes from the merge outcome, never from comparing
      // serializations (smol-toml writes sub-tables after plain values, so key
      // order alone would read as a change). With nothing added or repaired, the
      // existing bytes stay, formatting and TOML comments included. That covers
      // a file where every desired path was found or put back, and an array
      // where every element was found or declined.
      // A file holding nothing yet, whose every key another install owns,
      // stays as it is too (rule (a) above: nothing is written for them).
      if (
        (existing.trim() !== "" || ownedElsewhere.length > 0) &&
        addedKeys.length === 0 &&
        replacedKeys.length === 0 &&
        !elementsChanged
      ) {
        merged = existing;
      }
      // The pending entry's addedKeys stay key paths; the elements this write
      // adds go in addedElements, so the resolver confirms both.
      writeKeys = [...addedKeys, ...replacedKeys];
      writeElements = elementOutcomes
        .filter((o) => o.file === pa.path && o.added.length > 0)
        .map((o) => ({ path: o.path, values: [...o.added] }));
      const carriedOwned = carried.filter((k) => owned.includes(k));
      // Counted over the new paths only, so the note never prints a negative.
      const disownedCount = newPaths.length - ownedAfterCollisions(newPaths, r.collisions).length;
      // adopt: a file that holds nothing but this entry's content after the
      // run (the keys and elements it adopted, and those it added or owned
      // already) is conduct's to delete once uninstall empties it (created),
      // as is a file the prior entry already says conduct created. Its owned
      // arrays and their parents are then conduct's too, so no
      // {"permissions": {}} husk stays. Any other file adopted into is not
      // created.
      const adoptedCount = adoptedKeys.length + adoptedElements.reduce((n, e) => n + e.values.length, 0);
      if (adoptedCount > 0) {
        const rest = parseConfig(pa.format, merged) ?? {};
        for (const k of owned) deletePath(rest, k.split("."));
        for (const e of ownedElements) {
          const arr = valueAtPath(rest, e.path);
          if (!Array.isArray(arr)) continue;
          const left = arr.filter((x) => !e.values.some((v) => JSON.stringify(v) === JSON.stringify(x)));
          if (left.length === 0) deletePath(rest, e.path.split("."));
          else setPath(rest, e.path, left);
        }
        const onlyOwn = Object.keys(rest).length === 0;
        if (onlyOwn) {
          for (const o of ownedElements) {
            if (o.values.length === 0) continue;
            o.createdArray = true;
            createdParents = unionParents(createdParents, parentsOf(o.path));
          }
        }
        createdNow = priorArt?.created === true || onlyOwn;
        origin = "adopted";
        adoptedWhat = `${adoptedCount} key(s)`;
      }
      // The object the whole-value merge merged in: the element paths are out.
      const recordedJson = structuredClone(wholeJson) as Json;
      for (const k of carriedOwned) setPath(recordedJson, k, structuredClone(valueAtPath(priorRecorded!, k)));
      region = {
        format: pa.format,
        keyPaths: owned,
        recordedJson,
        ...(foundPaths.length + ownedElsewhere.length > 0 ? { foundKeyPaths: [...foundPaths, ...ownedElsewhere] } : {}),
        ...(ownedElements.length > 0 ? { elements: ownedElements } : {}),
        ...(createdParents.length > 0 ? { createdParents } : {}),
        hash: hashCanonical(JSON.stringify(pa.json ?? {})),
      };
      // An entry that owns nothing and relies on found keys is found; one that
      // owns some keys or elements is conduct's write, with its found keys listed.
      // An entry this run adopted into is "adopted" (set above).
      if (origin !== "adopted") {
        origin =
          owned.length === 0 && !ownedElements.some(ownsElement) && foundPaths.length + ownedElsewhere.length > 0
            ? "found"
            : "written";
      }
      // Found paths, and put-back paths with no collision, count as already in
      // place; a put-back path with a collision counts as collided.
      const inPlace = foundPaths.length + putBack.filter((k) => ownedAfterCollisions([k], r.collisions).length === 1).length;
      // Elements added count as added, and elements removed as repaired.
      const repairedCount = replacedKeys.length + elementsRemoved;
      const repaired = repairedCount ? `, repaired ${repairedCount} owned` : "";
      const disowned = disownedCount ? `, ${disownedCount} collided key(s) stay the user's` : "";
      const already = inPlace ? `, ${inPlace} key(s) already in place stay the user's` : "";
      notes.push(
        `${cs}: merged ${addedKeys.length + elementsAdded} ${pa.format} key(s)${repaired}${disowned}${already} into ${pa.path}`,
      );
      notes.push(...elNotes);
      if (adoptedWhat) notes.push(adoptedNote(pa.path, adoptedWhat));
      if (carriedOwned.length > 0) {
        notes.push(
          `carried ${carriedOwned.length} owned key(s) no longer shipped in ${pa.path}; uninstall still removes them: ${carriedOwned.slice(0, 3).join(", ")}`,
        );
      }
      if (priorArt && !priorArt.region.recordedJson && r.collisions.length) {
        notes.push(
          `${pa.path}: the prior install predates recorded values; differing key(s) left as-is (${r.collisions.slice(0, 3).join(", ")}); uninstall + install to repair`,
        );
      }
    } else {
      notes.push(`skipped ${pa.path}: unknown format ${pa.format}`);
      continue;
    }

    const entry: Artifact = {
      path: pa.path,
      format: pa.format,
      sha256: hashCanonical(merged),
      region,
      writtenAndVerified: true,
      // created carries forward across updates: what matters is whether the FIRST
      // install found a file here, not whether this re-install did. A seed laid
      // over an absent file is conduct's, whatever a prior entry said. An
      // adopted file is created when it held nothing but the adopted content.
      created: createdNow ?? prior?.artifacts.find((x) => x.path === pa.path)?.created ?? !existedBefore,
      ...(pa.seed && pa.format === "markdown" ? { seed: true } : {}),
      // An adopted entry stays "adopted" on every later update that still owns
      // its content (this run's own write keeps the origin it came with).
      origin:
        origin === "written" && prior?.artifacts.find((x) => x.path === pa.path)?.origin === "adopted"
          ? "adopted"
          : origin,
    };
    // An update with nothing new leaves the file alone: no rewrite, so its
    // modified time stays and a symlink at the path is not replaced. Such a
    // write takes no pending entry.
    // (A file that is absent and stays empty, every key of it found, is not
    // created.)
    if (merged === existing && (existedBefore || merged === "")) {
      upsertArtifact(rec, entry);
      upsertInstall(state, rec);
      writeState(state, statePath); // ledger after each artifact (crash-safe)
      continue;
    }
    const content = merged;
    ledgeredWrite(
      state,
      rec,
      statePath,
      {
        path: pa.path,
        kind: "write",
        preSha: existedBefore ? sha256(existing) : null,
        postSha: sha256(content),
        artifact: entry,
        ...(writeKeys ? { addedKeys: writeKeys } : {}),
        ...(writeElements && writeElements.length > 0 ? { addedElements: writeElements } : {}),
      },
      () => {
        writeAtomic(pa.path, content);
        const verify = readFileOr(pa.path, "");
        return {
          sha256: hashCanonical(verify),
          writtenAndVerified: hashCanonical(verify) === hashCanonical(content),
        };
      },
      hooks,
    );
  }
  for (const [owner, files] of ownedFound) {
    notes.push(
      `found: ${files.length} file(s) already hold conduct's text, owned by the ${owner} install (${files.slice(0, 3).join(", ")}); ` +
        `this install relies on it, and its uninstall leaves it`,
    );
  }
  if (foundFiles.length > 0) {
    notes.push(
      `found: ${foundFiles.length} file(s) already hold conduct's text (${foundFiles.slice(0, 3).join(", ")}); ` +
        `they stay yours, and uninstall leaves them. If an earlier conduct install wrote them and its install ` +
        `state was lost, run install with "adopt": true`,
    );
  }
  if (copyFiles.length > 0) {
    // No "adopt" here: adopt takes only content equal to the current payload.
    notes.push(
      `found: ${copyFiles.length} file(s) hold your copy of conduct's earlier text (${copyFiles.slice(0, 3).join(", ")}); ` +
        `it stays yours, and conduct added its current text beside it. Delete your copy if you no longer want it.`,
    );
  }

  // The release pass: a config file that left the payload releases every
  // element path its prior entry owns (conduct's rules come out, declined
  // empties), then its created parents that end empty go. After every
  // artifact, before the removal step. Key paths in the file are untouched:
  // update stays add-only for keys. A file conduct created that ends empty is
  // deleted, as the removal step deletes one.
  const inPayload = new Set(payload.artifacts.map((a) => a.path));
  for (const priorArt of prior?.artifacts ?? []) {
    if (inPayload.has(priorArt.path) || (priorArt.format !== "json" && priorArt.format !== "toml")) continue;
    const entry = rec.artifacts.find((a) => a.path === priorArt.path);
    if (!entry) continue;
    const owned = entry.region.elements ?? [];
    const parents = entry.region.createdParents ?? [];
    if (owned.length === 0 && parents.length === 0) continue;
    const before = readFileOr(entry.path, "");
    const obj = parseConfig(entry.format, before);
    if (!obj) {
      // Unparseable: the file and its entry stay exactly as they are.
      notes.push(`conflict: ${entry.path} could not be parsed; conduct's rules there were not removed`);
      continue;
    }
    const snapshot = JSON.stringify(obj);
    for (const e of owned) {
      const m = mergeElements(obj, e.path, [], e);
      const o: ElementOutcome = {
        file: entry.path,
        path: e.path,
        added: [],
        dropped: m.dropped,
        found: [],
        userRemoved: [],
        collision: false,
      };
      elementOutcomes.push(o);
      notes.push(...elementNotes(entry.path, o, 0));
    }
    const kept = pruneCreatedParents(obj, parents).kept;
    // The entry after the release. Never mutate an object the prior record
    // shares, and never change the record before the file write lands.
    const next: Artifact = { ...entry, region: { ...entry.region } };
    delete next.region.elements;
    if (kept.length > 0) next.region.createdParents = kept;
    else delete next.region.createdParents;
    const out = serializeConfig(entry.format, obj);
    if (JSON.stringify(obj) === snapshot || !existsSync(entry.path)) {
      upsertArtifact(rec, next);
      upsertInstall(state, rec);
      writeState(state, statePath);
    } else if (entry.created && contentEmpty(entry.format, out)) {
      ledgeredWrite(
        state,
        rec,
        statePath,
        { path: entry.path, kind: "remove", preSha: sha256(before), postSha: null },
        () => {
          rmSync(entry.path);
          pruneEmptyDirs(dirname(entry.path), payload.root);
        },
        hooks,
      );
    } else {
      ledgeredWrite(
        state,
        rec,
        statePath,
        {
          path: entry.path,
          kind: "write",
          preSha: sha256(before),
          postSha: sha256(out),
          artifact: { ...next, sha256: hashCanonical(out) },
        },
        () => {
          writeAtomic(entry.path, out);
          return { sha256: hashCanonical(readFileOr(entry.path, "")) };
        },
        hooks,
      );
    }
  }

  // The removal step (removeOwned): after every artifact, before the commit
  // point. Apart from it, an update stays add-only.
  const removed: NonNullable<OpResult["removed"]> = [];
  for (const ro of payload.removeOwned ?? []) {
    const priorArt = prior?.artifacts.find((a) => a.path === ro.path);
    const entry = rec.artifacts.find((a) => a.path === ro.path);
    if (!priorArt || !entry || (entry.format !== "json" && entry.format !== "toml")) continue;
    const before = readFileOr(ro.path, "");
    const base = parseConfig(entry.format, before);
    if (!base) {
      // Unparseable: the file and its entry stay exactly as they are.
      for (const key of ro.keyPaths) removed.push({ path: ro.path, key, outcome: "unparseable" });
      continue;
    }
    const priorRecorded = priorArt.region.recordedJson;
    // The entry after the removal. Never mutate an object the prior record (or
    // the seeded copy) shares, and never change the record before the file
    // write lands: the ledgered write records it.
    const next: Artifact = {
      ...entry,
      region: {
        ...entry.region,
        recordedJson: entry.region.recordedJson ? structuredClone(entry.region.recordedJson) : undefined,
      },
    };
    let changed = false;
    // Only a key the prior record owns can be removed. recordedJson holds found
    // keys too, so an equal value alone never proves conduct wrote it.
    const priorOwned = new Set(priorArt.region.keyPaths ?? []);
    for (const key of ro.keyPaths) {
      const onDisk = valueAtPath(base, key);
      let outcome: RemovalOutcome;
      if (onDisk === undefined) {
        outcome = "absent";
      } else if (!priorOwned.has(key)) {
        outcome = "found"; // the user's before the install: it stays
      } else if (priorRecorded && JSON.stringify(onDisk) === JSON.stringify(valueAtPath(priorRecorded, key))) {
        deletePath(base, key.split("."));
        changed = true;
        outcome = "removed";
      } else {
        outcome = "left"; // the user changed it: it stays, and is not ours
      }
      next.region.keyPaths = (next.region.keyPaths ?? []).filter((k) => k !== key);
      // A blocked server's entry is not one this install relies on any more,
      // so a found key leaves foundKeyPaths too.
      const found = (next.region.foundKeyPaths ?? []).filter((k) => k !== key);
      if (found.length > 0) next.region.foundKeyPaths = found;
      else delete next.region.foundKeyPaths;
      if (next.region.recordedJson) deletePath(next.region.recordedJson, key.split("."));
      removed.push({ path: ro.path, key, outcome });
    }
    const merged = changed ? serializeConfig(entry.format, base) : before;
    if (!changed || merged === before) {
      upsertArtifact(rec, next);
      upsertInstall(state, rec);
      writeState(state, statePath); // ledger after each removal (crash-safe)
    } else if (entry.created && contentEmpty(entry.format, merged)) {
      // Rewriting re-serializes the file (TOML comments are lost, as at
      // uninstall). A created file the removal empties goes, as at uninstall.
      ledgeredWrite(
        state,
        rec,
        statePath,
        { path: ro.path, kind: "remove", preSha: sha256(before), postSha: null },
        () => {
          rmSync(ro.path);
          pruneEmptyDirs(dirname(ro.path), payload.root);
        },
        hooks,
      );
    } else {
      ledgeredWrite(
        state,
        rec,
        statePath,
        {
          path: ro.path,
          kind: "write",
          preSha: sha256(before),
          postSha: sha256(merged),
          artifact: { ...next, sha256: hashCanonical(merged) },
        },
        () => {
          writeAtomic(ro.path, merged);
          return { sha256: hashCanonical(readFileOr(ro.path, "")) };
        },
        hooks,
      );
    }
  }

  rec.commitPoint = true;
  upsertInstall(state, rec);
  writeState(state, statePath); // the COMMIT POINT (last write)
  return {
    record: rec,
    conflicts,
    collisions,
    notes,
    ...(payload.removeOwned ? { removed } : {}),
    ...(elementOutcomes.length > 0 ? { elements: elementOutcomes } : {}),
  };
}

export interface UninstallOptions {
  // Paths under the install root that must never be deleted (recall, beads,
  // sessions). conduct-platform only removes its own regions/keys, so whole-file
  // user data is preserved by construction; this is a defensive backstop.
  preserve?: string[];
  backupDir?: string;
}

// Is the post-removal content an empty husk? Whitespace-only always is; a JSON
// file whose object has no keys left ("{}") counts too.
function contentEmpty(format: ArtifactFormat, s: string): boolean {
  if (s.trim() === "") return true;
  if (format === "json") {
    try {
      const o: unknown = JSON.parse(s);
      return !!o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).length === 0;
    } catch {
      return false;
    }
  }
  return false;
}

// After deleting a created file, fold up any directories that emptied with it,
// stopping at (and never removing) the install root.
function pruneEmptyDirs(start: string, stopRoot: string): void {
  let dir = start;
  for (;;) {
    const rel = relative(stopRoot, dir);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return;
    try {
      if (readdirSync(dir).length > 0) return;
      rmdirSync(dir);
    } catch {
      return;
    }
    dir = dirname(dir);
  }
}

// ---------- Shared files: the hand-over at uninstall ----------
//
// Two installs in one folder share AGENTS.md and the memory files: one owns
// each region, and the others rely on it (found). When the owner uninstalls,
// an install that relies on its content takes it over in place, with the
// owner's separator and created, so the last install that uses shared content
// is the one whose uninstall removes it.

type HandOver = { harness: string; artifact: Artifact };

function handedNote(path: string, harness: string): string {
  return `handed ${path} to the ${harness} install, which uses the same content; its uninstall removes it`;
}

// Another install also owns this entry's content (two records from before the
// one-owner rules): the entry leaves, and the content stays for that install.
function alsoOwnsNote(path: string, harness: string): string {
  return `left ${path}: the ${harness} install also owns this content; its uninstall removes it`;
}

// When an entry that created its file leaves to a co-owner that did not, the
// co-owner takes `created`, so its uninstall removes the file it ends with.
function createdTo(a: Artifact, co: HandOver): HandOver[] {
  return a.created === true && co.artifact.created !== true
    ? [{ harness: co.harness, artifact: { ...co.artifact, created: true } }]
    : [];
}

// This entry leaves the record and each receiver's converted entry replaces
// its own, in memory; the caller writes the state once for all of it.
function handOver(state: InstallState, root: string, rec: InstallRecord, a: Artifact, others: HandOver[]): void {
  rec.artifacts = rec.artifacts.filter((x) => x.path !== a.path);
  for (const o of others) {
    const inst = findInstall(state, root, o.harness);
    if (inst) upsertArtifact(inst, o.artifact);
  }
  upsertInstall(state, rec);
}

// The receiver's entry once it owns `text`: written, with the giver's
// separator and created (absent when the giver's record predates them).
function asOwner(entry: Artifact, giver: Artifact, region: Artifact["region"], fileText: string): Artifact {
  const out: Artifact = { ...entry, sha256: hashCanonical(fileText), region, origin: "written" };
  if (giver.created === undefined) delete out.created;
  else out.created = giver.created;
  return out;
}

// The install that relies on this markdown entry's text: first one whose
// found text equals it, else first one whose found text it contains (rule
// (c)'s inverse), each in state order. Only while the text is in the file.
function markdownReceiver(
  state: InstallState,
  root: string,
  harness: string,
  a: Artifact,
  existing: string,
): { harness: string; text: string; converted: (fileText: string) => Artifact } | undefined {
  const own = a.region.recordedText ?? "";
  if (own === "" || !existing.includes(own)) return undefined;
  const relying: Array<{ harness: string; entry: Artifact; text: string }> = [];
  for (const i of state.installs) {
    if (!sameRoot(i.root, root) || i.harness === harness) continue;
    const e = i.artifacts.find((x) => samePath(x.path, a.path));
    const t = e && isFound(e) ? e.region.foundText ?? "" : "";
    if (e && t !== "" && own.includes(t)) relying.push({ harness: i.harness, entry: e, text: t });
  }
  const pick = relying.find((x) => x.text === own) ?? relying[0];
  if (!pick) return undefined;
  return {
    harness: pick.harness,
    text: pick.text,
    converted: (fileText) =>
      asOwner(
        pick.entry,
        a,
        {
          format: "markdown",
          recordedText: pick.text,
          ...(a.region.separator !== undefined ? { separator: a.region.separator } : {}),
          hash: pick.text === own ? a.region.hash : pick.entry.region.hash,
        },
        fileText,
      ),
  };
}

// Per owned key, the first install in state order that relies on it (found,
// with an equal value in both records' recordedJson). One converted entry per
// receiving install, owning the keys it takes.
function configReceivers(
  state: InstallState,
  root: string,
  harness: string,
  a: Artifact,
  owned: string[],
): Array<{ harness: string; keys: string[]; converted: Artifact }> {
  const ours = a.region.recordedJson;
  if (!ours) return [];
  const byHarness = new Map<string, { entry: Artifact; keys: string[] }>();
  for (const k of owned) {
    for (const i of state.installs) {
      if (!sameRoot(i.root, root) || i.harness === harness) continue;
      const e = i.artifacts.find((x) => samePath(x.path, a.path));
      const theirs = e?.region.recordedJson;
      if (!e || !theirs || !(e.region.foundKeyPaths ?? []).includes(k)) continue;
      if (!objectHolds(theirs, ours, [k]) || !objectHolds(ours, theirs, [k])) continue;
      const got = byHarness.get(i.harness) ?? { entry: e, keys: [] };
      got.keys.push(k);
      byHarness.set(i.harness, got);
      break;
    }
  }
  return [...byHarness].map(([h, { entry, keys }]) => {
    const found = (entry.region.foundKeyPaths ?? []).filter((k) => !keys.includes(k));
    const region: Artifact["region"] = { ...entry.region, keyPaths: [...(entry.region.keyPaths ?? []), ...keys] };
    if (found.length > 0) region.foundKeyPaths = found;
    else delete region.foundKeyPaths;
    const converted = asOwner(entry, a, region, "");
    converted.sha256 = entry.sha256;
    return { harness: h, keys, converted };
  });
}

// ---------- Doctor: the content an install relies on ----------

export interface ReliedOnCheck {
  applies: boolean; // the record holds found content (markdown text or config keys)
  pass: boolean;
  detail: string;
  notes: string[];
}

// Doctor's relied-on-content-present check (doctor only, never the install
// gate). Each found entry whose file no longer holds its found text, or whose
// found keys no longer hold their recorded values, is judged:
//   - another install owns content there: it passes, with a note. "Waiting"
//     when this install waited for that owner (rule (b)) and the owner still
//     holds the text it waited on; otherwise the note covers both a version
//     difference and an edit.
//   - no install owns it: it fails, and an update writes it (fresh insert).
export function reliedOnCheck(state: InstallState, rec: InstallRecord): ReliedOnCheck {
  const notes: string[] = [];
  const missing: string[] = [];
  let applies = false;
  const ownerNote = (path: string, harness: string): string =>
    `${path}: the ${harness} install owns conduct's text here, and it is not the text this install expects: ` +
    `one of the two installs is on another version, or the text was edited. Run update for both installs; ` +
    `an edit then shows up as a conflict in that install's update.`;
  for (const a of rec.artifacts) {
    if (a.format === "markdown") {
      const text = isFound(a) ? a.region.foundText ?? "" : "";
      if (text === "") continue;
      applies = true;
      if (readFileOr(a.path, "").includes(text)) continue;
      const owners = ownersAt(state, rec.root, rec.harness, a.path);
      if (owners.length === 0) {
        missing.push(a.path);
        continue;
      }
      const waitedOn = a.region.waitingOn
        ? owners.find((o) => hashCanonical(o.artifact.region.recordedText ?? "") === a.region.waitingOn)
        : undefined;
      notes.push(
        waitedOn ? `${a.path}: waiting for the ${waitedOn.harness} install to update` : ownerNote(a.path, owners[0]!.harness),
      );
    } else if (a.format === "json" || a.format === "toml") {
      const keys = a.region.foundKeyPaths ?? [];
      if (keys.length === 0) continue;
      applies = true;
      const obj = parseConfig(a.format, readFileOr(a.path, "")) ?? {};
      const recorded = a.region.recordedJson;
      const gone = keys.filter((k) => !recorded || !objectHolds(obj, recorded, [k]));
      if (gone.length === 0) continue;
      const owners = ownersAt(state, rec.root, rec.harness, a.path);
      const ownerOf = (k: string) => owners.find((o) => (o.artifact.region.keyPaths ?? []).includes(k));
      if (gone.every((k) => ownerOf(k))) notes.push(ownerNote(a.path, ownerOf(gone[0]!)!.harness));
      else missing.push(a.path);
    }
  }
  return {
    applies,
    pass: missing.length === 0,
    detail:
      missing.length === 0
        ? "every file holds the content this install relies on, or another install owns it"
        : `relied-on content missing: ${missing.join(", ")}; run update to write it`,
    notes,
  };
}

export function uninstall(
  root: string,
  harness: string,
  opts: UninstallOptions = {},
  statePath?: string,
  hooks?: LifecycleTestHooks,
): OpResult {
  const { state, corrupt } = readState(statePath);
  if (corrupt) {
    return { conflicts: [], collisions: [], notes: [], refused: corruptStateMessage(statePath) };
  }
  const rec = findInstall(state, root, harness);
  const conflicts: string[] = [];
  const collisions: string[] = [];
  const notes: string[] = [];
  if (!rec) {
    notes.push("nothing to uninstall (no install record)");
    return { conflicts, collisions, notes };
  }
  // A write a crashed run left pending is resolved before anything else. The
  // first state write marks the uninstall as under way: per-artifact writes
  // leave a shorter record that looks healthy, so the flag is what tells an
  // interrupted uninstall apart. It is cleared when this pass finishes (the
  // record is removed, or retained over conflicts).
  if (rec.pendingWrites?.length) resolvePendingWrites(state, rec);
  rec.uninstalling = true;
  upsertInstall(state, rec);
  writeState(state, statePath);

  const preserve = new Set(opts.preserve ?? []);
  // Entries that could NOT be removed stay in a retained record (with an
  // uninstall-direction standingConflict), so a repaired retry can finish and
  // no owned key is ever stranded untracked. Each removed entry leaves the
  // record with its own state write; the rest drop at the end.
  const retained: Artifact[] = [];
  const keepRetained = (a: Artifact): void => {
    const flagged: Artifact = { ...a, region: { ...a.region }, standingConflict: "uninstall" };
    retained.push(flagged);
    rec.artifacts = rec.artifacts.map((x) => (x.path === a.path ? flagged : x));
  };
  let backedUp = 0;
  let backupFailed = false;
  for (const a of [...rec.artifacts]) {
    if (preserve.has(a.path)) {
      notes.push(`preserved (never delete): ${a.path}`);
      continue;
    }
    const existing = readFileOr(a.path, "");
    if (existing === "") {
      // An empty file conduct created is deleted, as the husk a removal leaves
      // is. Any other empty file, or a missing one, holds nothing of ours:
      // removing a region from it would only read as a conflict.
      if (a.created && existsSync(a.path)) {
        ledgeredWrite(
          state,
          rec,
          statePath,
          { path: a.path, kind: "remove", preSha: sha256(existing), postSha: null },
          () => {
            rmSync(a.path);
            pruneEmptyDirs(dirname(a.path), root);
          },
          hooks,
        );
        notes.push(`removed ${a.path} (created by the install, empty after removing our ${a.format === "markdown" ? "region" : "keys"})`);
      } else {
        notes.push(`missing, skipping: ${a.path}`);
      }
      continue;
    }
    if (isFound(a) && !ownsContent(a)) {
      // The file held this content before the install: no write, no backup.
      notes.push(`kept ${a.path}: its content was there before the install`);
      continue;
    }
    // Two installs from before the one-owner rules can both own equal text at
    // one path. When another install at this root owns this entry's text, the
    // entry leaves and nothing is written: the other install keeps owning it
    // (and takes `created`, so the last one out still removes the file).
    if (a.format === "markdown" && !a.seed && !a.kept) {
      const own = a.region.recordedText ?? "";
      const co =
        own !== "" && existing.includes(own)
          ? ownersAt(state, root, harness, a.path).find((o) => (o.artifact.region.recordedText ?? "") === own)
          : undefined;
      if (co) {
        handOver(state, root, rec, a, createdTo(a, co));
        writeState(state, statePath);
        notes.push(alsoOwnsNote(a.path, co.harness));
        continue;
      }
    }
    // The hand-over (shared files): before this install removes text it owns,
    // another install at this root that relies on it (found) takes it over,
    // so the last install that uses shared content is the one that removes it.
    // Equal text stays in place and writes nothing, so it needs no backup.
    const md = a.format === "markdown" && !a.seed && !a.kept ? markdownReceiver(state, root, harness, a, existing) : undefined;
    if (md && md.text === (a.region.recordedText ?? "")) {
      handOver(state, root, rec, a, [{ harness: md.harness, artifact: md.converted(existing) }]);
      writeState(state, statePath);
      notes.push(handedNote(a.path, md.harness));
      continue;
    }
    if (opts.backupDir) {
      // Keyed by the path RELATIVE to the install root, so same-named files in
      // different subdirectories (memory/sessions/x.md, memory/wiki/x.md) never
      // overwrite each other's backup. Lazy: the dir exists only once a file is
      // actually backed up, so a no-op uninstall leaves nothing behind.
      try {
        const rel = relative(root, a.path);
        const dest =
          rel.startsWith("..") || isAbsolute(rel)
            ? join(opts.backupDir, "_outside-root", basename(a.path))
            : join(opts.backupDir, rel);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(a.path, dest);
        backedUp++;
      } catch {
        backupFailed = true; // best-effort: never blocks removal
      }
    }
    // Removal leaves either the user's remaining content, or (for a file our
    // install created) an empty husk. Husks are deleted, not written back, and
    // the directories they emptied are folded up to the root.
    // Each write or delete is ledgered (kind "remove": the entry leaves the
    // record with it); a removal whose bytes equal the file's writes nothing.
    const finish = (merged: string, what: string, others: HandOver[] = []): void => {
      const carry = others.length > 0 ? { others } : {};
      if (a.created && contentEmpty(a.format, merged)) {
        ledgeredWrite(
          state,
          rec,
          statePath,
          { path: a.path, kind: "remove", preSha: sha256(existing), postSha: null, ...carry },
          () => {
            rmSync(a.path);
            pruneEmptyDirs(dirname(a.path), root);
          },
          hooks,
        );
        notes.push(`removed ${a.path} (created by the install, empty after removing our ${what})`);
      } else {
        if (merged !== existing) {
          ledgeredWrite(
            state,
            rec,
            statePath,
            { path: a.path, kind: "remove", preSha: sha256(existing), postSha: sha256(merged), ...carry },
            () => writeAtomic(a.path, merged),
            hooks,
          );
        } else if (others.length > 0) {
          // Nothing came out of the file: the hand-over note (the caller's)
          // is the only note.
          handOver(state, root, rec, a, others);
          writeState(state, statePath);
          return;
        }
        notes.push(`removed our ${what} from ${a.path}`);
      }
    };
    if (a.kept) {
      // The user's own copy of conduct's text: conduct owns none of it.
      notes.push(`owned nothing in ${a.path}; file untouched`);
      continue;
    }
    if (a.format === "markdown" && a.seed) {
      // A seed comes out only while unedited. Edited (by hash, or its region
      // text no longer found) it is the user's: kept, and not a conflict.
      const r = seedUnedited(existing, a)
        ? removeMarkdownRegion(existing, a.region.recordedText ?? "", a.region.separator)
        : undefined;
      if (!r || r.status === "conflict") {
        notes.push(`kept ${a.path} (edited since install)`);
        continue;
      }
      finish(r.merged, "region");
    } else if (a.format === "markdown") {
      if (md) {
        // Containment: another install relies on text inside this install's
        // block. Only this install's part comes out; that text stays in place
        // and is handed over with this block's separator and created.
        const own = a.region.recordedText ?? "";
        const at = existing.indexOf(own);
        const out = existing.slice(0, at) + md.text + existing.slice(at + own.length);
        ledgeredWrite(
          state,
          rec,
          statePath,
          {
            path: a.path,
            kind: "remove",
            preSha: sha256(existing),
            postSha: sha256(out),
            others: [{ harness: md.harness, artifact: md.converted(out) }],
          },
          () => writeAtomic(a.path, out),
          hooks,
        );
        notes.push(handedNote(a.path, md.harness));
        continue;
      }
      const r = removeMarkdownRegion(existing, a.region.recordedText ?? "", a.region.separator);
      if (r.status === "conflict") {
        conflicts.push(a.path);
        notes.push(`conflict: ${a.path} (our region was edited; left in place)`);
        keepRetained(a);
        continue;
      }
      finish(r.merged, "region");
    } else if (a.format === "json" || a.format === "toml") {
      const allOwned = a.region.keyPaths ?? [];
      const elements = a.region.elements ?? [];
      // Owning nothing (every key collided at install, and no element is
      // owned): never rewrite the user's file just to remove nothing;
      // re-serializing clobbers their formatting (and TOML comments).
      if (allOwned.length === 0 && !elements.some(ownsElement)) {
        notes.push(`owned nothing in ${a.path}; file untouched`);
        continue;
      }
      // A record predating recorded values cannot attribute what is ours:
      // deleting owned paths blindly was exactly the delete-user-data bug.
      // Keep, flag, and name the repair path.
      if (allOwned.length > 0 && !a.region.recordedJson) {
        conflicts.push(a.path);
        notes.push(
          `conflict: ${a.path} cannot attribute owned values (record predates recorded values); run update first, then uninstall`,
        );
        keepRetained(a);
        continue;
      }
      // Two installs from before the one-owner rules, per key (the markdown
      // rule above): a key another install at this root owns with an equal
      // recorded value stays in the file for that install, and leaves this
      // entry; only the rest are this uninstall's to remove.
      const ours = a.region.recordedJson ?? {};
      const coOwners = ownersAt(state, root, harness, a.path);
      const coOwnerOf = (k: string): HandOver | undefined =>
        coOwners.find(
          (o) =>
            (o.artifact.region.keyPaths ?? []).includes(k) &&
            !!o.artifact.region.recordedJson &&
            objectHolds(o.artifact.region.recordedJson, ours, [k]) &&
            objectHolds(ours, o.artifact.region.recordedJson, [k]),
        );
      const coOwned = allOwned.filter((k) => coOwnerOf(k) !== undefined);
      const owned = allOwned.filter((k) => !coOwned.includes(k));
      const firstCo = coOwned.length > 0 ? coOwnerOf(coOwned[0]!) : undefined;
      const left = [...new Set(coOwned.map((k) => coOwnerOf(k)!.harness))].map((h) => alsoOwnsNote(a.path, h));
      if (firstCo && owned.length === 0 && !elements.some(ownsElement)) {
        handOver(state, root, rec, a, createdTo(a, firstCo));
        writeState(state, statePath);
        notes.push(...left);
        continue;
      }
      // Divergence is checked over owned keys only: elements cannot diverge.
      const div =
        a.format === "json"
          ? divergentOwnedPaths(existing, owned, a.region.recordedJson ?? {})
          : divergentOwnedPathsToml(existing, owned, a.region.recordedJson ?? {});
      if (div.status === "parse-conflict") {
        conflicts.push(a.path);
        notes.push(`conflict: ${a.path} (existing content could not be parsed; left untouched)`);
        keepRetained(a);
        continue;
      }
      if (div.divergent.length > 0) {
        conflicts.push(a.path);
        notes.push(
          `conflict: ${a.path} owned key(s) changed since we wrote them (${div.divergent.slice(0, 3).join(", ")}); left in place`,
        );
        keepRetained(a);
        continue;
      }
      // The owned keys and the owned elements come out in one parse and one
      // write. Then each parent conduct created that ends empty goes; a parent
      // the user had is never recorded, so it stays even when empty.
      const base = parseConfig(a.format, existing);
      if (!base) {
        notes.push(`nothing of ours present in ${a.path}; file untouched`);
        continue;
      }
      // The hand-over, per key: a key another install relies on (found, with
      // an equal recorded value) stays in the file and goes to the first such
      // install in state order; only the rest come out.
      const receivers = configReceivers(state, root, harness, a, owned);
      const handedKeys = new Set(receivers.flatMap((x) => x.keys));
      // A receiver takes `created` with its keys; without one, a co-owner does.
      const handedTo: HandOver[] = receivers.map((x) => ({ harness: x.harness, artifact: x.converted }));
      const others: HandOver[] = handedTo.length === 0 && firstCo ? createdTo(a, firstCo) : handedTo;
      const snapshot = JSON.stringify(base);
      for (const k of owned) if (!handedKeys.has(k)) deletePath(base, k.split("."));
      const afterKeys = JSON.stringify(base);
      for (const e of elements) removeElements(base, e);
      pruneCreatedParents(base, a.region.createdParents ?? []);
      const afterAll = JSON.stringify(base);
      const handed = receivers.map((x) => handedNote(a.path, x.harness));
      if (afterAll === snapshot) {
        if (others.length > 0 || left.length > 0) {
          handOver(state, root, rec, a, others);
          writeState(state, statePath);
          notes.push(...handed, ...left);
        } else {
          notes.push(`nothing of ours present in ${a.path}; file untouched`);
        }
        continue;
      }
      const keysOut = afterKeys !== snapshot;
      const rulesOut = afterAll !== afterKeys;
      finish(
        serializeConfig(a.format, base),
        keysOut && rulesOut ? "keys and rules" : rulesOut ? "rules" : "keys",
        others,
      );
      notes.push(...handed, ...left);
    }
  }

  if (opts.backupDir && backedUp > 0) {
    // Restore command passes both paths as argv after --, never spliced into
    // the code string (backslashes in Windows paths survive intact). The
    // launcher warning matters once the hook config lives in settings.json: a
    // restored file may reference a launcher this uninstall removed.
    const restore = `node -e "require('node:fs').cpSync(process.argv[1], process.argv[2], {recursive:true})" -- "${opts.backupDir}" "${root}"`;
    notes.push(`backup: ${backedUp} file(s) saved to ${opts.backupDir}; restore with: ${restore}`);
    notes.push(
      "restore caution: a restored settings file may reference the hook launcher this uninstall removed; re-run install afterward if the hook should live again",
    );
  }
  if (opts.backupDir && backupFailed) {
    notes.push(`backup: one or more files could not be backed up (best-effort; removal proceeded)`);
  }

  if (retained.length > 0) {
    rec.artifacts = retained;
    // The pass finished: the flag marks only an uninstall that did not. The
    // retained entries' uninstall-direction conflicts carry what is left.
    delete rec.uninstalling;
    upsertInstall(state, rec);
    writeState(state, statePath);
    notes.push(
      `uninstall incomplete: ${retained.length} artifact(s) in conflict; record retained so a repaired re-run can finish`,
    );
  } else {
    removeInstall(state, root, harness);
    writeState(state, statePath); // record removed last
  }
  return { conflicts, collisions, notes };
}

// resume and rollback live at the ORCHESTRATE level (runVerb): resume's fast
// path must decide before staging (which only the orchestrator can skip), and
// rollback is uninstall. The lifecycle wrappers that used to sit here were
// unreachable from the CLI and their tested behavior diverged from what ran.
