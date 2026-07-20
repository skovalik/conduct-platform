// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Structured JSON merge (parse-merge-serialize). conduct-platform owns specific
// key paths (for example mcpServers.<our-server>). The merge ADDS our keys and
// never clobbers a value the user already set. See ./deep-merge.ts.

import { type Json, deepMergeRecorded, deletePath } from "./deep-merge.ts";

export type { Json };

export interface JsonMergeResult {
  merged: string;
  addedKeys: string[];
  replacedKeys: string[]; // owned keys repaired in place (recorded prior value matched)
  collisions: string[];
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
    base = {};
  }
  const out = { added: [] as string[], replaced: [] as string[], collisions: [] as string[] };
  deepMergeRecorded(base, ours, recorded, "", out);
  return {
    merged: JSON.stringify(base, null, 2) + "\n",
    addedKeys: out.added,
    replacedKeys: out.replaced,
    collisions: out.collisions,
  };
}

export function mergeJsonAddOnly(existing: string, ours: Json): JsonMergeResult {
  return mergeJsonWithRecord(existing, ours, undefined);
}

export function removeJsonKeys(existing: string, keyPaths: string[]): string {
  let base: Json = {};
  try {
    base = existing.trim() ? (JSON.parse(existing) as Json) : {};
  } catch {
    return existing;
  }
  for (const p of keyPaths) deletePath(base, p.split("."));
  return JSON.stringify(base, null, 2) + "\n";
}
