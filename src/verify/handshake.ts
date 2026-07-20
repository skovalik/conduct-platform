// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// MCP stdio handshake probe. The suite that shipped the first release verified
// emission and merging but never spawned a wired MCP command, so an unrunnable
// launch command shipped clean; this closes that gap. The gate is synchronous,
// so this is a sync FACADE over an async runner subprocess
// (handshake-runner.mjs): spawnSync cannot safely timeout a process TREE (a
// shell shim or npx dies but its server grandchild keeps the stdout pipe open,
// and spawnSync then blocks on pipe-close forever; found live when the suite
// deadlocked on the hang fixture). The runner owns the server's pipes,
// tree-kills on every exit path, and always exits with one JSON outcome line,
// so the caller's pipe always closes.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";

export type HandshakeStatus =
  | "ok" // initialize answered with serverInfo
  | "no-handshake" // process exited without a JSON-RPC initialize response: bad wiring
  | "timeout" // no response inside the bound: indeterminate (slow start or first-run download)
  | "not-on-path"; // launch command not resolvable: wired, but the tool is not installed yet

export interface HandshakeOutcome {
  status: HandshakeStatus;
  detail: string;
}

// A server entry found in an emitted MCP config file.
export interface WiredServer {
  name: string;
  command: string;
  args: string[];
  source: string; // the config file the entry came from
}

const RUNNER = join(dirname(fileURLToPath(import.meta.url)), "handshake-runner.mjs");

// Can the command be launched at all? Absolute or relative paths are checked on
// disk; bare names are resolved via where/which, NEVER by running the tool (a
// server binary given --version would just start serving and hang).
export function resolvesOnPath(command: string): boolean {
  if (/[\\/]/.test(command)) return existsSync(command);
  const probe =
    process.platform === "win32"
      ? spawnSync("where.exe", [command], { stdio: "ignore", timeout: 10000 })
      : spawnSync("which", [command], { stdio: "ignore", timeout: 10000 });
  return probe.status === 0;
}

// Send initialize, read the response, via the runner subprocess. The runner
// enforces the timeout itself and always exits; the outer spawnSync timeout is
// only a belt over a runner that could not even start.
export function mcpHandshake(
  command: string,
  args: string[],
  timeoutMs: number = 20000,
): HandshakeOutcome {
  if (!resolvesOnPath(command)) {
    return {
      status: "not-on-path",
      detail: `${command} not found on PATH; wired, but the tool is not installed yet`,
    };
  }
  const r = spawnSync(process.execPath, [RUNNER, String(timeoutMs), command, ...args], {
    encoding: "utf8",
    timeout: timeoutMs + 10000,
    maxBuffer: 8 * 1024 * 1024,
  });
  // The outcome is the runner's last stdout line (the server's own output never
  // reaches us; its pipes belong to the runner).
  for (const line of (r.stdout ?? "").split("\n").reverse()) {
    const t = line.trim();
    if (!t) continue;
    try {
      const o = JSON.parse(t) as HandshakeOutcome;
      if (o && typeof o.status === "string") return o;
    } catch {
      // not an outcome line; keep scanning
    }
  }
  return {
    status: "no-handshake",
    detail: `handshake runner produced no outcome (exit ${r.status ?? "?"})`,
  };
}

function plainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

// Collect the wired servers from emitted config files: mcpServers (JSON configs)
// and mcp_servers (Codex TOML). Unparseable or absent files are skipped; the
// truth is what is on disk, not what was staged.
export function wiredServersIn(files: string[]): WiredServer[] {
  const out: WiredServer[] = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    if (!existsSync(file)) continue;
    let obj: Record<string, unknown>;
    try {
      const raw = readFileSync(file, "utf8");
      if (lower.endsWith(".json")) obj = JSON.parse(raw) as Record<string, unknown>;
      else if (lower.endsWith(".toml")) obj = parseToml(raw) as Record<string, unknown>;
      else continue;
    } catch {
      continue;
    }
    for (const topKey of ["mcpServers", "mcp_servers"]) {
      const sub = obj[topKey];
      if (!plainObject(sub)) continue;
      for (const [name, v] of Object.entries(sub)) {
        if (!plainObject(v) || typeof v.command !== "string") continue;
        const args = Array.isArray(v.args) ? v.args.filter((x): x is string => typeof x === "string") : [];
        out.push({ name, command: v.command, args, source: file });
      }
    }
  }
  return out;
}
