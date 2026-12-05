// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// One composer for a staged JSON settings file that several setup steps write
// into (Claude Code's .claude/settings.json: the enterprise fragment, the
// safety offers, the SessionStart hook). Each step merges its fragment into
// what is already staged, so no step replaces another's arrays.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

// Both plain objects: recurse. Both arrays of strings: the existing entries,
// then each fragment entry not already present. Otherwise the existing value
// wins when the key exists, else the fragment's.
function compose(existing: Record<string, unknown>, fragment: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...existing };
  for (const [k, v] of Object.entries(fragment)) {
    if (!(k in out)) {
      out[k] = v;
      continue;
    }
    const cur = out[k];
    if (isPlainObject(cur) && isPlainObject(v)) out[k] = compose(cur, v);
    else if (isStringArray(cur) && isStringArray(v)) out[k] = [...cur, ...v.filter((x) => !cur.includes(x))];
  }
  return out;
}

// Read the staged file (absent or unparseable reads as {}), merge `fragment`
// into it, and write it back. A top-level key named in `opts.replace` takes
// the fragment's value whole (an exact set such as enabledMcpjsonServers, or
// the hook step's `hooks`, which replaces as its spread always did).
export function stageSettings(
  stagedPath: string,
  fragment: Record<string, unknown>,
  opts: { replace?: string[] } = {},
): void {
  let existing: Record<string, unknown> = {};
  if (existsSync(stagedPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(stagedPath, "utf8"));
      if (isPlainObject(parsed)) existing = parsed;
    } catch {
      existing = {};
    }
  }
  const replace = new Set(opts.replace ?? []);
  const merged = compose(
    existing,
    Object.fromEntries(Object.entries(fragment).filter(([k]) => !replace.has(k))),
  );
  for (const k of replace) if (k in fragment) merged[k] = fragment[k];
  mkdirSync(dirname(stagedPath), { recursive: true });
  writeFileSync(stagedPath, JSON.stringify(merged, null, 2) + "\n", "utf8");
}
