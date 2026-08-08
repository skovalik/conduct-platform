// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Structured JSON merge (parse-merge-serialize). conduct-platform owns specific
// key paths (for example mcpServers.<our-server>). The merge ADDS our keys and
// never clobbers a value the user already set. See ./deep-merge.ts.

import { type Json, type ParseStatus, deepMergeAddOnly, deletePath } from "./deep-merge.ts";

export type { Json };

export interface JsonMergeResult {
  merged: string;
  addedKeys: string[];
  collisions: string[];
  status: ParseStatus;
}

// Unparseable non-empty content is a conflict, not an empty base — see ParseStatus.
export function mergeJsonAddOnly(existing: string, ours: Json): JsonMergeResult {
  let base: Json;
  try {
    base = existing.trim() ? (JSON.parse(existing) as Json) : {};
  } catch {
    return { merged: existing, addedKeys: [], collisions: [], status: "conflict" };
  }
  const added: string[] = [];
  const collisions: string[] = [];
  deepMergeAddOnly(base, ours, "", added, collisions);
  return {
    merged: JSON.stringify(base, null, 2) + "\n",
    addedKeys: added,
    collisions,
    status: "ok",
  };
}

export interface JsonRemoveResult {
  merged: string;
  status: ParseStatus;
}

export function removeJsonKeys(existing: string, keyPaths: string[]): JsonRemoveResult {
  let base: Json;
  try {
    base = existing.trim() ? (JSON.parse(existing) as Json) : {};
  } catch {
    return { merged: existing, status: "conflict" };
  }
  for (const p of keyPaths) deletePath(base, p.split("."));
  return { merged: JSON.stringify(base, null, 2) + "\n", status: "ok" };
}
