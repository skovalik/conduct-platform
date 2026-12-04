// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Write-ahead ledger entries. Every lifecycle file write or delete records its
// intent in the install state before the file is touched (ledgeredWrite), so a
// crash between the write and the record leaves a pending write the next run
// resolves against the file as it is then (resolvePendingWrites).

import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { Artifact, InstallRecord, InstallState, PendingWrite } from "./types.ts";
import { sha256, hashCanonical } from "./hash.ts";
import { readState, writeState, findInstall, upsertInstall } from "./install-state.ts";
import { isPlainObject, valueAtPath, type Json } from "./merge/deep-merge.ts";
// A cycle with lifecycle.ts, which imports this module: only function
// declarations cross it, and neither module calls the other at load time.
import { ownersAt, ownsContent } from "./lifecycle.ts";

// Does another install at this root own key `k` of this config entry's file,
// with a recorded value equal to this entry's (both ways)?
function keyOwnedElsewhere(state: InstallState, rec: InstallRecord, art: Artifact, k: string): boolean {
  const ours = art.region.recordedJson;
  if (!ours) return false;
  return ownersAt(state, rec.root, rec.harness, art.path).some(
    (o) =>
      (o.artifact.region.keyPaths ?? []).includes(k) &&
      !!o.artifact.region.recordedJson &&
      objectHolds(o.artifact.region.recordedJson, ours, [k]) &&
      objectHolds(ours, o.artifact.region.recordedJson, [k]),
  );
}

// The one message every verb and doctor uses for a record that holds
// `uninstalling`.
export const UNINSTALL_INTERRUPTED = "an uninstall of this harness was interrupted; re-run uninstall";

// The note for a markdown write the resolver could not confirm. It gives both
// branches: the block is not there (resume inserts it), or it is there with the
// user's edits (keep it, or delete it and resume). The keep value names the
// root-relative path with forward slashes, written as JSON, so it pastes into
// the input as it stands (a raw Windows path would not be valid JSON).
export function unconfirmedNote(path: string, root: string): string {
  const rel = relative(root, path).replace(/\\/g, "/");
  const keepValue = JSON.stringify([rel]);
  return (
    `an interrupted write to ${path} could not be confirmed. If conduct's block is not in the file, ` +
    `run resume to insert it. If the file holds conduct's block with your edits, either keep it as ` +
    `yours: run resume with "keep": ${keepValue}, and conduct owns none of it and adds nothing there; ` +
    `or delete that block and run resume, which writes conduct's block once.`
  );
}

export function keptNote(path: string): string {
  return `you kept your own copy of conduct's text in ${path}; conduct adds nothing there`;
}

// Test seam: called around each lifecycle file write or delete. A hook that
// throws simulates a crash at that point. Production callers never pass it.
export interface LifecycleTestHooks {
  beforeFileWrite?: (path: string) => void;
  afterFileWrite?: (path: string) => void;
}

export interface PendingResolution {
  promoted: string[]; // kind "write" that landed: its entry is now recorded
  dropped: string[]; // never landed, or a state the verb re-judges: the pending write goes
  removed: string[]; // kind "remove" that landed: the entry left the record
  unconfirmed: string[]; // markdown write that could not be confirmed: owns nothing, conflict
}

function upsertEntry(rec: InstallRecord, art: Artifact): void {
  const idx = rec.artifacts.findIndex((a) => a.path === art.path);
  if (idx >= 0) rec.artifacts[idx] = art;
  else rec.artifacts.push(art);
}

// The other installs' entries a landed write carries (PendingWrite.others):
// each replaces that install's entry at its path. An install that has left
// the state since is skipped.
function applyOthers(state: InstallState, root: string, others: PendingWrite["others"]): void {
  for (const o of others ?? []) {
    const inst = findInstall(state, root, o.harness);
    if (inst) upsertEntry(inst, o.artifact);
  }
}

// The file's exact bytes now, as text; null when it does not exist.
function readNow(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function setAt(obj: Json, path: string, value: unknown): void {
  const parts = path.split(".");
  let cur: Json = obj;
  for (const part of parts.slice(0, -1)) {
    const next = isPlainObject(cur[part]) ? (cur[part] as Json) : {};
    cur[part] = next;
    cur = next;
  }
  cur[parts[parts.length - 1]!] = value;
}

// Does the config text hold conduct's value at each key? Equal means a merge of
// that value would add, replace and collide nothing (key order and extra keys
// in the user's entry do not matter), never a serialization comparison.
function configHolds(text: string, format: Artifact["format"], recorded: Json, keys: string[]): boolean {
  let obj: unknown;
  try {
    obj = !text.trim() ? {} : format === "toml" ? parseToml(text) : JSON.parse(text);
  } catch {
    return false;
  }
  return isPlainObject(obj) && objectHolds(obj, recorded, keys);
}

// The same test on a parsed object: does `obj` hold `recorded`'s value at each
// key (a merge of it would add, replace and collide nothing)? Read-only: it
// never changes either argument. (A merge into `obj` would copy `recorded`'s
// extra keys into it, and callers pass a payload or another install's saved
// record here.)
export function objectHolds(obj: Json, recorded: Json, keys: string[]): boolean {
  for (const k of keys) {
    const want = valueAtPath(recorded, k);
    if (want === undefined) return false;
    const src: Json = {};
    setAt(src, k, want);
    if (!holdsAll(obj, src)) return false;
  }
  return true;
}

// deepMergeRecorded's test with no record, without the merge: every key of
// `source` is in `target`, recursing where both are objects, and every other
// value is equal by JSON.stringify.
function holdsAll(target: Json, source: Json): boolean {
  for (const k of Object.keys(source)) {
    const sv = source[k];
    const tv = target[k];
    if (isPlainObject(sv) && isPlainObject(tv)) {
      if (!holdsAll(tv, sv)) return false;
    } else if (!(k in target) || JSON.stringify(tv) !== JSON.stringify(sv)) {
      return false;
    }
  }
  return true;
}

// Does the config text hold each added element in the array at its path?
// Compared by JSON.stringify, as merge/elements.ts compares elements.
function configHasElements(
  text: string,
  format: Artifact["format"],
  added: NonNullable<PendingWrite["addedElements"]>,
): boolean {
  let obj: unknown;
  try {
    obj = !text.trim() ? {} : format === "toml" ? parseToml(text) : JSON.parse(text);
  } catch {
    return false;
  }
  if (!isPlainObject(obj)) return false;
  for (const { path, values } of added) {
    const arr = valueAtPath(obj, path);
    if (!Array.isArray(arr)) return false;
    const onDisk = arr.map((v) => JSON.stringify(v));
    if (!values.every((v) => onDisk.includes(JSON.stringify(v)))) return false;
  }
  return true;
}

// The record's prior entry for the path still finds its own (non-empty) block
// in the file, and the new block does not contain that old text, so the old
// block's presence means the replace did not land. When the new block contains
// the old text, the old text's presence proves nothing, so this says no.
function replaceNeverLanded(rec: InstallRecord, path: string, text: string, newBlock: string): boolean {
  const old = rec.artifacts.find((a) => a.path === path)?.region.recordedText ?? "";
  return old !== "" && text.includes(old) && !newBlock.includes(old);
}

// Resolve every pending write of `rec` against its file as it is now. The
// state is passed whole for the rules that look at the other installs (the
// one-owner rule, from Task 4 on). Never touches `uninstalling`.
export function resolvePendingWrites(state: InstallState, rec: InstallRecord): PendingResolution {
  const out: PendingResolution = { promoted: [], dropped: [], removed: [], unconfirmed: [] };
  for (const pw of rec.pendingWrites ?? []) {
    const now = readNow(pw.path);
    const nowSha = now === null ? null : sha256(now);
    if (nowSha === pw.preSha) {
      out.dropped.push(pw.path); // the write never landed
      continue;
    }
    if (pw.kind === "remove") {
      if (nowSha === pw.postSha) {
        rec.artifacts = rec.artifacts.filter((a) => a.path !== pw.path);
        applyOthers(state, rec.root, pw.others); // a hand-over's receiver
        out.removed.push(pw.path);
      } else {
        out.dropped.push(pw.path); // the entry stays; the verb judges the file as it is now
      }
      continue;
    }
    const art = pw.artifact;
    if (!art) {
      out.dropped.push(pw.path);
      continue;
    }
    const text = now ?? "";
    let landed = nowSha === pw.postSha;
    if (!landed && now !== null && art.format === "markdown") {
      const block = art.region.recordedText ?? "";
      landed = block !== "" && text.includes(block);
    }
    if (!landed && now !== null && (art.format === "json" || art.format === "toml")) {
      // Landed when the write added something, every added key holds
      // conduct's value, AND every added element is in its array: a user
      // edit elsewhere in the file does not hide a write that landed.
      const keys = pw.addedKeys ?? [];
      const elements = (pw.addedElements ?? []).filter((e) => e.values.length > 0);
      landed =
        (keys.length > 0 || elements.length > 0) &&
        (keys.length === 0 || (!!art.region.recordedJson && configHolds(text, art.format, art.region.recordedJson, keys))) &&
        configHasElements(text, art.format, elements);
    }
    if (landed) {
      // The one-owner rule (a): another install at this root already owns
      // this block, or text that contains it, so the promoted entry relies on
      // that install's text and owns none of it.
      const block = art.format === "markdown" && !art.seed ? art.region.recordedText ?? "" : "";
      const holder =
        block !== "" ? ownersAt(state, rec.root, rec.harness, pw.path).find((o) => (o.artifact.region.recordedText ?? "").includes(block)) : undefined;
      // For config, per key: an owned key another install at this root owns
      // with an equal recorded value moves to foundKeyPaths, as install's own
      // rule (a) for keys records it.
      const ownedElsewhere =
        art.format === "markdown" ? [] : (art.region.keyPaths ?? []).filter((k) => keyOwnedElsewhere(state, rec, art, k));
      if (holder) {
        upsertEntry(rec, {
          ...art,
          region: { format: "markdown", recordedText: "", foundText: block, hash: art.region.hash },
          created: false,
          origin: "found",
        });
      } else if (ownedElsewhere.length > 0) {
        const region: Artifact["region"] = {
          ...art.region,
          keyPaths: (art.region.keyPaths ?? []).filter((k) => !ownedElsewhere.includes(k)),
          foundKeyPaths: [...(art.region.foundKeyPaths ?? []), ...ownedElsewhere],
        };
        const entry: Artifact = { ...art, region };
        if (!ownsContent(entry)) entry.origin = "found";
        upsertEntry(rec, entry);
        applyOthers(state, rec.root, pw.others);
      } else {
        upsertEntry(rec, art);
        applyOthers(state, rec.root, pw.others); // a takeover's former owner
      }
      out.promoted.push(pw.path);
    } else if (art.format !== "markdown") {
      // Not landed: the re-run merges into the file as it is, so a key the
      // user added in the window is theirs.
      out.dropped.push(pw.path);
    } else if (art.seed && pw.preSha !== null) {
      // A seed that was there before the write, whose text is gone: an edited
      // index under the seed rules, the user's, never rewritten, never a
      // conflict. A seed laid over an absent file is not promoted this way: a
      // file there now may be one the user made, so the branches below judge it.
      upsertEntry(rec, art);
      out.promoted.push(pw.path);
    } else if (replaceNeverLanded(rec, pw.path, text, art.region.recordedText ?? "")) {
      // An update's replace that never landed, then a user edit elsewhere in
      // the file: conduct's old block is still there. The prior entry stays
      // exactly as it is (created, separator and all), and the re-run replaces.
      out.dropped.push(pw.path);
    } else {
      // The file changed in the crash window and the block is not in it: a
      // write that never landed then a user edit, or a landed write whose block
      // the user edited. The bytes cannot tell them apart, so the entry owns
      // nothing (as a first-install conflict) and waits for the user.
      upsertEntry(rec, {
        path: pw.path,
        format: "markdown",
        sha256: art.sha256,
        region: { format: "markdown", recordedText: "", hash: hashCanonical("") },
        writtenAndVerified: false,
        created: false,
        standingConflict: "install",
        unconfirmed: true,
      });
      out.unconfirmed.push(pw.path);
    }
  }
  delete rec.pendingWrites;
  return out;
}

// Read, resolve and write the state for one install, before a verb reads its
// prior record. A corrupt state is left alone (the verb's own refusal follows),
// and the state is written only when there was something to resolve. Returns
// the resolution, or undefined when there was nothing to resolve (no state, a
// corrupt state, no record, or no pending write). The caller passes its
// `unconfirmed` paths to the lifecycle install (Payload.unconfirmedNow), which
// would otherwise find nothing pending and insert over them in this same run.
export function resolvePendingInState(
  statePath: string | undefined,
  root: string,
  harness: string,
): PendingResolution | undefined {
  const { state, corrupt } = readState(statePath);
  if (corrupt) return undefined;
  const rec = findInstall(state, root, harness);
  if (!rec || !rec.pendingWrites || rec.pendingWrites.length === 0) return undefined;
  const resolution = resolvePendingWrites(state, rec);
  upsertInstall(state, rec);
  writeState(state, statePath);
  return resolution;
}

// The write rule: every lifecycle file write or delete goes through here, in
// this order.
//   1. intent: append `pending` to the record and write the state;
//   2. write: run `act` (the file write or delete);
//   3. record: record the entry (kind "write") or take it out (kind "remove"),
//      set the other installs' entries `pending.others` carries, drop
//      `pending`, and write the state (one atomic write for all of it).
// A crash after 1 leaves the pending write for the next run to resolve; the
// resolver applies `others` only when the write landed. The
// hashes in `pending` are raw sha256 of the exact bytes, never canonical: a
// whitespace-only difference must not read as "landed". `act` may return
// fields read back after the write (the verified hash) to merge into the entry.
export function ledgeredWrite(
  state: InstallState,
  rec: InstallRecord,
  statePath: string | undefined,
  pending: PendingWrite,
  act: () => Partial<Artifact> | void,
  hooks?: LifecycleTestHooks,
): void {
  (rec.pendingWrites ??= []).push(pending);
  upsertInstall(state, rec);
  writeState(state, statePath);

  hooks?.beforeFileWrite?.(pending.path);
  const readBack = act();
  hooks?.afterFileWrite?.(pending.path);

  if (pending.kind === "remove") {
    rec.artifacts = rec.artifacts.filter((a) => a.path !== pending.path);
  } else if (pending.artifact) {
    upsertEntry(rec, { ...pending.artifact, ...(readBack ?? {}) });
  }
  applyOthers(state, rec.root, pending.others);
  rec.pendingWrites = (rec.pendingWrites ?? []).filter((p) => p !== pending);
  if (rec.pendingWrites.length === 0) delete rec.pendingWrites;
  upsertInstall(state, rec);
  writeState(state, statePath);
}
