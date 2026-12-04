// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// The out-of-band install-state record: ~/.conduct-platform/install-state.json.
// This is the single source of truth for what conduct-platform installed and
// where. Writes are atomic (temp then rename). A self-fingerprint detects
// corruption or hand-edits; it is NOT a signature (single-user threat model).

import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  renameSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { sha256 } from "./hash.ts";
import type { InstallState, InstallRecord } from "./types.ts";

// 2: artifacts gained `created` and regions gained `recordedJson` (both optional;
// version-1 records read fine and simply behave conservatively without them).
// 3: artifacts gained `standingConflict` (a conflict outcome that survives the
// OpResult). The enterprise profile field and the bundled-tools ledger ride this
// same version when their arcs land, and so does the markdown region's
// `separator` (the line breaks an insert added before our region). So do the
// write-ahead ledger fields: records gained `pendingWrites` (a lifecycle file
// write or delete in flight) and `uninstalling` (an interrupted uninstall), and
// artifacts gained `unconfirmed` (an interrupted markdown write that could not
// be confirmed) and `kept` (the user kept their own copy of conduct's text).
// So does content found in place: artifacts gained `origin` ("written",
// "found" or "adopted"; absent reads as "written"), and regions gained
// `foundText` (markdown) and `foundKeyPaths` (config), conduct's content the
// file already held, which the install relies on and owns none of. So does
// element ownership of array values: regions gained `elements` (per element
// path, the values conduct added and owns, the ones the user removed and
// conduct declines, and whether conduct created the array) and
// `createdParents` (the parent objects conduct created for those paths), and
// pending writes gained `addedElements` (the array elements a config write
// adds, per element path, so a landed write the user then edited is confirmed).
// So does one owner per shared region: regions gained `waitingOn` (a found
// install waiting for an older owner to update), and pending writes gained
// `others` (another install's entry that changes with the write: a takeover's
// former owner, or a hand-over's receiver at uninstall).
// All additions optional; older records read
// fine. writeState stamps the current version on every write, so an upgraded
// file declares the shape it actually holds.
export const SCHEMA_VERSION = 3;

export function stateDir(): string {
  return join(homedir(), ".conduct-platform");
}

export function statePath(): string {
  return join(stateDir(), "install-state.json");
}

function emptyState(): InstallState {
  return { schemaVersion: SCHEMA_VERSION, selfFingerprint: "", installs: [] };
}

function fingerprint(state: InstallState): string {
  return sha256(JSON.stringify({ ...state, selfFingerprint: "" }));
}

export interface ReadResult {
  state: InstallState;
  corrupt: boolean; // fingerprint mismatch or parse failure
}

// The one refusal message every corrupt-state guard uses. Note the two flavors
// behind `corrupt`: a fingerprint mismatch still yields the parsed records; a
// parse failure yields the DANGEROUS empty state (acting on it reads a live
// install as a first install), which is why every reader refuses.
export function corruptStateMessage(path: string = statePath()): string {
  return (
    `install state at ${path} could not be validated (parse failure or fingerprint mismatch); ` +
    `refusing to act on it. Inspect the file, or delete it to start fresh. ` +
    `Then reinstall each harness it tracked with "adopt": true, so conduct takes back the content it wrote; ` +
    `without it, that content stays yours and uninstall leaves it.`
  );
}

export function readState(path: string = statePath()): ReadResult {
  if (!existsSync(path)) return { state: emptyState(), corrupt: false };
  try {
    const state = JSON.parse(readFileSync(path, "utf8")) as InstallState;
    const corrupt = fingerprint(state) !== state.selfFingerprint;
    return { state, corrupt };
  } catch {
    return { state: emptyState(), corrupt: true };
  }
}

export function writeState(state: InstallState, path: string = statePath()): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // Stamp the schema version on every write: the spread otherwise carries an old
  // number forward forever, leaving upgraded files declaring a shape they no
  // longer hold (the version would be inert documentation).
  const out: InstallState = { ...state, schemaVersion: SCHEMA_VERSION, selfFingerprint: "" };
  out.selfFingerprint = fingerprint(out);
  const tmp = path + ".tmp";
  writeFileSync(tmp, JSON.stringify(out, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}

// Two install roots name one folder: both are resolved, any trailing
// separator is stripped, and on win32 the compare ignores case (a drive letter
// or a folder typed in another case). Every comparison of install roots goes
// through here; stored roots are never rewritten.
export function sameRoot(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

// Two artifact paths recorded by different installs name one file, under the
// same normalization as sameRoot. Every comparison of one install's artifact
// path with another install's goes through here.
export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

function pathKey(p: string): string {
  const r = resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? r.toLowerCase() : r;
}

export function findInstall(
  state: InstallState,
  root: string,
  harness: string,
): InstallRecord | undefined {
  return state.installs.find((i) => sameRoot(i.root, root) && i.harness === harness);
}

export function upsertInstall(state: InstallState, rec: InstallRecord): void {
  const idx = state.installs.findIndex(
    (i) => sameRoot(i.root, rec.root) && i.harness === rec.harness,
  );
  if (idx >= 0) state.installs[idx] = rec;
  else state.installs.push(rec);
}

export function removeInstall(
  state: InstallState,
  root: string,
  harness: string,
): void {
  state.installs = state.installs.filter(
    (i) => !(sameRoot(i.root, root) && i.harness === harness),
  );
}
