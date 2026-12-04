// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// The CLI exit code, as a pure function a test can reach (cli-impl.ts parses
// argv and calls process.exit at module load, so it cannot be imported by a
// test). Exit-code-only callers (shell scripts, CI steps) never read the JSON
// body, so every outcome they must distinguish needs its own code:
//   0  success
//   1  verification gate failed (the install was rolled back)
//   2  usage error (bad verb or input; decided in cli-impl before any run)
//   3  completed, but artifacts were skipped over conflicts (see op.conflicts)
//   4  refused: nothing written apart from settling an earlier interrupted write (corrupt state, interrupted uninstall; see errors)
// Check order matters and is singular: errors first (a refusal short-circuits
// before staging, so a refused run can never carry a REAL gate failure, and
// checking verify first would misreport a refusal as a rollback), then the
// gate, then conflicts.

import type { SetupReport } from "./setup/orchestrate.ts";

export function exitCodeFor(report: SetupReport): number {
  if (report.errors.length > 0) return 4;
  if (report.verify && !report.verify.allPass) return 1;
  if (report.op && report.op.conflicts.length > 0) return 3;
  return 0;
}
