// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Structured TOML merge for harness configs that use TOML (Codex config.toml).
// Parse-merge-serialize via smol-toml, sharing the add-only deep-merge with JSON,
// so a user's existing [mcp_servers.*], hooks, and other tables are never
// clobbered.

import { parse, stringify } from "smol-toml";
import { type Json, type ParseStatus, deepMergeAddOnly, deletePath } from "./deep-merge.ts";

export interface TomlMergeResult {
  merged: string;
  addedKeys: string[];
  collisions: string[];
  status: ParseStatus;
}

// Unparseable non-empty content is a conflict, not an empty base — see ParseStatus.
export function mergeTomlAddOnly(existing: string, ours: Json): TomlMergeResult {
  let base: Json;
  try {
    base = existing.trim() ? (parse(existing) as Json) : {};
  } catch {
    return { merged: existing, addedKeys: [], collisions: [], status: "conflict" };
  }
  const added: string[] = [];
  const collisions: string[] = [];
  deepMergeAddOnly(base, ours, "", added, collisions);
  return { merged: stringify(base) + "\n", addedKeys: added, collisions, status: "ok" };
}

export interface TomlRemoveResult {
  merged: string;
  status: ParseStatus;
}

export function removeTomlKeys(existing: string, keyPaths: string[]): TomlRemoveResult {
  let base: Json;
  try {
    base = existing.trim() ? (parse(existing) as Json) : {};
  } catch {
    return { merged: existing, status: "conflict" };
  }
  for (const p of keyPaths) deletePath(base, p.split("."));
  return { merged: stringify(base) + "\n", status: "ok" };
}
