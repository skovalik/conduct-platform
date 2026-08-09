// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Structured JSON merge (parse-merge-serialize). conduct-platform owns specific
// key paths (for example mcpServers.<our-server>). The merge ADDS our keys and
// never clobbers a value the user already set. See ./deep-merge.ts.

import { type Json, type ParseStatus, deepMergeRecorded, deletePath, valueAtPath } from "./deep-merge.ts";

export type { Json, ParseStatus };

export interface JsonMergeResult {
  merged: string;
  addedKeys: string[];
  replacedKeys: string[]; // owned keys repaired in place (recorded prior value matched)
  collisions: string[];
  // "parse-conflict": the existing content is non-empty and unparseable; merged
  // is the ORIGINAL content untouched and nothing was merged. The old behavior
  // (fall back to an empty base) silently wiped the user's file.
  status: ParseStatus;
}

export function mergeJsonWithRecord(
  existing: string,
  ours: Json,
  recorded?: Json,
): JsonMergeResult {
  let base: Json = {};
  try {
    base = existing.trim() ? (JSON.parse(existing) as Json) : {};
  } catch {
    return { merged: existing, addedKeys: [], replacedKeys: [], collisions: [], status: "parse-conflict" };
  }
  const out = { added: [] as string[], replaced: [] as string[], collisions: [] as string[] };
  deepMergeRecorded(base, ours, recorded, "", out);
  return {
    merged: JSON.stringify(base, null, 2) + "\n",
    addedKeys: out.added,
    replacedKeys: out.replaced,
    collisions: out.collisions,
    status: "ok",
  };
}

export function mergeJsonAddOnly(existing: string, ours: Json): JsonMergeResult {
  return mergeJsonWithRecord(existing, ours, undefined);
}

export interface RemoveKeysResult {
  merged: string;
  status: ParseStatus; // parse-conflict: content untouched, nothing removed
  // False when removal deleted nothing: the caller skips the write, so a file
  // we own nothing in is never re-serialized (which clobbers user formatting).
  changed: boolean;
}

export function removeJsonKeys(existing: string, keyPaths: string[]): RemoveKeysResult {
  let base: Json = {};
  try {
    base = existing.trim() ? (JSON.parse(existing) as Json) : {};
  } catch {
    return { merged: existing, status: "parse-conflict", changed: false };
  }
  const before = JSON.stringify(base);
  for (const p of keyPaths) deletePath(base, p.split("."));
  const changed = JSON.stringify(base) !== before;
  return { merged: JSON.stringify(base, null, 2) + "\n", status: "ok", changed };
}

// Owned paths whose on-disk value differs from what we recorded writing: the
// user changed a value inside a key we own, and deleting it would destroy
// their edit. Absent-on-disk paths are not divergent (nothing left to remove).
export function divergentOwnedPaths(
  existing: string,
  keyPaths: string[],
  recordedJson: Json,
): { status: ParseStatus; divergent: string[] } {
  let base: Json = {};
  try {
    base = existing.trim() ? (JSON.parse(existing) as Json) : {};
  } catch {
    return { status: "parse-conflict", divergent: [] };
  }
  const divergent = keyPaths.filter((k) => {
    const onDisk = valueAtPath(base, k);
    if (onDisk === undefined) return false;
    return JSON.stringify(onDisk) !== JSON.stringify(valueAtPath(recordedJson, k));
  });
  return { status: "ok", divergent };
}
