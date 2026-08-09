<!-- conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE). -->

# Changelog

All notable changes to conduct-platform. The release helper (`scripts/release.mjs`) refuses to ship a version that has no section here.

## Unreleased

- Fixed uninstall deleting user-owned values: ownership of JSON/TOML keys now derives from what the merge actually did, never from the desired list. A key that collided at install (the user already owned it, on the path or an ancestor or descendant) is disowned in the record, so uninstall keeps the user's value; a re-install keeps ownership of equal values. Uninstall additionally verifies owned values against the recorded write before deleting: a value the user changed is left in place and flagged; a record predating recorded values refuses attribution with the repair path named (update first, then uninstall); a file we own nothing in is never rewritten (formatting and TOML comments survive). Credit: the collided-key deletion was found by MaximusCub (PR 2); the divergence check extends the same principle to post-install edits.
- Fixed silent data loss on unparseable configs: a non-empty destination file that fails to parse (a trailing comma in a hand-edited settings or MCP config is enough) is now a CONFLICT, preserved byte-for-byte, reported, and flagged in the record, on both the merge and the key-removal paths for JSON and TOML. The old behavior treated it as an empty base and wiped the user's content while reporting a normal merge. Found by an external contributor's report (MaximusCub, PR 1); reimplemented on the record-aware merge with the conflict flowing into the standing-conflict record shape.
- Conflict outcomes now survive in the install record (schema 3, stamped on every write): per-artifact standing-conflict flags carry their direction (install vs uninstall), prior entries seed the record at ledger-open so a crash mid-update no longer destroys ownership data, a conflicted uninstall retains the unresolved entries so a repaired re-run can finish, and the verification gate skips flagged files (a marker-shaped string in a file the run deliberately did not touch can no longer flip a conflict-skip into a rollback). Refusals gained a real channel: a corrupt install state now refuses every verb through `SetupReport.errors` before anything is staged or written, instead of silently acting on an empty fallback state.
- The integration layer: an orchestrator (`src/setup/orchestrate.ts`) and CLI (`bin/cli.mjs`) that compose detection, emission (rulesync with the owned Codex + AGENTS.md-floor fallback), tokenize-last across the emitted files plus corpus and scaffold, a staging-to-destination lifecycle merge that never clobbers, and a verification gate scoped to only the installed files; verb dispatch (install / update / uninstall / resume / rollback / rules).
- Companion-tool offer (`buildToolOffers` + `effectiveMcpServers`): per-tool install metadata and a progressive, tiered offer; accepted MCP tools are wired into the harness MCP config.
- Native SessionStart hook for hook-capable harnesses (launcher installed to a conduct-owned dir, referenced by absolute path, merged into the harness config), with the AGENTS.md banner for the rest.
- CI generator guard (`scripts/ci-generator-check.mjs`): a required step that runs the real generator and fails if it falls back, so a broken primary path cannot silently degrade.
- Fixed a Windows generator bug: `npx` (a `.cmd` shim) was spawned without a shell and always threw EINVAL, so the emit silently fell back on Windows; the real path is now runtime-verified for Claude and Codex.
- CLI input-schema doc (`docs/cli.md`).
- README rewritten in the author's voice; the maintainer PII scrub is no longer described anywhere in the public repo.
- Bootstrap and lifecycle procedure doc (the interactive, provenance-checked install brain).
- Post-install verification gate (no leftover tokens, no residual markers, links resolve, no secret-shaped values).
- The SessionStart hook script and cross-OS polyglot launcher.
- MAINTAINING.md (the one-way promote model, the contributor model, the release process) and DESIGN.md.
- Full conduct rule corpus seeded into `payload/memory/`; operating-rules expanded to the full always-loaded payload.
- Fixed the serena MCP launch command to `uvx --from serena-agent` (the shipped `git+serena` is not a parseable requirement and could never start; found by the first user install).
- Fixed the recall MCP wiring in the manifest and the canonical `mcp.json`: launch via the `recall-mcp` console script (shipped by recall 0.2.0 and newer). The bare `recall` command defaults to its `search` subcommand and never serves MCP.
- Fixed the voice MCP wiring the same way: launch via the `voice-mcp` console script (shipped by voice 0.2.0 and newer); the bare `voice` command is the CLI and never serves MCP. Wiring handshake-verified on the home harness.
- The verification gate now spawns each wired MCP server and requires a JSON-RPC initialize handshake (`mcp-servers-handshake`): a launch command that exits without answering fails the gate, while a tool not yet on PATH or an indeterminate timeout is an honest note. This is the check whose absence let three unrunnable launch commands ship. Opt out per run with `verifyMcp: false` (hermetic tests do).
- New `doctor` verb: re-runs the gate, including the handshakes, against an existing install's recorded artifacts without changing anything, so dead wiring shows up in one command.
- Uninstall now deletes a file the install created once removing our content leaves it empty, and folds up the directories that emptied with it, instead of leaving 2-byte husks; merged-into user files are still only edited, and the preserve backstop is unchanged.
- MCP server entries are owned as whole subtrees (`mcpServers.<name>`; `mcp_servers` in TOML) and an empty object now counts as an owned leaf key, so an `env: {}` we wrote can no longer survive uninstall as an orphaned stub.
- `update` can now repair its own previously written JSON/TOML values: the install record stores the exact object merged in (`recordedJson`), so an owned key whose on-disk value is still our prior write is replaced in place, while a user-edited value is preserved and reported as the collision it actually is. Previously a shipped-wrong value was mislabeled a user collision and was unfixable short of uninstall + install. Records from older installs stay add-only and say so.
- CLI doc corrected: `scope` is recorded but does not change emitted paths; project scope is the supported path, and a harness-config-dir root emits a layout Claude Code does not read.

## 0.0.0

- Initial foundation: the lifecycle and state engine (out-of-band record, marker-free regions, per-format merge), the emission layer (AGENTS.md floor plus rulesync, tokenize-last), the dependency manifest with per-OS detection and the installer, the owned Codex and Antigravity emitters, the transfer and onboarding layer, the honest coverage matrix, and the cross-OS CI workflow.
