<!-- conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE). -->

# conduct-platform

**conduct-platform is my AI coding workspace, calibrated since the beginning of 2026 across many projects.** It turns a tool that vibes and vapors into one that gives you the output you actually came for, through prompt engineering, context engineering, and orchestration (plan, QA, polish), wired into one setup for Claude Code, Codex, Gemini CLI, or any tool that reads `AGENTS.md`.

Under it: operating rules that tell the model to plan before it codes and verify before it claims done, and layered memory so context survives between sessions, generated into each tool's native format. You start from a calibrated workspace instead of a blank prompt.

Setup does more than drop files in. It ends with a guided first run through one real research, plan, and implement loop, so you can work this way from day one. Done means you can run it yourself, not that the files landed.

## What you get

All of it ships in this repository. The companion tools further down are separate and optional.

- **Operating rules, always loaded**: the 8 Golden Rules, the Anti-Sycophancy Protocol, the Session Memory Protocol, and a one-line index of the rule corpus.
- **The rule corpus, on demand**: 43 short rule files in `memory/` (plan before code, verify at runtime, scope discipline and the rest), cross-linked and read only when referenced, so only their index lines load every session.
- **Layered memory**: `memory/MEMORY.md` holds live state under CONTINUE HERE, `memory/sessions/` holds session snapshots, and `memory/wiki/` holds lessons worth reusing, one page each. A searchable store holds everything else if you add the recall companion. The index starts from a seed, and the sessions and wiki folders each hold a name-free example.
- **Session continuity (opt-in)**: a startup hook prints your CONTINUE HERE section when a session starts, so it picks up where the last one stopped. On Claude Code it also runs after a compaction.
- **The close-out sweep**: "save", "done", "goodnight" or "close out" runs one sweep (snapshot, refresh the index, capture wiki lessons, log, reindex, flush the task tracker). Claude Code also gets it as a `close-out` command.
- **Two subagents** on Claude Code and Codex: `cold-reviewer`, a read-only reviewer with fresh context, and `deep-research`, which fans research out to subagents.
- **The guided first run**: eight steps (nine on the enterprise profile) on one real task of yours, from research and a plan checked three ways to the implementation, your first snapshot and wiki page, and a close-out.

## Getting started

You need Node.js 22.6 or later, npm, git, and the agent you want to set up. On Windows the startup hook runs through bash, which Git for Windows includes.

Clone the repository and install its dependencies:

```
git clone https://github.com/skovalik/conduct-platform.git
cd conduct-platform
npm ci
```

1. Open your agent in the `conduct-platform` folder and ask it to set you up by following [docs/bootstrap-procedure.md](docs/bootstrap-procedure.md).
2. Answer its questions: where to install, whether the install is personal or for work, a few facts about you (each one confirmed; web search stays off unless you turn it on), which companion tools you want, whether to add the startup hook, and on Claude Code which safety settings to turn on. Nothing is written before you confirm.
3. It runs the CLI (`node bin/cli.mjs install --input <file>`), which writes the files, checks them and reports. Start your sessions in the folder you installed into.

Install into a personal workspace folder that holds your projects, not into a team repository: the rules are yours, and there is no user-level install yet.

The first install downloads the rule generator (rulesync 16.9.1) through `npx`. If it cannot run, a built-in fallback takes over: Codex and Gemini CLI still get their own files, and every other harness, Claude Code included, gets `AGENTS.md`.

Later changes also run from the `conduct-platform` folder. For a newer version, pull the repository and run `npm ci`, then ask your agent for `update`. `doctor` re-checks an install without changing it, and `uninstall` removes it. [docs/cli.md](docs/cli.md) lists every verb and the input the CLI takes.

## What an install writes

| Path | What it holds |
|---|---|
| `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` | The operating rules, in the files your agent reads: `CLAUDE.md` and `AGENTS.md` on Claude Code, `AGENTS.md` on Codex and the rest, and on Gemini CLI a one-line `GEMINI.md` that imports `AGENTS.md` |
| `memory/` | The memory index, the example session and wiki pages, and the 43 rule files |
| `.claude/`, `.codex/`, `.gemini/settings.json`, `.mcp.json` | Commands, subagents, the startup hook, the safety settings and MCP servers, as your harness supports them and you accepted them |
| `.conduct-platform/` | The startup hook's launcher, and on the enterprise profile `cleared-tools.json` |
| `~/.conduct-platform/install-state.json` | The record of what conduct wrote |
| `~/.conduct-platform/backups/` | A backup of every file that uninstall or rollback changes |

A file you already have is merged into, never overwritten, and one that cannot be parsed is left exactly as it is and reported. conduct owns only what it wrote: text or a config entry you had before stays yours, and uninstall removes only conduct's part. An install made with an earlier version, 0.1.0 included, cannot tell the two apart, so its uninstall can remove text of yours that matched conduct's; the backup holds it, and uninstall prints the restore command.

## Support by harness

| Harness | Rules | What else it gets | Verified |
|---|---|---|---|
| Claude Code | `CLAUDE.md` | commands, subagents, accepted MCP servers, the startup hook, the safety settings, the enterprise settings | runtime-verified |
| Codex | `AGENTS.md` | subagents, accepted MCP servers, the startup hook once you trust the folder and the hook | docs-level |
| Gemini CLI | `GEMINI.md`, importing `AGENTS.md` | accepted MCP servers and the startup hook; Gemini CLI loads all of it only in a folder you trust | docs-level |
| Antigravity, Cursor, Cline, opencode and any other `AGENTS.md` reader | `AGENTS.md` | the rules only | floor |

Runtime-verified means installed and exercised in the real harness on the maintainer's machine. Docs-level means the files follow the harness's documentation and source, with no live run yet. [docs/coverage.md](docs/coverage.md) has the full matrix.

## Companion tools

Setup offers these one at a time, starting with the core set. Your agent installs one only after you say yes, and the CLI never installs an external tool. Each offer shows the tool's author, source and license. MCP servers you accept are wired into Claude Code, Codex or Gemini CLI, and the install check, `update` and `doctor` each start them once to check them. recall, prose-scrub, pfd and voice are mine; the rest come from Anthropic and other authors.

**Core:**

- **[recall](https://github.com/skovalik/aurochs-recall)**: cross-session memory, a searchable record of past work (an MCP server; needs Python).
- **[beads](https://github.com/gastownhall/beads)**: a git-committed issue tracker for ready and in-progress work across sessions.
- **loop**: run a task or a check on a recurring interval.
- **[prose-scrub](https://github.com/skovalik/aurochs-llm-scrub)**: strip LLM tells from copy before publishing (needs Python).

**Recommended, offered when you need one:**

- **[serena](https://github.com/oraios/serena)**: symbol-level code navigation (an MCP server; needs uvx).
- **[context7](https://github.com/upstash/context7)**: current library and framework docs (an MCP server, run through npx).
- **[code-review](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/code-review)**: parallel review of a diff before merge.
- **[pfd](https://github.com/skovalik/perception-first-design)**: Perception-First Design, for evaluating a UI, a page or a piece of copy.
- **[superpowers](https://github.com/obra/superpowers)**: disciplined TDD, debugging and planning workflows.
- **[feature-dev](https://github.com/anthropics/claude-plugins-official/tree/main/plugins/feature-dev)**: feature work with an architecture focus.
- **[impeccable](https://github.com/pbakaus/impeccable)**: distinctive frontend design.

**Optional:**

- **[voice](https://github.com/skovalik/aurochs-voice)**: draft in your own writing voice (an MCP server; needs Python).

## The enterprise profile

For installs at work, setup asks one question, personal or work. Work runs the enterprise conduct profile:

- A compliance interview that starts by reading your plan and organization off the account itself (`/status` and the account settings), since recollections of a tier are unreliable, the employer's included.
- Boundary rules in your always-loaded rules: internal work is free, adding a tool stops to check, and anything that crosses the organization's boundary names itself and asks.
- Third-party companions and MCP servers, the core set included, stay blocked until your organization lists them in `.conduct-platform/cleared-tools.json`, a file only it maintains.
- On Claude Code, a settings fragment that turns off telemetry, error reporting, non-essential traffic, the feedback survey and the feedback command, pins the MCP servers to the cleared set, and makes WebFetch and WebSearch ask first. Other harnesses get no fragment yet.
- A disclosure sheet (`memory/enterprise_disclosure-sheet.md`) for whoever approves AI tools at your organization.

Your organization's own policies outrank all of it. A personal install gets none of it: the install check confirms the enterprise content is present exactly when the profile says so, and a committed snapshot of a personal install's 47 files fails CI on any change until someone refreshes it on purpose.

## Opt-in safety settings (Claude Code)

A Claude Code install can turn on four settings that Claude Code applies itself, each its own yes or no, written to `.claude/settings.json` in the install folder:

- **Hide AI attribution** in commits and pull requests (written only when the file has no `attribution` key).
- **Ask before edits to the rule files** the install wrote (7 rules).
- **Ask before destructive git** (`push`, `reset --hard`, `clean`) through the Bash and PowerShell tools (16 rules). They matter in sessions in auto mode or with a broad git allow rule; they are ask rules, so you can still approve the command.
- **Deny reading `.env` files** at any depth.

conduct's rules sit beside yours in the same lists, an item you turn off has its rules removed, and uninstall takes out only conduct's. Claude Code reads this file only in sessions started in the install folder, so a session started in a subfolder runs without these rules. The ask and deny rules were checked in Claude Code 2.1.337; hidden attribution was not ([docs/coverage.md](docs/coverage.md)). [Phase 3b](docs/bootstrap-procedure.md#phase-3b-the-safety-offer-claude-code-only) lists every rule.

## How it works

Three layers:

1. **One canonical source**: rules, commands, hooks, subagents, the MCP config and the memory scaffold, with personal facts as tokens (`{{USER_NAME}}` and the like). It is a name-free projection of the author's live workspace.
2. **Emission**: a generator (rulesync) writes each harness's native files. conduct writes Gemini CLI's files itself and owns a Codex emitter and the `AGENTS.md` floor as the fallback. Tokens are filled last, escaped for each file format.
3. **The engine**: the procedure your agent follows and the CLI it runs. The CLI asks nothing; it applies what the agent assembled.

What the CLI does on every run:

- It builds everything in a staging folder, then merges it into yours.
- It records what it wrote and writes that record last, so an interrupted install can be finished with `resume` or removed with `rollback`.
- It checks only what it wrote (no unfilled tokens, links resolve, no secret-shaped values, and a handshake with each MCP server you accepted), and rolls the install back if the check fails.
- It skips a file you edited or one it cannot parse, reports the conflict and names the repair; `doctor` repeats the check later without changing anything.
- Its exit codes tell a script what happened: 0 done, 1 check failed, 2 bad input, 3 done with conflicts, 4 refused.

Two harnesses can share a folder: the files they share stay until the last of them is uninstalled.

## Status

Version 0.1.0 is tagged, and `main` has moved past it ([CHANGELOG.md](CHANGELOG.md), Unreleased): MCP servers wired only on a yes, Gemini CLI loading the rules, session continuity, conduct owning only what it wrote, and the Claude Code safety settings. CI runs the typecheck, the tests and a real generator run on Windows, macOS and Linux.

Known limits:

- Only Claude Code has been run end to end. Codex and Gemini CLI stay docs-level until someone runs them and reports back.
- If the rule generator cannot run, a Claude Code install gets only `AGENTS.md`, which Claude Code 2.1.337 does not load.
- There is no user-level install, and Claude Code applies the startup hook and the safety settings only in sessions started in the install folder.
- The rule corpus reaches this repository by a manual promote from the maintainer's workspace ([MAINTAINING.md](MAINTAINING.md)).

## License

MIT. See [LICENSE](LICENSE).
