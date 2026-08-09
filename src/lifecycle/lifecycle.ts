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
import type { Scope, ArtifactFormat, Artifact, InstallRecord } from "./types.ts";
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
import { ownedAfterCollisions } from "./merge/deep-merge.ts";

export interface PayloadArtifact {
  path: string;
  format: ArtifactFormat;
  markdownRegion?: string; // markdown: the region text to insert or replace
  json?: Json; // json: the object to merge in
  jsonKeyPaths?: string[]; // json: the dotted paths we own (for uninstall)
}

export interface Payload {
  harness: string;
  scope: Scope;
  root: string;
  formatVersion: string;
  tokenMap: Record<string, string>;
  artifacts: PayloadArtifact[];
}

export interface OpResult {
  record?: InstallRecord;
  conflicts: string[]; // paths where our region diverged (user edited it)
  collisions: string[]; // json leaf paths where the user's value was preserved
  notes: string[];
  // A refusal: the verb declined to act (corrupt state, disallowed transition)
  // and wrote NOTHING. The orchestrator lifts this into SetupReport.errors so
  // scripted callers see a distinct outcome instead of vacuous success.
  refused?: string;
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
  };
  upsertInstall(state, rec);
  writeState(state, statePath); // open the ledger (commitPoint still false)

  for (const pa of payload.artifacts) {
    const existedBefore = existsSync(pa.path);
    const existing = readFileOr(pa.path, "");
    const cs = collisionState(pa.path, prior);
    let merged: string;
    let region: Artifact["region"];

    if (pa.format === "markdown") {
      const recordedText = priorRegionText(prior, pa.path);
      const r = upsertMarkdownRegion(existing, recordedText, pa.markdownRegion ?? "");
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
      region = {
        format: "markdown",
        recordedText: (pa.markdownRegion ?? "").trimEnd(),
        hash: hashCanonical(pa.markdownRegion ?? ""),
      };
      notes.push(`${cs}: ${r.status} markdown region in ${pa.path}`);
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
      const owned = ownedAfterCollisions(pa.jsonKeyPaths ?? [], r.collisions);
      const disownedCount = (pa.jsonKeyPaths ?? []).length - owned.length;
      region = {
        format: pa.format,
        keyPaths: owned,
        recordedJson: pa.json ?? {},
        hash: hashCanonical(JSON.stringify(pa.json ?? {})),
      };
      const repaired = r.replacedKeys.length ? `, repaired ${r.replacedKeys.length} owned` : "";
      const disowned = disownedCount ? `, ${disownedCount} collided key(s) stay the user's` : "";
      notes.push(`${cs}: merged ${r.addedKeys.length} ${pa.format} key(s)${repaired}${disowned} into ${pa.path}`);
      if (priorArt && !priorArt.region.recordedJson && r.collisions.length) {
        notes.push(
          `${pa.path}: the prior install predates recorded values; differing key(s) left as-is (${r.collisions.slice(0, 3).join(", ")}); uninstall + install to repair`,
        );
      }
    } else {
      notes.push(`skipped ${pa.path}: unknown format ${pa.format}`);
      continue;
    }

    writeAtomic(pa.path, merged);
    const verify = readFileOr(pa.path, "");
    const writtenAndVerified = hashCanonical(verify) === hashCanonical(merged);
    upsertArtifact(rec, {
      path: pa.path,
      format: pa.format,
      sha256: hashCanonical(verify),
      region,
      writtenAndVerified,
      // created carries forward across updates: what matters is whether the FIRST
      // install found a file here, not whether this re-install did.
      created: prior?.artifacts.find((x) => x.path === pa.path)?.created ?? !existedBefore,
    });
    upsertInstall(state, rec);
    writeState(state, statePath); // ledger after each artifact (crash-safe)
  }

  rec.commitPoint = true;
  upsertInstall(state, rec);
  writeState(state, statePath); // the COMMIT POINT (last write)
  return { record: rec, conflicts, collisions, notes };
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
    if (a.format === "markdown") {
      const r = removeMarkdownRegion(existing, a.region.recordedText ?? "");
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

// Resume a crashed install (commitPoint === false). Re-running install is
// idempotent for already-written regions (recordedText drives an unchanged
// no-op), so it completes the remaining artifacts and flips the commit point.
export function resume(
  payload: Payload,
  committedAt: string,
  statePath?: string,
): OpResult {
  const { state, corrupt } = readState(statePath);
  if (corrupt) {
    // A fingerprint-mismatched state can still PARSE with a stale
    // commitPoint: true; trusting it would answer "already complete" over an
    // unvalidatable record. Refuse before the fast check.
    return { conflicts: [], collisions: [], notes: [], refused: corruptStateMessage(statePath) };
  }
  const rec = findInstall(state, payload.root, payload.harness);
  if (rec && rec.commitPoint) {
    return { record: rec, conflicts: [], collisions: [], notes: ["already complete"] };
  }
  return install(payload, committedAt, statePath);
}

// Roll back a partial (or any) install: remove our content and drop the record.
export function rollback(
  root: string,
  harness: string,
  statePath?: string,
): OpResult {
  return uninstall(root, harness, {}, statePath);
}
