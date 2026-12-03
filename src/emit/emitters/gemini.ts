// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Owned Gemini CLI files. rulesync 16.x has no Gemini CLI target (a run with it
// writes only AGENTS.md, which Gemini CLI does not read by default), so conduct
// writes Gemini's files itself:
// - GEMINI.md, a one-line stub that imports AGENTS.md. Gemini CLI loads
//   GEMINI.md by default and inlines `@./file.md` imports relative to the
//   importing file, so the rules live once, in AGENTS.md. No `context.fileName`
//   is written: that would load AGENTS.md twice.
// - .gemini/settings.json with the accepted MCP servers (`mcpServers.<name>`
//   with command, args and env; Gemini CLI entries carry no `type` key).
// Docs-level (and source-level for the import rules): no live Gemini CLI run.

import type { Canonical } from "./canonical.ts";

export const GEMINI_MD_PATH = "GEMINI.md";
export const GEMINI_IMPORT_STUB = "@./AGENTS.md\n";
export const GEMINI_SETTINGS_PATH = ".gemini/settings.json";

// An import of AGENTS.md: an `@` at the start or after whitespace. The
// whitespace class is Gemini CLI's own four characters (space, tab, CR, LF),
// not `\s`, which would also count a non-breaking space.
export const IMPORTS_AGENTS_MD = /(^|[ \t\r\n])@(\.\/)?AGENTS\.md([ \t\r\n]|$)/m;

// Gemini CLI does not import from inside a backtick-delimited region (inline
// code or a fenced block), found with its own pattern. Each region is replaced
// by one non-whitespace character, not deleted, so an `@` touching a region
// keeps a neighbor and does not read as an import.
const CODE_REGION = /(`+)([\s\S]*?)\1/g;

export function importsAgentsMd(text: string): boolean {
  return IMPORTS_AGENTS_MD.test(text.replace(CODE_REGION, "x"));
}

export interface GeminiMcpServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export function emitGeminiMcpSettings(
  c: Canonical,
): { mcpServers: Record<string, GeminiMcpServer> } | null {
  const mcpServers: Record<string, GeminiMcpServer> = {};
  for (const [name, s] of Object.entries(c.mcpServers)) {
    const entry: GeminiMcpServer = { command: s.command, args: s.args ?? [] };
    if (s.env && Object.keys(s.env).length > 0) entry.env = s.env;
    mcpServers[name] = entry;
  }
  return Object.keys(mcpServers).length > 0 ? { mcpServers } : null;
}
