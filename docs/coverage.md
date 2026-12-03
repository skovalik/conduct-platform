<!-- conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE). -->

# Coverage matrix: what each harness gets, and what each stamp has earned

The honesty rule behind this table: a stamp claims exactly what was verified, nothing more. `runtime-verified` means the emitted result was exercised against the real harness on the maintainer's machine; `docs-level` means the shape follows the harness's documentation but no live run has proven it; `floor` means the harness gets the universal AGENTS.md floor and nothing richer until someone runs it.

| Harness | Rules | MCP wiring | SessionStart hook | Commands / subagents | Stamp |
|---|---|---|---|---|---|
| Claude Code (`claude`) | native (generator) or AGENTS.md floor (fallback) | `.mcp.json` (generator path), accepted servers only | `.claude/settings.json`, launcher in `.conduct-platform/hooks/` | generator path | **runtime-verified**: real installs, both profiles, at the real CLI; live MCP handshakes; the hook proven FIRING in a real session (marker test), not just written |
| Codex (`codex`) | native via the owned emitter, even with the generator down | `.codex/config.toml`, accepted servers only | `.codex/hooks.json`, a matcher group with its command in a nested `hooks` list, the shape Codex reads; Codex runs it only after you trust the project folder and then trust the hook in `/hooks` (conduct never writes that trust) | owned emitter (rules, MCP, agents) | **docs-level**: the owned emitter is unit-tested, and its rules and MCP output follow the docs; the hook shape and the two trust steps come from Codex's source; no live Codex run yet |
| Gemini CLI (`gemini`) | `AGENTS.md`, through a one-line `GEMINI.md` that imports it | accepted servers in `.gemini/settings.json` | `.gemini/settings.json`, Gemini CLI's nested shape (merged, never overwritten) | none | **docs-level**: conduct writes these files itself on both paths (rulesync 16.x has no Gemini CLI target); the import and folder-trust behavior come from Gemini CLI's source; no live Gemini CLI run yet |
| Antigravity | the `AGENTS.md` floor, read natively (by decision, nothing richer); CI keeps it under Antigravity's 24,000-byte rule-file limit | none | AGENTS.md banner | none | **floor** |
| Everything else (Cursor, Cline, opencode, any AGENTS.md reader) | AGENTS.md floor | none (the floor has no MCP) | AGENTS.md banner | none | **floor** |

Notes on the Google rows:

1. Since 2026-06-18, Gemini CLI serves only Gemini Code Assist Standard and Enterprise licenses and paid Gemini API keys. Google's current harness is Antigravity.
2. Gemini CLI turns folder trust on by default. Until the user trusts the folder (Gemini CLI asks on the first interactive run), it loads neither the `GEMINI.md` stub nor `.gemini/settings.json`, so the rules, the hook and MCP all wait for trust. This comes from Gemini CLI's source and is not runtime-verified.
3. A `GEMINI.md` that already imports `AGENTS.md` is left as it is. A user whose own `context.fileName` setting lists `AGENTS.md` gets the rules twice.
4. Antigravity also reads `GEMINI.md`. Its docs do not say whether both files load or which one wins, so a project opened in both Gemini CLI and Antigravity is UNVERIFIED on Antigravity.

Profile coverage: both install profiles run on every harness above; the enterprise settings fragment (telemetry and feedback flows off, MCP set pinned, web tools ask-first) is written for Claude Code only today, and the generated disclosure sheet says so per harness rather than overstating.

The stamps upgrade one way: a first user running a docs-level harness and reporting back moves it to runtime-verified, the same path Claude Code took. Nothing in this table claims more than it has earned; when a claim and reality have disagreed (a hook stamp once claimed runtime verification the file write alone had earned), the fix was runtime proof first, stamp second.
