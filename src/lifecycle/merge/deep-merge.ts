// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Shared structured-merge primitives for JSON and TOML. Add-only semantics: ADD
// our keys, recurse into shared objects, and NEVER clobber a user's existing leaf
// value (report it as a collision instead). Used by both merge/json.ts and
// merge/toml.ts so the two formats share one tested implementation.

export type Json = Record<string, unknown>;

// Outcome of parsing the EXISTING destination content before a merge or a key
// removal. Unparseable non-empty content is a conflict: the user's file is
// preserved byte-for-byte and reported, never silently treated as empty (which
// wiped it) or silently skipped. An empty file is a normal empty base.
export type ParseStatus = "ok" | "parse-conflict";

export function isPlainObject(v: unknown): v is Json {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export interface MergeCounts {
  added: string[];
  replaced: string[];
  collisions: string[];
}

// Merge with an optional memory of what we wrote last time. Without `recorded`
// this is exactly the add-only merge. With it, an existing key whose on-disk
// value equals our recorded prior write is OURS untouched, so a changed payload
// value replaces it in place (the repair path update used to lack); a value that
// matches neither is the user's and is preserved and reported as a collision.
export function deepMergeRecorded(
  target: Json,
  source: Json,
  recorded: Json | undefined,
  prefix: string,
  out: MergeCounts,
): void {
  for (const k of Object.keys(source)) {
    const path = prefix ? prefix + "." + k : k;
    const sv = source[k];
    const tv = target[k];
    const rv = recorded === undefined ? undefined : recorded[k];
    if (isPlainObject(sv) && isPlainObject(tv)) {
      deepMergeRecorded(tv, sv, isPlainObject(rv) ? rv : undefined, path, out);
    } else if (!(k in target)) {
      target[k] = sv;
      out.added.push(path);
    } else if (JSON.stringify(tv) === JSON.stringify(sv)) {
      // already the value we want: nothing to do
    } else if (recorded !== undefined && k in recorded && JSON.stringify(tv) === JSON.stringify(rv)) {
      target[k] = sv;
      out.replaced.push(path);
    } else {
      out.collisions.push(path);
      // the user's value (or one we cannot attribute): preserve
    }
  }
}

export function deepMergeAddOnly(
  target: Json,
  source: Json,
  prefix: string,
  added: string[],
  collisions: string[],
): void {
  deepMergeRecorded(target, source, undefined, prefix, { added, replaced: [], collisions });
}

export function deletePath(obj: Json, parts: string[]): void {
  const [head, ...rest] = parts;
  if (head === undefined) return;
  if (rest.length === 0) {
    delete obj[head];
    return;
  }
  const child = obj[head];
  if (isPlainObject(child)) {
    deletePath(child, rest);
    if (Object.keys(child).length === 0) delete obj[head];
  }
}
