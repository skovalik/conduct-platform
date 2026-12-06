<!-- conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE). -->

# conduct-platform

**conduct-platform is my AI coding workspace, calibrated since the beginning of 2026 across many projects.** It turns a tool that vibes and vapors into one that gives you the output you actually came for, through prompt engineering, context engineering, and orchestration (plan, QA, polish), wired into one setup and portable to any AI coding tool.

Under it: operating rules that make the model plan before it codes and verify before it claims done, and layered memory so context survives between sessions, generated into each tool's native format. You start from a calibrated workspace instead of a blank prompt.

Setup does more than drop files in. It ends with a guided first run through one real research, plan, and implement loop, so you can work this way from day one. Done means you can run it yourself, not that the files landed.

[conduct](https://github.com/skovalik/conduct) does the same for Claude Code alone.

## What you get

All of this ships in the repo and runs with no external install. The companion tools in the next section are separate and optional.

- **The operating rules**: conduct's 8 Golden Rules, the Anti-Sycophancy Protocol, and the Session Memory Protocol, always loaded.
- **The thinking-and-verification corpus**: the on-demand rule files (plan before code, verify at runtime, scope discipline, and the rest), cross-linked and pulled in only when referenced, so only each rule's one-line index entry loads every session.
- **Layered memory**: three layers that keep context alive across sessions. The **index** (`MEMORY.md`) holds live state and a CONTINUE HERE pointer; the **knowledge base** (a wiki) holds compounding lessons, one page each, so a one-off becomes something the agent reuses; the **searchable store** holds everything else (wired to the recall companion if you add it). Each ships as a name-free exemplar, so the shape is there to copy from day one.
- **The close-out protocol**: one save sweep (snapshot, refresh the index, capture wiki lessons, log, reindex, flush the tracker) triggered by "save", "done", or "goodnight", so ending a session is one motion instead of six.
- **The guided first run**: a walkthrough of one real research, plan, and implement loop, with you, ending in your first session snapshot and first wiki page.
- **The cold-reviewer subagent**: a read-only, fresh-context reviewer (`.rulesync/subagents/cold-reviewer.md`).

## Companion tools (offered during setup, not bundled)

conduct-platform offers other people's tools with consent, never fetching anything silently: setup detects what you already have and offers each one, install-with-consent or skip-with-instructions, with its provenance (author, source, verified license) shown on the offer. Accepted MCP tools are wired into your harness's config; none of it is required to run the rules and memory.

**Suggested first (core):**

- **[recall](https://github.com/skovalik/aurochs-recall)** - cross-session memory: a searchable record of past work.
- **[beads](https://github.com/gastownhall/beads)** - a git-committed issue tracker for ready and in-progress work across sessions.
- **[loop](https://github.com/anthropics/claude-code/tree/main/plugins/ralph-wiggum)** - run a task or check on a recurring interval.
- **[prose-scrub](https://github.com/skovalik/aurochs-llm-scrub)** - strip LLM tells from copy before publishing.

**Offered as you hit the need (recommended):**

- **[serena](https://github.com/oraios/serena)** - symbol-level code navigation.
- **[context7](https://github.com/upstash/context7)** - up-to-date library and framework docs.
- **deep-research** - fan-out, fact-checked research (native subagents, single-agent fallback).
- **[code-review](https://github.com/anthropics/claude-code/tree/main/plugins/code-review)** - parallel review of a diff before merge.
- **[pfd](https://github.com/skovalik/perception-first-design)** - Perception-First Design, for evaluating a UI, page, or piece of copy.
- **[superpowers](https://github.com/obra/superpowers)** - disciplined TDD, debugging, and planning workflows.
- **[feature-dev](https://github.com/anthropics/claude-code/tree/main/plugins/feature-dev)** - feature work with an architecture focus.
- **[impeccable](https://github.com/pbakaus/impeccable)** - distinctive frontend design.

**Optional:**

- **[voice](https://github.com/skovalik/aurochs-voice)** - draft in your established writing voice.

## The enterprise conduct profile

For installs at work, setup asks one fork question (personal or work) and the work answer runs the **enterprise conduct** profile: a compliance interview whose first step reads the account tier off the actual account (recollections are unreliable, including the employer's), boundary rules in your always-loaded rules (internal work free; tool additions stop-and-check; anything crossing the org boundary names itself and asks), third-party companions blocked pending your organization's approval via a cleared-tools file only your org maintains, the whole MCP set gated the same way (core included), a settings fragment that turns off the vendor feedback and telemetry flows, pins the MCP set and makes web tools ask first, and a generated disclosure sheet for whoever owns AI tooling approval at your organization. Your organization's own policies outrank all of it, and personal installs are byte-identical to what they were before the profile existed (a committed snapshot proves it in CI).

## Opt-in safety settings (Claude Code)

A Claude Code install can also opt in, item by item, to four settings Claude Code enforces itself, written to the project's `.claude/settings.json`: no AI attribution in commits and pull requests, ask rules before edits to the installed rule files, ask rules before destructive git (for sessions in auto mode or with a broad git allow rule; a speed bump, not a boundary), and a deny on reading `.env` files. Each is its own yes or no, and nothing is written without one. Conduct's rules join your own in the same lists, an update that turns an item off removes what it wrote, and uninstall takes out only conduct's. An attribution line you change becomes yours on the next update; if you change one and uninstall before any update, uninstall leaves the settings file in place with a conflict, so run update first. Claude Code reads that file only in sessions started at the install root, so a session started in a folder below it runs without these rules.

## How it is shaped (three layers)

1. **Canonical source.** One tokenized, generic source: rules, commands, hooks, skills, subagents, MCP config, the memory scaffold, and name-free exemplars. Personal facts are tokens (`{{USER_NAME}}` and the like), filled per user, never assumed. It is a tokenized, name-free projection of the author's live workspace.
2. **Emission.** How the source reaches each harness. The **AGENTS.md floor** reaches every AGENTS.md-reading harness with zero per-tool work; a **generator** (rulesync) emits the richer components (rules, commands, subagents, MCP) into each harness's native layout (`.codex/`, `.claude/`). Gemini CLI gets conduct-owned files: a one-line `GEMINI.md` that imports `AGENTS.md`, and the accepted MCP servers in `.gemini/settings.json`. conduct-platform owns a minimal Codex emitter (rules, MCP, agents) and the universal AGENTS.md floor as the wired fallback: if the generator is unavailable, Codex keeps its native wiring and every other harness gets the floor. Substitution is **tokenize-last**: emit the native artifacts first, then fill token values with a per-format escaper.
3. **The engine.** conduct-platform's own, platform-agnostic value: the interactive bootstrap, the lifecycle and state engine, the dependency manifest with per-OS detection (which powers the companion-tool offers), the memory scaffold with exemplars, and the onboarding layer.

## How it works (install flow)

1. You run setup on your harness. It detects your OS, your harness, and your installed tooling (names only, never secrets), and offers the companion tools that pair well.
2. It assembles your confirmed facts and tool choices and runs the orchestrator. That emits the rules per harness (the AGENTS.md floor plus a generator, with the owned Codex emitter as a wired fallback), personalizes every token, and stages it all so your existing files are untouched until the merge.
3. The **lifecycle engine** merges the staged result into any files you already own (an existing AGENTS.md, settings.json, or config.toml is merged, never overwritten; a file that cannot be parsed is left byte-for-byte untouched and reported, never treated as empty), records everything in an out-of-band install-state record, and writes in a crash-safe order so an interrupted install is resumable or cleanly rolled back. Boundaries are tracked by content, not by in-file markers, so this does not depend on any harness's comment behavior. A verification gate then checks only the files conduct-platform installed; if it fails, the install rolls back through a real backup. Conflicts survive in the record with their direction and a named repair path, uninstall and rollback write per-operation backups with a printed restore command, a corrupt install state refuses every verb before anything is written, scripts get honest exit codes (success, gate failure, usage, completed-with-conflicts, refused), and a `doctor` verb re-verifies any install later, including handshakes of the servers you accepted, changing nothing. Install into a personal workspace folder that holds your projects, not a team repo: the rules are yours, and there is no user-level target yet. Start sessions in that folder: the startup hook does not run in a project below it. Two harnesses can share a folder: the files they share stay until the last of them is uninstalled (except an unedited memory index, which holds only seed text and goes with the install that wrote it), and uninstall backs up every file it changes first (see [docs/bootstrap-procedure.md](docs/bootstrap-procedure.md#uninstall)).
4. A guided first run walks you through one real research, then plan, then implement loop. The plan is validated by three loops: ralph ("will this work"), PFD ("will this make sense"), and the QA pipeline ("will this build"). It ends by writing your first session snapshot and wiki page with you.

## Cross-platform support

Every flagship LLM is in scope, reached through whatever harness drives it (Claude Code, Codex, Antigravity, Cursor, Cline, opencode, and more, plus local models). The only per-platform variation is graceful feature degradation (a hook-capable harness gets a native SessionStart hook; the rest get an AGENTS.md banner reminder) and an honest verification-confidence stamp per target. See [docs/coverage.md](docs/coverage.md) for the per-harness matrix and what each stamp has actually earned.

## Status

Pre-release. Built and verified cross-OS (Windows, macOS, Linux CI green): the lifecycle and state engine (standing conflicts, refusals, backups, doctor), the emission layer with a wired owned fallback, the dependency manifest with provenance and the companion-tool offer, the install profiles (personal, proven byte-identical by a committed snapshot; enterprise conduct, end-to-end at the real CLI), the full rule corpus from conduct, the onboarding layer including the compliance interview, the close-out protocol, and the orchestrator and CLI that compose the whole install (runtime-verified on Claude Code, SessionStart hook firing included). Pending: non-Claude runtime verification by the first user, and an automated one-way promote sync from the maintainer's workspace (the manual workflow is documented in [MAINTAINING.md](MAINTAINING.md)).

## License

MIT. See [LICENSE](LICENSE).
