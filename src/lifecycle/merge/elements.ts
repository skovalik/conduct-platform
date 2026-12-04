// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Element-level ownership of array values (permissions.allow, ask and deny).
// The whole-value merge compares an array whole, so conduct's rules collided
// with a user's own list, or were owned whole and deleted with the user's
// additions. Here conduct owns the elements it added, one by one. Elements are
// compared by JSON.stringify. Every function works on the parsed file object
// and changes it in place.

import type { OwnedElements } from "../types.ts";
import { type Json, isPlainObject, valueAtPath } from "./deep-merge.ts";

export interface ElementMergeResult {
  owned: OwnedElements | undefined; // undefined: conduct owns and declines nothing here
  added: unknown[];
  dropped: unknown[];
  found: unknown[];
  adopted: unknown[]; // desired values already present, owned through opts.adopt
  userRemoved: unknown[];
  collision: boolean; // the path, or a parent on the way, holds something other than an array or object
  createdParents: string[]; // the parent objects this call created, outermost first
}

const keyOf = (v: unknown): string => JSON.stringify(v);

function has(list: unknown[], v: unknown): boolean {
  const k = keyOf(v);
  return list.some((x) => keyOf(x) === k);
}

function unique(values: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const v of values) if (!has(out, v)) out.push(v);
  return out;
}

// Remove one occurrence of v; true when there was one.
function removeOne(arr: unknown[], v: unknown): boolean {
  const k = keyOf(v);
  const i = arr.findIndex((x) => keyOf(x) === k);
  if (i < 0) return false;
  arr.splice(i, 1);
  return true;
}

type Walk =
  | { kind: "ok"; parent: Json; leaf: string } // every parent is an object
  | { kind: "missing" } // a parent on the way is absent
  | { kind: "collision" }; // a parent on the way is not an object

function walk(obj: Json, parts: string[]): Walk {
  let cur: Json = obj;
  for (const part of parts.slice(0, -1)) {
    const next = cur[part];
    if (next === undefined) return { kind: "missing" };
    if (!isPlainObject(next)) return { kind: "collision" };
    cur = next;
  }
  return { kind: "ok", parent: cur, leaf: parts[parts.length - 1]! };
}

function depth(path: string): number {
  return path.split(".").length;
}

// Merge conduct's desired elements into the array at `path`, given what the
// prior record owned there.
// - Absent (the array, or a parent on the way): the array is created with the
//   desired elements (duplicates dropped), all owned, and every parent created
//   on the way is returned. A desired element the prior declined stays out.
// - A parent on the way that is not an object, or a value that is not an
//   array: a collision. Nothing changes and nothing is owned.
// - An array: an owned element no longer desired is removed (dropped); one
//   still desired but gone from disk is the user's removal (declined, reported
//   once in userRemoved); a declined element is never added, and one the user
//   put back is found; any other desired element present is found (the
//   user's), or owned with opts.adopt (adopted) unless another install at
//   this root owns it (opts.ownedElsewhere: it stays found); the rest are
//   appended and owned.
// - desired [] releases the path: every owned value still present is removed,
//   declined empties, and a created array that ends empty is deleted. Parents
//   are never touched here (see pruneCreatedParents).
export function mergeElements(
  obj: Json,
  path: string,
  desired: unknown[],
  prior: OwnedElements | undefined,
  opts: { adopt?: boolean; ownedElsewhere?: unknown[] } = {},
): ElementMergeResult {
  const res: ElementMergeResult = {
    owned: undefined,
    added: [],
    dropped: [],
    found: [],
    adopted: [],
    userRemoved: [],
    collision: false,
    createdParents: [],
  };
  // Adopt takes a present value only while no other install owns it (rule (a)).
  const adoptable = (v: unknown): boolean => !!opts.adopt && !has(opts.ownedElsewhere ?? [], v);
  const parts = path.split(".");
  const want = unique(desired);
  const w = walk(obj, parts);
  if (w.kind === "collision") {
    res.collision = want.length > 0;
    return res;
  }
  const current = w.kind === "ok" ? w.parent[w.leaf] : undefined;

  if (want.length === 0) {
    if (w.kind === "ok" && Array.isArray(current) && prior) {
      for (const v of prior.values) if (removeOne(current, v)) res.dropped.push(v);
      if (prior.createdArray && current.length === 0) delete w.parent[w.leaf];
    }
    return res;
  }

  if (current === undefined) {
    const declined = (prior?.declined ?? []).filter((v) => has(want, v));
    const values = want.filter((v) => !has(declined, v));
    if (values.length === 0) {
      if (declined.length > 0) res.owned = { path, values: [], declined, createdArray: false };
      return res;
    }
    let cur: Json = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i]!;
      if (cur[part] === undefined) {
        cur[part] = {};
        res.createdParents.push(parts.slice(0, i + 1).join("."));
      }
      cur = cur[part] as Json;
    }
    cur[parts[parts.length - 1]!] = [...values];
    res.added = [...values];
    res.owned = { path, values: [...values], declined, createdArray: true };
    return res;
  }

  if (!Array.isArray(current)) {
    res.collision = true;
    return res;
  }

  const priorValues = prior?.values ?? [];
  const values: unknown[] = [];
  // A declined element conduct no longer desires leaves declined.
  let declined = (prior?.declined ?? []).filter((v) => has(want, v));
  for (const v of priorValues) {
    if (!has(want, v)) {
      if (removeOne(current, v)) res.dropped.push(v);
    } else if (has(current, v)) {
      values.push(v);
    } else {
      res.userRemoved.push(v);
      if (!has(declined, v)) declined.push(v);
    }
  }
  for (const v of want) {
    if (has(priorValues, v)) continue; // decided above
    const present = has(current, v);
    if (has(declined, v)) {
      // Never added back. One the user put back is theirs, unless adopted.
      if (present && adoptable(v)) {
        values.push(v);
        res.adopted.push(v);
        declined = declined.filter((d) => keyOf(d) !== keyOf(v));
      } else if (present) {
        res.found.push(v);
      }
      continue;
    }
    if (present) {
      if (adoptable(v)) {
        values.push(v);
        res.adopted.push(v);
      } else {
        res.found.push(v);
      }
      continue;
    }
    current.push(v);
    values.push(v);
    res.added.push(v);
  }
  const createdArray = prior?.createdArray ?? false;
  if (values.length > 0 || declined.length > 0 || createdArray) {
    res.owned = { path, values, declined, createdArray };
  }
  return res;
}

// Uninstall: remove one occurrence of each owned value still present, and
// delete the array when conduct created it and it ends empty. Parents are
// never touched here, so this does not use deletePath: deletePath deletes
// every parent that ends empty, a user's own `permissions: {}` included.
// pruneCreatedParents deletes only the parents conduct created.
export function removeElements(obj: Json, owned: OwnedElements): { removed: unknown[]; deletedKey: boolean } {
  const removed: unknown[] = [];
  const w = walk(obj, owned.path.split("."));
  if (w.kind !== "ok") return { removed, deletedKey: false };
  const arr = w.parent[w.leaf];
  if (!Array.isArray(arr)) return { removed, deletedKey: false };
  for (const v of owned.values) if (removeOne(arr, v)) removed.push(v);
  if (owned.createdArray && arr.length === 0) {
    delete w.parent[w.leaf];
    return { removed, deletedKey: true };
  }
  return { removed, deletedKey: false };
}

// Once per artifact per run, after every element path of the artifact has
// been processed: delete each recorded parent that ends empty, deepest first.
// The deleted ones leave the record; `kept` lists those still there, in their
// recorded order (a parent that is gone, or is no longer an object, is no
// longer conduct's to delete, so it is in neither list). Only an empty parent
// is deleted, never one that ends empty above it: unlike deletePath, this
// does not fold.
export function pruneCreatedParents(obj: Json, createdParents: string[]): { deleted: string[]; kept: string[] } {
  const deleted: string[] = [];
  const deepestFirst = [...createdParents].sort((a, b) => depth(b) - depth(a));
  for (const p of deepestFirst) {
    const w = walk(obj, p.split("."));
    if (w.kind !== "ok") continue;
    const v = w.parent[w.leaf];
    if (isPlainObject(v) && Object.keys(v).length === 0) {
      delete w.parent[w.leaf];
      deleted.push(p);
    }
  }
  const kept = createdParents.filter((p) => !deleted.includes(p) && isPlainObject(valueAtPath(obj, p)));
  return { deleted, kept };
}

// Convert a record from before element ownership, which owned the leaf at
// `path` whole. When the leaf on disk is an array: the recorded elements still
// on disk are owned, the recorded ones gone from disk were removed by the user
// (declined), and conduct created the array. Anything else converts to
// nothing (undefined), as does a record with no recorded array to attribute.
export function elementsFromWholeLeaf(path: string, recorded: unknown, onDisk: unknown): OwnedElements | undefined {
  if (!Array.isArray(onDisk) || !Array.isArray(recorded)) return undefined;
  const rec = unique(recorded);
  return {
    path,
    values: rec.filter((v) => has(onDisk, v)),
    declined: rec.filter((v) => !has(onDisk, v)),
    createdArray: true,
  };
}
