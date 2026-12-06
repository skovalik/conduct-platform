<!-- conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE). -->

# The conduct-platform CLI

The CLI is the deterministic applier. It is **non-interactive by design**: the
agent runs the interactive parts (confirm scope, research and confirm the
profile, inventory tooling, present the companion-tool offers and collect
consent) per [bootstrap-procedure.md](bootstrap-procedure.md), then assembles the
input below and invokes the CLI to apply it. The CLI never auto-installs an
external tool; consented external installs are the agent's to run.

## Usage

```
conduct-platform <verb> --input <input.json>
```

Run via the bin (`bin/cli.mjs`, which adds `--experimental-strip-types`), or
directly: `node --experimental-strip-types src/cli-impl.ts <verb> --input <f>`.

Verbs: `install` (default), `update` (re-applies; replaces our recorded regions
in place), `uninstall` (removes only our content), `resume` (completes a crashed
install), `rollback` (removes a partial), `rules` (re-asserts, no file changes),
`doctor` (re-runs the verification gate, including handshakes of the servers you
accepted, against an existing install; changes nothing; `committedAt` not
required).

Exit codes (checked in this order: refusal, gate, conflicts):

| Code | Meaning |
|---|---|
| `0` | Success. |
| `1` | The verification gate failed. For install-shaped verbs the install was rolled back; for `doctor` it means failing checks were found and nothing was changed. |
| `2` | Usage or input error (bad verb, unreadable input JSON, missing `committedAt`). |
| `3` | Completed, but one or more artifacts were skipped over a conflict (a user-edited region, an unparseable or diverged file). The paths are in `op.conflicts`; the skipped artifacts carry a standing-conflict flag in the record. For `doctor`, code 3 means standing conflicts exist and are named with their repair per direction, while its verified checks passed. |
| `4` | Refused: nothing was written apart from settling an interrupted write that an earlier run left (for example a corrupt install state, or an interrupted uninstall). The reason is in `errors`; a refusal short-circuits before staging, so it never carries a real gate result. |

## The input JSON

| Field | Type | Required | Meaning |
|---|---|---|---|
| `root` | string | yes | The destination root. Artifacts always land in a project-shaped layout under it (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.mcp.json`, `.claude/`, `.codex/`, `.gemini/`, `.conduct-platform/` for the hook launcher and the enterprise `cleared-tools.json`, and `memory/`), so point it at a project root. Two things land outside the root: the install state at `~/.conduct-platform/install-state.json` (see `statePath`) and uninstall backups in a `backups/` folder beside it (`~/.conduct-platform/backups/` by default). Install into a personal workspace folder that holds your projects, not a team repo: the rules are yours, and there is no user-level target yet. Start sessions in that folder: the startup hook does not run in a project below it. |
| `scope` | `"project"` \| `"global"` | yes | Recorded in the install state; it does not change emitted paths today. Use `"project"`. For Claude Code, a harness-config-dir root produces a layout the harness does not read. |
| `harness` | string | yes | The target harness: `claude`, `codex`, `gemini`, `antigravity`, or another name (others get the AGENTS.md floor). |
| `tokenMap` | object | yes | The confirmed token values (see below). Fill every token you confirmed; omit `CONTINUE_HERE` (it is seeded, not filled). |
| `tiers` | string[] | yes | Which companion tiers to consider: `core`, `recommended`, `optional`. |
| `profile` | `"personal"` \| `"enterprise"` | no | The install profile, a field on this JSON (there is no CLI flag). Omitted: a prior record's profile wins on every verb, else `personal`. An explicit profile differing from the recorded one refuses with exit `4`; the supported transition is uninstall, then reinstall. Enterprise expects the six enterprise tokens in `tokenMap` and gates third-party companions and MCP servers against `.conduct-platform/cleared-tools.json` at the root (fail-closed). |
| `acceptedTools` | string[] | no | Tool names the user consented to. Only accepted MCP tools are wired into the harness MCP config, core servers included; `[]` means nothing is accepted. The install record keeps the set, and an `update` (or `install` over a prior record) that omits the field reuses it. An install from before consent tracking has no recorded set: an update without the field leaves it unknown, wires nothing new, and says so; pass the field once to record it. |
| `hook` | boolean | no | Apply the SessionStart hook (project scope, explicit yes). At each session start it prints the CONTINUE HERE section of `memory/MEMORY.md`, and stays silent while that section is blank or still the seed; it no longer reminds about setup. On Claude Code it runs for sessions started at the root, not in a folder below it. |
| `safety` | object | no | Opt-in safety settings, Claude Code only, written to `.claude/settings.json`; each item is its own yes: `attribution: "hide"` (no AI attribution in commits and pull requests, written only when the file has no `attribution` key), `ruleFileAsk` (ask before editing the installed rule files), `gitAsk` (ask before destructive git), `envDeny` (deny reading `.env` files). Every rule each item writes is listed under "Phase 3b" in `docs/bootstrap-procedure.md`. The rules apply only in sessions started at the root. Omitted on an update: the recorded choice is reused; `{}` turns every item off, and an item turned off has what it wrote removed. On any other harness it writes nothing, with a note. |
| `keep` | string[] | no | After an interrupted install or update whose write could not be confirmed: the paths whose edited copy of conduct's text you keep as yours. Conduct then owns none of it and adds nothing there. |
| `adopt` | boolean | no | After a lost or deleted install state: record content that already matches conduct's exactly as conduct's, so uninstall removes it. Without it, content found in place stays yours. |
| `committedAt` | string | yes | The install date you confirmed. Required; the CLI never invents it. |
| `packageRoot` | string | no | Where `.rulesync/`, `payload/`, and `scaffold/` live. Defaults to the current working directory. |
| `statePath` | string | no | Override the install-state path (default `~/.conduct-platform/install-state.json`). |
| `emitRunner` | string | no | Test seam only: a runner name that fails forces the owned fallback. Leave unset in real installs. |
| `lifecycleTestHooks` | object | no | Test seam only, for in-process callers (a JSON input cannot carry functions): `beforeFileWrite` and `afterFileWrite`, each called with the path around every file write or delete that install and uninstall make. A hook that throws simulates a crash at that point. Leave unset in real installs. |
| `verifyMcp` | boolean | no | Default `true`: the gate spawns each MCP server you accepted and requires a JSON-RPC initialize handshake (a tool not yet installed, or a timeout, is an honest note, not a failure). A server found in the config that is not in the accepted set (for example one an older version wired) is listed as not started and never spawned. Set `false` only for hermetic test runs. |

### Token names

Fill the ones you confirmed; never fabricate a value:

`USER_NAME` · `ROLE_BACKGROUND` · `USER_FOCUS` · `NEUROTYPE` · `OS` · `SHELL` ·
`WORKSPACE_ROOT` · `MEMORY_PATH` · `TASK_TRACKER` · `REFERENCE_FILES` ·
`COMMIT_ATTRIBUTION` · `SCREENSHOT_PATH` · `DETECTED_TOOLING`. `CONTINUE_HERE` is
seeded (left as a placeholder), so do not put it in `tokenMap`.

## Example

```json
{
  "root": "/home/you/project",
  "scope": "project",
  "harness": "claude",
  "tokenMap": {
    "USER_NAME": "Your Name",
    "ROLE_BACKGROUND": "full-stack developer",
    "USER_FOCUS": "a web app",
    "NEUROTYPE": "neutral",
    "OS": "linux",
    "SHELL": "bash",
    "WORKSPACE_ROOT": "/home/you/project",
    "MEMORY_PATH": "/home/you/project/memory",
    "TASK_TRACKER": "beads",
    "REFERENCE_FILES": "none",
    "COMMIT_ATTRIBUTION": "single-author, no AI co-author trailer",
    "SCREENSHOT_PATH": "/tmp/shots",
    "DETECTED_TOOLING": "recall, beads"
  },
  "tiers": ["core"],
  "acceptedTools": ["recall", "beads"],
  "hook": false,
  "committedAt": "2026-06-16"
}
```

The CLI prints a JSON report: the lifecycle result, the verification gate
outcome, the companion-tool offers, whether the owned fallback was used, the
onboarding sheet, notes, and `errors` (non-empty exactly when the run refused
and wrote nothing; see exit code 4). The agent surfaces those to the user
(progressively, not all at once).
