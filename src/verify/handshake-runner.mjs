#!/usr/bin/env node
// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// The async half of the MCP handshake probe (see handshake.ts for the sync
// facade). This runs as its own subprocess because spawnSync cannot safely
// timeout a process TREE: killing a cmd.exe shim (or npx) leaves a grandchild
// server holding the stdout pipe, and spawnSync then blocks on pipe-close
// forever (found live: the suite deadlocked on the hang fixture). Here the
// server's pipes attach to THIS process, we tree-kill on every exit path, and
// our own exit is what closes the caller's pipe, deterministically.
// argv: <timeoutMs> <command> [args...]. Always exits 0 with one JSON outcome
// line on stdout: {"status":"ok"|"no-handshake"|"timeout","detail":"..."}.

import { spawn, spawnSync } from "node:child_process";

const [timeoutArg, command, ...args] = process.argv.slice(2);
const timeoutMs = Number(timeoutArg ?? 20000);
if (!command) {
  console.log(JSON.stringify({ status: "no-handshake", detail: "runner: no command given" }));
  process.exit(0);
}

const isWin = process.platform === "win32";
const quote = (a) => (/[\s"]/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a);
// .cmd shims (npx) need a shell on Windows; one command string, not an args
// array with shell:true (DEP0190). POSIX runs detached so the whole process
// group can be killed.
const child = isWin
  ? spawn([command, ...args].map(quote).join(" "), { shell: true, stdio: ["pipe", "pipe", "pipe"] })
  : spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], detached: true });

let settled = false;
function killTree() {
  try {
    if (isWin) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}
function finish(status, detail) {
  if (settled) return;
  settled = true;
  clearTimeout(timer);
  console.log(JSON.stringify({ status, detail }));
  killTree();
  process.exit(0);
}

const timer = setTimeout(
  () =>
    finish(
      "timeout",
      `no initialize response within ${timeoutMs}ms; indeterminate (slow start or first-run download), re-run with doctor`,
    ),
  timeoutMs,
);

child.on("error", (e) => finish("no-handshake", `spawn failed: ${e.message}`));
child.on("exit", (code) =>
  finish("no-handshake", `process exited (code ${code ?? "?"}) without a JSON-RPC initialize response`),
);

let buf = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      const si = msg.id === 1 ? msg.result?.serverInfo : undefined;
      if (si) finish("ok", `serverInfo ${si.name ?? "?"} ${si.version ?? ""}`.trimEnd());
    } catch {
      // not a JSON line; keep scanning
    }
  }
});
child.stderr.resume(); // drain so a chatty server cannot block on a full pipe

child.stdin.write(
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "conduct-platform-gate", version: "0" },
    },
  }) + "\n",
);
