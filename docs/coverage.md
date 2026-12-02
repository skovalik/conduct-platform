<!-- conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE). -->

# Coverage matrix: what each harness gets, and what each stamp has earned

The honesty rule behind this table: a stamp claims exactly what was verified, nothing more. `runtime-verified` means the emitted result was exercised against the real harness on the maintainer's machine; `docs-level` means the shape follows the harness's documentation but no live run has proven it; `floor` means the harness gets the universal AGENTS.md floor and nothing richer until someone runs it.

| Harness | Rules | MCP wiring | SessionStart hook | Commands / subagents | Stamp |
|---|---|---|---|---|---|
| Claude Code (`claude`) | native (generator) or AGENTS.md floor (fallback) | `.mcp.json` (generator path), accepted servers only | `.claude/settings.json`, launcher in `.conduct-platform/hooks/` | generator path | **runtime-verified**: real installs, both profiles, at the real CLI; live MCP handshakes; the hook proven FIRING in a real session (marker test), not just written |
| Codex (`codex`) | native via the owned emitter, even with the generator down | `.codex/config.toml`, accepted servers only | `.codex/hooks.json` | owned emitter (rules, MCP, agents) | **docs-level**: the owned emitter is unit-tested and its output shape follows the docs; no live Codex run yet |
| Gemini (`gemini`) | generator | `.gemini/settings.json` | `.gemini/settings.json` (merged, never overwritten) | generator | **docs-level**: generator emission verified; no live Gemini run yet |
| Antigravity | AGENTS.md floor only (by decision) | none | AGENTS.md banner | none | **floor** |
| Everything else (Cursor, Cline, opencode, any AGENTS.md reader) | AGENTS.md floor | none (the floor has no MCP) | AGENTS.md banner | none | **floor** |

Profile coverage: both install profiles run on every harness above; the enterprise settings fragment (telemetry and feedback flows off, MCP set pinned, web tools ask-first) is written for Claude Code only today, and the generated disclosure sheet says so per harness rather than overstating.

The stamps upgrade one way: a first user running a docs-level harness and reporting back moves it to runtime-verified, the same path Claude Code took. Nothing in this table claims more than it has earned; when a claim and reality have disagreed (a hook stamp once claimed runtime verification the file write alone had earned), the fix was runtime proof first, stamp second.
