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
  hash: string; // sha256 of the canonical owned content, for divergence detection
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
}

// The install profile. Enterprise adds the compliance layer (boundary rules,
// gated offers, the disclosure sheet); personal is the default and the shape
// every pre-profile record reads as. Transitions between profiles are refused
// in place: the honest path is uninstall, then reinstall under the new one.
export type InstallProfile = "personal" | "enterprise";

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
}

export interface InstallState {
  schemaVersion: number;
  selfFingerprint: string; // sha256 of this object with the field blanked
  installs: InstallRecord[];
}
