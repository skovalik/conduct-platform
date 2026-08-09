// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Structured TOML merge for harness configs that use TOML (Codex config.toml).
// Parse-merge-serialize via smol-toml, sharing the add-only deep-merge with JSON,
// so a user's existing [mcp_servers.*], hooks, and other tables are never
// clobbered.

import { parse, stringify } from "smol-toml";
import { type Json, type ParseStatus, deepMergeRecorded, deletePath } from "./deep-merge.ts";
import type { RemoveKeysResult } from "./json.ts";

export interface TomlMergeResult {
  merged: string;
  addedKeys: string[];
  replacedKeys: string[]; // owned keys repaired in place (recorded prior value matched)
  collisions: string[];
  // "parse-conflict": non-empty unparseable existing content; merged is the
  // ORIGINAL content untouched (the empty-base fallback silently wiped it).
  status: ParseStatus;
}

export function mergeTomlWithRecord(
  existing: string,
  ours: Json,
  recorded?: Json,
): TomlMergeResult {
  let base: Json = {};
  try {
    base = existing.trim() ? (parse(existing) as Json) : {};
  } catch {
    return { merged: existing, addedKeys: [], replacedKeys: [], collisions: [], status: "parse-conflict" };
  }
  const out = { added: [] as string[], replaced: [] as string[], collisions: [] as string[] };
  deepMergeRecorded(base, ours, recorded, "", out);
  return {
    merged: stringify(base) + "\n",
    addedKeys: out.added,
    replacedKeys: out.replaced,
    collisions: out.collisions,
    status: "ok",
  };
}

export function mergeTomlAddOnly(existing: string, ours: Json): TomlMergeResult {
  return mergeTomlWithRecord(existing, ours, undefined);
}

export function removeTomlKeys(existing: string, keyPaths: string[]): RemoveKeysResult {
  let base: Json = {};
  try {
    base = existing.trim() ? (parse(existing) as Json) : {};
  } catch {
    return { merged: existing, status: "parse-conflict" };
  }
  for (const p of keyPaths) deletePath(base, p.split("."));
  return { merged: stringify(base) + "\n", status: "ok" };
}
