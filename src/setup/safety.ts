// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// The opt-in safety settings for Claude Code installs: what each offer writes
// into the project's .claude/settings.json, and the install report's lines.
// Data and pure functions only; the orchestrator stages the fragment and the
// lifecycle owns its array rules element by element (ownership model).

import type { ElementOutcome, OwnedElements } from "../lifecycle/types.ts";

// Absent or false means not chosen. Each item is its own yes or no.
export interface SafetySelection {
  attribution?: "hide";
  ruleFileAsk?: boolean;
  gitAsk?: boolean;
  envDeny?: boolean;
}

// Ask rules on destructive git, for sessions in auto mode or with a broad git
// allow rule. The bare `-C` forms are listed because a trailing ` *` matches
// the bare command only when it is the rule's only wildcard. There is no bare
// `git -C * clean`: git refuses a bare clean unless clean.requireForce is off.
const GIT_BASH = [
  "Bash(git push *)",
  "Bash(git reset --hard *)",
  "Bash(git clean *)",
  "Bash(git -C * push *)",
  "Bash(git -C * push)",
  "Bash(git -C * reset --hard *)",
  "Bash(git -C * reset --hard)",
  "Bash(git -C * clean *)",
];
export const GIT_ASK_RULES: readonly string[] = [...GIT_BASH, ...GIT_BASH.map((r) => "PowerShell(" + r.slice("Bash(".length))];

// A deny starter for .env files at any depth under the session's folder.
export const ENV_DENY_RULES: readonly string[] = ["Read(**/.env)", "Read(**/.env.*)"];

// Never `attribution: false`: Claude Code versions before it skip the whole
// settings file that holds it, ask and deny rules included.
export const ATTRIBUTION_HIDE = { commit: "", pr: "", sessionUrl: false } as const;

function sortedUnique(xs: string[]): string[] {
  return [...new Set(xs)].sort();
}

// Ask rules on edits to the rule files this install wrote. `installed` holds
// root-relative POSIX markdown paths. The settings file that holds these
// rules is always included. Session state (memory/MEMORY.md, memory/sessions/,
// memory/wiki/) never gets a rule, so session saves never prompt.
export function ruleFileAskRules(installed: string[]): string[] {
  const out = ["Edit(/.claude/settings.json)"];
  for (const p of installed) {
    const parts = p.split("/");
    if (parts.length === 1) {
      out.push(`Edit(/${p})`);
      continue;
    }
    const mem = /^memory\/([^/_]+)_[^/]*\.md$/.exec(p);
    if (mem) {
      out.push(`Edit(/memory/${mem[1]}_*.md)`);
      continue;
    }
    if (parts.length === 3 && parts[0] === ".claude" && parts[2]!.endsWith(".md")) {
      out.push(`Edit(/.claude/${parts[1]}/*.md)`);
    }
  }
  return sortedUnique(out);
}

// This run's markdown paths plus each prior one still on disk, so an update
// that falls back from the generator keeps the rule for an earlier CLAUDE.md
// that stays in place.
export function installedRulePaths(current: string[], prior: string[], exists: (rel: string) => boolean): string[] {
  return sortedUnique([...current, ...prior.filter((p) => current.includes(p) || exists(p))]);
}

export interface SafetyFragment {
  attribution?: { commit: string; pr: string; sessionUrl: boolean };
  permissions?: { ask?: string[]; deny?: string[] };
}

// What the chosen items write. Empty arrays and empty objects are omitted, so
// a turned-off item's path drops out and the lifecycle releases it.
export function safetyFragment(sel: SafetySelection, installed: string[]): SafetyFragment {
  const ask = [...(sel.ruleFileAsk ? ruleFileAskRules(installed) : []), ...(sel.gitAsk ? GIT_ASK_RULES : [])];
  const deny = sel.envDeny ? [...ENV_DENY_RULES] : [];
  const out: SafetyFragment = {};
  if (sel.attribution === "hide") out.attribution = { ...ATTRIBUTION_HIDE };
  if (ask.length > 0 || deny.length > 0) {
    out.permissions = {};
    if (ask.length > 0) out.permissions.ask = ask;
    if (deny.length > 0) out.permissions.deny = deny;
  }
  return out;
}

function includes(xs: readonly unknown[], v: string): boolean {
  return xs.some((x) => x === v);
}

// The install report's line per chosen array item: how many of its own rules
// are in place (owned by conduct, or already the user's), what this run added,
// and how many were already the user's. A collision marks the item not
// applied (the lifecycle notes the collision itself). No line when the path
// has no outcome (an unparseable settings file, which the lifecycle reports
// as a conflict), and none for a release, a drop or a user's removal: the
// lifecycle notes each once.
export function safetyNoteLines(
  sel: SafetySelection,
  installed: string[],
  outcomes: ElementOutcome[],
  owned: OwnedElements[],
): string[] {
  const items: Array<{ name: string; path: string; rules: readonly string[] }> = [];
  if (sel.ruleFileAsk) items.push({ name: "ruleFileAsk", path: "permissions.ask", rules: ruleFileAskRules(installed) });
  if (sel.gitAsk) items.push({ name: "gitAsk", path: "permissions.ask", rules: GIT_ASK_RULES });
  if (sel.envDeny) items.push({ name: "envDeny", path: "permissions.deny", rules: ENV_DENY_RULES });
  const lines: string[] = [];
  for (const it of items) {
    const o = outcomes.find((x) => x.path === it.path);
    if (!o) continue;
    if (o.collision) {
      lines.push(`safety: ${it.name}: not applied`);
      continue;
    }
    const values = owned.find((x) => x.path === it.path)?.values ?? [];
    const inPlace = it.rules.filter((r) => includes(values, r) || includes(o.found, r)).length;
    const added = it.rules.filter((r) => includes(o.added, r));
    const found = it.rules.filter((r) => includes(o.found, r));
    let line = `safety: ${it.name}: ${inPlace} of ${it.rules.length} rule(s) in place`;
    if (added.length > 0) line += `; added now: ${added.join(", ")}`;
    if (found.length > 0) line += `; ${found.length} already yours`;
    lines.push(line);
  }
  return lines;
}
