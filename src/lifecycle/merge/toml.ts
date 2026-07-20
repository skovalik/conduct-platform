// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Structured TOML merge for harness configs that use TOML (Codex config.toml).
// Parse-merge-serialize via smol-toml, sharing the add-only deep-merge with JSON,
// so a user's existing [mcp_servers.*], hooks, and other tables are never
// clobbered.

import { parse, stringify } from "smol-toml";
import { type Json, deepMergeRecorded, deletePath } from "./deep-merge.ts";

export interface TomlMergeResult {
  merged: string;
  addedKeys: string[];
  replacedKeys: string[]; // owned keys repaired in place (recorded prior value matched)
  collisions: string[];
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
    base = {};
  }
  const out = { added: [] as string[], replaced: [] as string[], collisions: [] as string[] };
  deepMergeRecorded(base, ours, recorded, "", out);
  return {
    merged: stringify(base) + "\n",
    addedKeys: out.added,
    replacedKeys: out.replaced,
    collisions: out.collisions,
  };
}

export function mergeTomlAddOnly(existing: string, ours: Json): TomlMergeResult {
  return mergeTomlWithRecord(existing, ours, undefined);
}

export function removeTomlKeys(existing: string, keyPaths: string[]): string {
  let base: Json = {};
  try {
    base = existing.trim() ? (parse(existing) as Json) : {};
  } catch {
    return existing;
  }
  for (const p of keyPaths) deletePath(base, p.split("."));
  return stringify(base) + "\n";
}
