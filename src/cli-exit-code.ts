// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Lives outside cli-impl.ts because that file calls process.exit at module load,
// which a test cannot import safely. The conflict code is a fallback for callers
// that check exit status without reading the JSON report.

import type { SetupReport } from "./setup/orchestrate.ts";

export function exitCodeFor(report: SetupReport): number {
  if (report.verify && !report.verify.allPass) return 1;
  if ((report.op?.conflicts.length ?? 0) > 0) return 3;
  return 0;
}
