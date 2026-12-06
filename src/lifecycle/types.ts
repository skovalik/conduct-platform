// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Lifecycle and state engine: shared types. The install-state record is the
// out-of-band source of truth for what was installed, where, and in what form.
// There are NO in-band markers: block boundaries live here, by content, not as
// in-file comment sentinels (which some harnesses strip and others do not).

export type Scope = "project" | "global";
export type ArtifactFormat = "markdown" | "json" | "toml";

// How an emit target's file relates to conduct-platform when we go to write it.
export type CollisionState =
  | "absent" // no file at the path
  | "user-owned" // a file we have never touched
  | "prior-conduct"; // a file carrying a prior conduct-platform install (per the record)

// A region of a file that conduct-platform owns. Located by its exact recorded
// text (content-addressed), never by an in-file marker.
export interface OwnedRegion {
  format: ArtifactFormat;
  // markdown: the exact last-written region text. json/toml: the dotted key paths we own.
  recordedText?: string;
  keyPaths?: string[];
  // json/toml: the exact object we last merged in, the structured counterpart of
  // recordedText. Update compares the on-disk value of an owned key against this
  // to tell "our own prior write" (replace in place) from "the user's edit"
  // (preserve and report). Absent on records from older installs: add-only.
  recordedJson?: Record<string, unknown>;
  // markdown: the line breaks the insert put between the user's text and our
  // region ("" when none were needed), so uninstall removes exactly those.
  // Absent on records from older installs: uninstall then uses the join for
  // records with no separator (see removeMarkdownRegion).
  separator?: string;
  // Conduct's own content the file already held when this install first met
  // it: the install relies on it and owns none of it, and uninstall leaves it.
  // markdown: the block found in place (recordedText stays "").
  foundText?: string;
  // json/toml: the desired key paths whose value was already in place (keyPaths
  // never lists them). Absent on records from older installs.
  foundKeyPaths?: string[];
  // json/toml: the array values conduct owns element by element, one entry per
  // element path (permissions.allow, ask, deny). Absent on records from older
  // installs, which owned such a leaf whole (an update converts them).
  elements?: OwnedElements[];
  // json/toml, artifact level: the parent objects conduct created for any of
  // its element paths, outermost first. Each is deleted once it ends empty;
  // a parent the user had is never listed, so it is never deleted.
  createdParents?: string[];
  // markdown, found: set when this install's update waited for another install
  // that owns conduct's text here and is on an older version (rule (b)). The
  // canonical hash of that owner's text then; doctor says "waiting" while the
  // owner still holds it. Absent otherwise.
  waitingOn?: string;
  hash: string; // sha256 of the canonical owned content, for divergence detection
}

// The elements of one array value that conduct owns (see merge/elements.ts).
export interface OwnedElements {
  path: string; // the dotted element path, e.g. "permissions.ask"
  values: unknown[]; // the elements conduct added and still owns
  declined: unknown[]; // conduct's elements the user removed: never added back
  createdArray: boolean; // conduct created the array
}

// What a run did at one element path: one per path the payload carries, and
// one per path it released.
export interface ElementOutcome {
  file: string;
  path: string;
  added: unknown[];
  dropped: unknown[];
  found: unknown[];
  userRemoved: unknown[]; // conduct's elements the user removed since the last run (now declined)
  collision: boolean; // the path holds something other than a list: nothing added, nothing owned
}

export interface Artifact {
  path: string; // absolute path written
  format: ArtifactFormat;
  sha256: string; // hash of the full file content as we last wrote it (canonical)
  region: OwnedRegion;
  writtenAndVerified: boolean;
  // True if the file did not exist before our first install wrote it. Uninstall
  // may then delete the file once removing our content leaves it empty, instead
  // of leaving a husk. Absent on records from older installs: never delete.
  created?: boolean;
  // A conflict outcome that must outlive the OpResult: the artifact could not be
  // applied ("install": merge skipped, entry carries the prior region data) or
  // could not be removed ("uninstall": divergence or parse failure left it in
  // place). Resume, doctor, uninstall, and the exit-code module read this.
  // Cleared only by a later verb of the SAME direction succeeding on the path.
  standingConflict?: "install" | "uninstall";
  // markdown: a file conduct seeds once (the memory index). Written when absent,
  // replaced only while unedited, and never rewritten or reported as a conflict
  // once the user edits it. Absent on records from older installs.
  seed?: boolean;
  // markdown: an interrupted write to this path could not be confirmed (the
  // file changed in the crash window and conduct's block is not in it). The
  // entry owns nothing and carries an install-direction standing conflict until
  // a later run inserts the block, or the user keeps their copy (`kept`).
  unconfirmed?: true;
  // markdown: the user kept their own copy of conduct's text here (the input's
  // `keep`). The entry owns nothing, and no later update inserts at this path.
  kept?: true;
  // Where the entry's content came from. "written": conduct wrote what it owns
  // (a config entry may also list found keys). "found": the file already held
  // conduct's content, so the entry owns nothing and uninstall leaves the file.
  // "adopted": taken over at the user's request. Absent reads as "written"
  // (records from older installs).
  origin?: "written" | "found" | "adopted";
}

// A write-ahead ledger entry: the intent of one lifecycle file write or delete,
// recorded in the state before the file is touched and dropped once the entry
// it leads to is recorded. A crash in between leaves it for the next run to
// resolve against the file (see pending.ts). Hashes are raw sha256 of the exact
// bytes, never canonical, so a whitespace-only difference never reads as landed.
export interface PendingWrite {
  path: string;
  // "write": the artifact's entry stays in the record after the write.
  // "remove": the entry leaves the record afterwards.
  kind: "write" | "remove";
  preSha: string | null; // the file's exact bytes before; null: the file did not exist
  postSha: string | null; // the exact bytes about to be written; null: the file is deleted
  artifact?: Artifact; // kind "write": the entry to record once the write lands
  addedKeys?: string[]; // kind "write", config: the key paths this write adds or repairs
  // kind "write", config: the array elements this write adds, per element path.
  // The write reads as landed when every added key holds conduct's value and
  // every added element is in the array at its path.
  addedElements?: { path: string; values: unknown[] }[];
  // Entries of other installs at this root that change with this write: each
  // replaces that install's entry at its path once the write lands (a takeover's
  // former owner, now found; a hand-over's receiver, now the owner).
  others?: { harness: string; artifact: Artifact }[];
}

// The install profile. Enterprise adds the compliance layer (boundary rules,
// gated offers, the disclosure sheet); personal is the default and the shape
// every pre-profile record reads as. Transitions between profiles are refused
// in place: the honest path is uninstall, then reinstall under the new one.
export type InstallProfile = "personal" | "enterprise";

// The opt-in safety settings a Claude Code install chose (src/setup/safety.ts).
// Absent or false means not chosen; each item is its own yes or no.
export interface SafetySelection {
  attribution?: "hide";
  ruleFileAsk?: boolean;
  gitAsk?: boolean;
  envDeny?: boolean;
}

export interface InstallRecord {
  id: string;
  scope: Scope;
  harness: string; // "claude" | "codex" | "gemini" | ...
  root: string; // the install root directory
  formatVersion: string; // canonical-source version installed
  tokenMap: Record<string, string>;
  committedAt: string; // ISO date the user confirmed; never invented
  artifacts: Artifact[];
  commitPoint: boolean; // true only once the whole install completed
  // Absent on records that predate profiles: personal by construction.
  profile?: InstallProfile;
  // The tools the user accepted, as the orchestrator resolved them. An update
  // that names no set reuses this one. Absent on records that predate consent
  // tracking: the set is unknown, never read as "declined".
  acceptedTools?: string[];
  // The safety settings the user chose, as the orchestrator resolved them. An
  // update that names none reuses these; {} records "nothing chosen". Absent
  // on records from before the offer.
  safety?: SafetySelection;
  // Lifecycle file writes in flight (write-ahead). Empty or absent once every
  // write has been recorded.
  pendingWrites?: PendingWrite[];
  // Set by uninstall's first state write, and cleared when that uninstall
  // finishes its pass (the record is removed, or retained over conflicts). A
  // record that holds it is an interrupted uninstall: resume, install and
  // update refuse until uninstall is re-run.
  uninstalling?: true;
}

export interface InstallState {
  schemaVersion: number;
  selfFingerprint: string; // sha256 of this object with the field blanked
  installs: InstallRecord[];
}
