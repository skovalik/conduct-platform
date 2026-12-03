// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Hook degradation (plan section 5). Generators do not universally emit hooks, so
// conduct-platform hand-emits a SessionStart reminder where the harness has hooks
// (Claude Code, Codex, Gemini) and degrades to an AGENTS.md banner everywhere
// else. The reminder fires only when installed-but-uninitialized (mirroring
// conduct's self-silencing hook); that gating lives in the emitted script. The
// orchestrator installs the launcher and passes its command in here.
//
// Honesty: only the Claude Code shape is runtime-verifiable on this machine. The
// Codex and Gemini hook shapes are checked against each harness's source but
// stay docs-level until the first user runs them (plan section 5 matrix); they
// are marked accordingly in the confidence stamp.

export const HOOK_CAPABLE_HARNESSES = new Set(["claude", "codex", "gemini"]);

export const REMINDER =
  "conduct-platform is installed but not initialized here. Run the setup command to finish.";

// The banner for harnesses with no startup hook: prepended to AGENTS.md. It must
// not contain a literal double-brace token, or tokenize-last would rewrite it and
// the verification gate would flag it.
export const AGENTS_BANNER =
  "> conduct-platform: if these rules still show unfilled double-brace placeholders, run the setup command to personalize them.";

export type HookConfidence = "runtime-verified" | "docs-level";

export interface HookEmit {
  harness: string;
  supportsHooks: boolean;
  confidence: HookConfidence;
  configPath?: string; // where the hook config is written
  config?: unknown; // the hook config object (shape is harness-specific)
  bannerOnly?: boolean; // true when degrading to the AGENTS.md banner
  banner?: string;
}

// Claude Code reads hooks from the "hooks" key of .claude/settings.json (or
// settings.local.json / the user-level settings), NOT from a standalone
// .claude/hooks/hooks.json; the only hooks.json it knows is a PLUGIN's own,
// a different mechanism. The old path meant the SessionStart reminder was
// written to a file the harness never opened and silently never fired, while
// carrying a runtime-verified stamp that had only verified the file write.
// runtime-verified 2026-08-08: a SessionStart hook at THIS path and shape
// (matcher + command) fired in a real claude -p session on the home machine
// (marker-file proof). The launcher itself self-silences on an initialized
// install by design, so the proof used a marker command at the same path.
function claudeHook(command: string): HookEmit {
  return {
    harness: "claude",
    supportsHooks: true,
    confidence: "runtime-verified",
    configPath: ".claude/settings.json",
    config: {
      hooks: {
        SessionStart: [
          {
            matcher: "startup|resume|clear|compact",
            hooks: [{ type: "command", command, async: false }],
          },
        ],
      },
    },
  };
}

// Codex: a separate hooks.json (not config.toml, so it never collides with the
// MCP config). Codex reads project hooks from `.codex/hooks.json`, only in a
// project the user trusts, and runs a non-managed hook only after the user
// trusts it in /hooks (codex-rs/hooks/src/engine/discovery.rs:393-397, 955-962,
// 1076-1091). Each matcher group carries its handlers in a nested `hooks`
// array (discovery.rs:646-654); the flat `{ command }` entry conduct used to
// write had no handlers, so nothing ran. A matcher of only letters, digits,
// `_` and `|` is an exact list, so this one matches those four sources and
// not `fork`. Source-level (Codex at 39b9b74e); docs-level until a user runs it.
function codexHook(command: string): HookEmit {
  return {
    harness: "codex",
    supportsHooks: true,
    confidence: "docs-level",
    configPath: ".codex/hooks.json",
    config: {
      hooks: {
        SessionStart: [{ matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command }] }],
      },
    },
  };
}

// Codex runs a project hook only after two steps of the user's own; conduct
// never writes Codex's trust state. Pushed after the wired note on codex.
export const CODEX_TRUST_NOTE =
  "hook: Codex runs it only after you trust this project folder in Codex and then review and trust the hook in /hooks.";

// Gemini: hooks live in settings.json (which also holds MCP), so the orchestrator
// MERGES this in rather than overwriting. Gemini CLI's shape nests the command
// under `hooks[]`, like Claude's, and its lifecycle matchers are exact strings
// (a regex-style "startup|resume|clear" never matches), so "*" matches every
// session start. Docs-level here, checked against Gemini CLI's hook planner.
function geminiHook(command: string): HookEmit {
  return {
    harness: "gemini",
    supportsHooks: true,
    confidence: "docs-level",
    configPath: ".gemini/settings.json",
    config: { hooks: { SessionStart: [{ matcher: "*", hooks: [{ type: "command", command }] }] } },
  };
}

// SessionStart entries nest the command under `hooks[0]` on every harness (see
// the three shapes above); older Codex and Gemini installs carry it flat. The
// two shapes never collide (nested entries have no top-level `command`; flat
// ones have no nested `hooks[]`), so one accessor covers every harness's
// launcher read-back, old installs included.
export function sessionStartCommand(
  entry: { command?: string; hooks?: Array<{ command?: string }> } | undefined,
): string | undefined {
  return entry?.command ?? entry?.hooks?.[0]?.command;
}

// Build the hook emission for a harness. `command` is what the SessionStart hook
// runs (the orchestrator passes the absolute launcher invocation); it defaults to
// a bare name for callers that only need the shape/classification.
export function emitHook(harness: string, command: string = "conduct-platform-session-start"): HookEmit {
  switch (harness) {
    case "claude":
      return claudeHook(command);
    case "codex":
      return codexHook(command);
    case "gemini":
      return geminiHook(command);
    default:
      return {
        harness,
        supportsHooks: false,
        confidence: "docs-level",
        bannerOnly: true,
        banner: AGENTS_BANNER,
      };
  }
}
