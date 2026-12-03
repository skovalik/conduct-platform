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
import { dirname, join, basename, relative, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import type { Scope, ArtifactFormat, Artifact, InstallRecord, InstallProfile } from "./types.ts";
import { hashCanonical } from "./hash.ts";
import {
  readState,
  writeState,
  findInstall,
  upsertInstall,
  removeInstall,
  corruptStateMessage,
} from "./install-state.ts";
import { collisionState } from "./collision.ts";
import { upsertMarkdownRegion, removeMarkdownRegion } from "./merge/markdown.ts";
import { mergeJsonWithRecord, removeJsonKeys, divergentOwnedPaths, type Json } from "./merge/json.ts";
import { mergeTomlWithRecord, removeTomlKeys, divergentOwnedPathsToml } from "./merge/toml.ts";
import { ownedAfterCollisions, valueAtPath, deletePath, isPlainObject } from "./merge/deep-merge.ts";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

export interface PayloadArtifact {
  path: string;
  format: ArtifactFormat;
  markdownRegion?: string; // markdown: the region text to insert or replace
  json?: Json; // json: the object to merge in
  jsonKeyPaths?: string[]; // json: the dotted paths we own (for uninstall)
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
  // Owned keys to take out after every artifact is processed and before the
  // commit point (the enterprise removal for servers the org blocks now). Each
  // key is judged against the PRIOR record's recorded value, whether or not
  // its file is still in the payload. `path` is copied from the prior record.
  removeOwned?: Array<{ path: string; keyPaths: string[] }>;
}

export type RemovalOutcome = "removed" | "absent" | "left" | "unparseable";

export interface OpResult {
  record?: InstallRecord;
  conflicts: string[]; // paths where our region diverged (user edited it)
  collisions: string[]; // json leaf paths where the user's value was preserved
  notes: string[];
  // A refusal: the verb declined to act (corrupt state, disallowed transition)
  // and wrote NOTHING. The orchestrator lifts this into SetupReport.errors so
  // scripted callers see a distinct outcome instead of vacuous success.
  refused?: string;
  // One entry per key listed in payload.removeOwned. The lifecycle adds no
  // notes for these; the caller words them.
  removed?: Array<{ path: string; key: string; outcome: RemovalOutcome }>;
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

// install also serves as update: when a prior record exists, the recorded region
// text drives a replace rather than an insert.
export function install(
  payload: Payload,
  committedAt: string,
  statePath?: string,
): OpResult {
  const { state, corrupt } = readState(statePath);
  if (corrupt) {
    // Acting on the fallback state would misread this update as a first
    // install and permanently overwrite whatever history the file held.
    return { conflicts: [], collisions: [], notes: [], refused: corruptStateMessage(statePath) };
  }
  const prior = findInstall(state, payload.root, payload.harness);
  const conflicts: string[] = [];
  const collisions: string[] = [];
  const notes: string[] = [];

  const rec: InstallRecord = {
    id: prior?.id ?? randomUUID(),
    scope: payload.scope,
    harness: payload.harness,
    root: payload.root,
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
  };
  const acceptedTools = payload.acceptedTools ?? prior?.acceptedTools;
  if (acceptedTools) rec.acceptedTools = [...acceptedTools];
  upsertInstall(state, rec);
  writeState(state, statePath); // open the ledger (commitPoint still false)

  for (const pa of payload.artifacts) {
    const existedBefore = existsSync(pa.path);
    const existing = readFileOr(pa.path, "");
    const cs = collisionState(pa.path, prior);
    let merged: string;
    let region: Artifact["region"];
    // Set for a seed laid over an absent file: conduct created it, whatever a
    // prior entry said, so uninstall can remove it again.
    let createdNow: boolean | undefined;

    if (pa.format === "markdown") {
      const priorArt = prior?.artifacts.find((x) => x.path === pa.path);
      let r: ReturnType<typeof upsertMarkdownRegion> | undefined;
      if (pa.seed) {
        // The seed rules. A seeded file is written once and is the user's as
        // soon as they edit it: never rewritten, never a conflict.
        if (!existedBefore) {
          r = upsertMarkdownRegion("", "", pa.markdownRegion ?? "");
          createdNow = true;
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
              i.root === payload.root &&
              i.harness !== payload.harness &&
              i.artifacts.some((a) => a.path === pa.path && a.created === true),
          );
          let rm =
            recorded === "" || createdElsewhere
              ? undefined
              : removeMarkdownRegion(existing, recorded, priorArt.region.separator);
          if (rm && rm.status === "removed" && contentEmpty("markdown", rm.merged)) rm = undefined;
          if (rm && rm.status === "removed") {
            if (rm.merged !== existing) writeAtomic(pa.path, rm.merged);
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
      notes.push(createdNow ? `seeded ${pa.path}` : `${cs}: ${r.status} markdown region in ${pa.path}`);
    } else if (pa.format === "json" || pa.format === "toml") {
      // The recorded prior object is what lets update REPAIR an owned value we
      // shipped wrong: on-disk == recorded means ours-untouched (replace);
      // anything else is the user's (preserve, report). A prior record without
      // recordedJson cannot attribute values, so it stays add-only and says so.
      const priorArt = prior?.artifacts.find((x) => x.path === pa.path);
      const merge = pa.format === "json" ? mergeJsonWithRecord : mergeTomlWithRecord;
      const r = merge(existing, pa.json ?? {}, priorArt?.region.recordedJson);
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
      const newPaths = pa.jsonKeyPaths ?? [];
      // Carry: an owned key this payload stopped shipping stays owned (so
      // uninstall still removes it) when it is still on disk with the value we
      // recorded. A changed value is the user's; a key listed for removal is
      // the removal step's to decide, never carried.
      const removing = new Set(
        (payload.removeOwned ?? []).filter((ro) => ro.path === pa.path).flatMap((ro) => ro.keyPaths),
      );
      const dropped = (priorArt?.region.keyPaths ?? []).filter(
        (k) => !newPaths.includes(k) && !removing.has(k),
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
      const owned = ownedAfterCollisions([...newPaths, ...carried], r.collisions);
      // Conduct never edits inside an entry it does not own. Each desired path a
      // collision disowned that was on disk before the merge goes back to its
      // value before the merge, so keys the merge added or repaired inside the
      // user's entry never reach the file. The value comes from a fresh parse of
      // the existing text, used only for this.
      const before = parseConfig(pa.format, existing) ?? {};
      const putBack = newPaths.filter((k) => !owned.includes(k) && valueAtPath(before, k) !== undefined);
      const underPutBack = (key: string): boolean =>
        putBack.some((k) => key === k || key.startsWith(k + "."));
      const addedKeys = r.addedKeys.filter((k) => !underPutBack(k));
      const replacedKeys = r.replacedKeys.filter((k) => !underPutBack(k));
      if (putBack.length > 0) {
        const mergedObj = parseConfig(pa.format, r.merged) ?? {};
        // The value is written as parsed, never cloned: structuredClone turns
        // smol-toml's TomlDate into a plain Date, which writes a different value.
        for (const k of putBack) setPath(mergedObj, k, valueAtPath(before, k));
        merged = serializeConfig(pa.format, mergedObj);
      }
      // "Nothing changed" comes from the merge outcome, never from comparing
      // serializations (smol-toml writes sub-tables after plain values, so key
      // order alone would read as a change). With nothing added or repaired, the
      // existing bytes stay, formatting and TOML comments included.
      if (existing.trim() !== "" && addedKeys.length === 0 && replacedKeys.length === 0) merged = existing;
      const carriedOwned = carried.filter((k) => owned.includes(k));
      // Counted over the new paths only, so the note never prints a negative.
      const disownedCount = newPaths.length - ownedAfterCollisions(newPaths, r.collisions).length;
      const recordedJson = structuredClone(pa.json ?? {}) as Json;
      for (const k of carriedOwned) setPath(recordedJson, k, structuredClone(valueAtPath(priorRecorded!, k)));
      region = {
        format: pa.format,
        keyPaths: owned,
        recordedJson,
        hash: hashCanonical(JSON.stringify(pa.json ?? {})),
      };
      const repaired = replacedKeys.length ? `, repaired ${replacedKeys.length} owned` : "";
      const disowned = disownedCount ? `, ${disownedCount} collided key(s) stay the user's` : "";
      notes.push(`${cs}: merged ${addedKeys.length} ${pa.format} key(s)${repaired}${disowned} into ${pa.path}`);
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

    // An update with nothing new leaves the file alone: no rewrite, so its
    // modified time stays and a symlink at the path is not replaced.
    if (!(existedBefore && merged === existing)) writeAtomic(pa.path, merged);
    const verify = readFileOr(pa.path, "");
    const writtenAndVerified = hashCanonical(verify) === hashCanonical(merged);
    upsertArtifact(rec, {
      path: pa.path,
      format: pa.format,
      sha256: hashCanonical(verify),
      region,
      writtenAndVerified,
      // created carries forward across updates: what matters is whether the FIRST
      // install found a file here, not whether this re-install did. A seed laid
      // over an absent file is conduct's, whatever a prior entry said.
      created: createdNow ?? prior?.artifacts.find((x) => x.path === pa.path)?.created ?? !existedBefore,
      ...(pa.seed && pa.format === "markdown" ? { seed: true } : {}),
    });
    upsertInstall(state, rec);
    writeState(state, statePath); // ledger after each artifact (crash-safe)
  }

  // The removal step (removeOwned): after every artifact, before the commit
  // point. Apart from it, an update stays add-only.
  const removed: NonNullable<OpResult["removed"]> = [];
  for (const ro of payload.removeOwned ?? []) {
    const priorArt = prior?.artifacts.find((a) => a.path === ro.path);
    const entry = rec.artifacts.find((a) => a.path === ro.path);
    if (!priorArt || !entry || (entry.format !== "json" && entry.format !== "toml")) continue;
    const base = parseConfig(entry.format, readFileOr(ro.path, ""));
    if (!base) {
      // Unparseable: the file and its entry stay exactly as they are.
      for (const key of ro.keyPaths) removed.push({ path: ro.path, key, outcome: "unparseable" });
      continue;
    }
    const priorRecorded = priorArt.region.recordedJson;
    // Never mutate an object the prior record (or the seeded copy) shares.
    entry.region = {
      ...entry.region,
      recordedJson: entry.region.recordedJson ? structuredClone(entry.region.recordedJson) : undefined,
    };
    let changed = false;
    for (const key of ro.keyPaths) {
      const onDisk = valueAtPath(base, key);
      let outcome: RemovalOutcome;
      if (onDisk === undefined) {
        outcome = "absent";
      } else if (priorRecorded && JSON.stringify(onDisk) === JSON.stringify(valueAtPath(priorRecorded, key))) {
        deletePath(base, key.split("."));
        changed = true;
        outcome = "removed";
      } else {
        outcome = "left"; // the user changed it: it stays, and is not ours
      }
      entry.region.keyPaths = (entry.region.keyPaths ?? []).filter((k) => k !== key);
      if (entry.region.recordedJson) deletePath(entry.region.recordedJson, key.split("."));
      removed.push({ path: ro.path, key, outcome });
    }
    if (changed) {
      // Rewriting re-serializes the file (TOML comments are lost, as at
      // uninstall). A created file the removal empties goes, as at uninstall.
      const merged = serializeConfig(entry.format, base);
      if (entry.created && contentEmpty(entry.format, merged)) {
        rmSync(ro.path);
        pruneEmptyDirs(dirname(ro.path), payload.root);
        rec.artifacts = rec.artifacts.filter((a) => a !== entry);
      } else {
        writeAtomic(ro.path, merged);
        entry.sha256 = hashCanonical(readFileOr(ro.path, ""));
      }
    }
    upsertInstall(state, rec);
    writeState(state, statePath); // ledger after each removal (crash-safe)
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

export function uninstall(
  root: string,
  harness: string,
  opts: UninstallOptions = {},
  statePath?: string,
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

  const preserve = new Set(opts.preserve ?? []);
  // Entries that could NOT be removed stay in a retained record (with an
  // uninstall-direction standingConflict), so a repaired retry can finish and
  // no owned key is ever stranded untracked. Resolved entries drop here.
  const retained: Artifact[] = [];
  let backedUp = 0;
  let backupFailed = false;
  for (const a of rec.artifacts) {
    if (preserve.has(a.path)) {
      notes.push(`preserved (never delete): ${a.path}`);
      continue;
    }
    const existing = readFileOr(a.path, "");
    if (existing === "") {
      notes.push(`missing, skipping: ${a.path}`);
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
    const finish = (merged: string, what: string): void => {
      if (a.created && contentEmpty(a.format, merged)) {
        rmSync(a.path);
        pruneEmptyDirs(dirname(a.path), root);
        notes.push(`removed ${a.path} (created by the install, empty after removing our ${what})`);
      } else {
        writeAtomic(a.path, merged);
        notes.push(`removed our ${what} from ${a.path}`);
      }
    };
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
      const r = removeMarkdownRegion(existing, a.region.recordedText ?? "", a.region.separator);
      if (r.status === "conflict") {
        conflicts.push(a.path);
        notes.push(`conflict: ${a.path} (our region was edited; left in place)`);
        retained.push({ ...a, region: { ...a.region }, standingConflict: "uninstall" });
        continue;
      }
      finish(r.merged, "region");
    } else if (a.format === "json" || a.format === "toml") {
      const owned = a.region.keyPaths ?? [];
      // Owning nothing (every key collided at install): never rewrite the
      // user's file just to remove nothing; re-serializing clobbers their
      // formatting (and TOML comments).
      if (owned.length === 0) {
        notes.push(`owned nothing in ${a.path}; file untouched`);
        continue;
      }
      // A record predating recorded values cannot attribute what is ours:
      // deleting owned paths blindly was exactly the delete-user-data bug.
      // Keep, flag, and name the repair path.
      if (!a.region.recordedJson) {
        conflicts.push(a.path);
        notes.push(
          `conflict: ${a.path} cannot attribute owned values (record predates recorded values); run update first, then uninstall`,
        );
        retained.push({ ...a, region: { ...a.region }, standingConflict: "uninstall" });
        continue;
      }
      const div =
        a.format === "json"
          ? divergentOwnedPaths(existing, owned, a.region.recordedJson)
          : divergentOwnedPathsToml(existing, owned, a.region.recordedJson);
      if (div.status === "parse-conflict") {
        conflicts.push(a.path);
        notes.push(`conflict: ${a.path} (existing content could not be parsed; left untouched)`);
        retained.push({ ...a, region: { ...a.region }, standingConflict: "uninstall" });
        continue;
      }
      if (div.divergent.length > 0) {
        conflicts.push(a.path);
        notes.push(
          `conflict: ${a.path} owned key(s) changed since we wrote them (${div.divergent.slice(0, 3).join(", ")}); left in place`,
        );
        retained.push({ ...a, region: { ...a.region }, standingConflict: "uninstall" });
        continue;
      }
      const rm =
        a.format === "json"
          ? removeJsonKeys(existing, owned)
          : removeTomlKeys(existing, owned);
      if (!rm.changed) {
        notes.push(`nothing of ours present in ${a.path}; file untouched`);
        continue;
      }
      finish(rm.merged, "keys");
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
