---
name: calibrate-threat-severity
description: Build the mundane explanation first and rule it out before escalating to breach/incident/data-loss; state severity as a range with the cheap test that settles it, not a worst-case headline.
metadata:
  type: feedback
---
When a surface signal looks alarming (a possible breach, a malicious script, account compromise, data loss, corruption), do NOT lead with the worst-case label. Build the BORING explanation first, name the one cheap check that distinguishes alarming from mundane, run it, and only then state severity.

**Why:** A confident wrong "breach/incident" call is the security-flavored version of fabricated certainty — it burns trust, triggers needless incident response, and (per the ASC tough-love audit) can be performed independence rather than a real finding. An alarming read FEELS diligent but is a failure mode, not caution.

**How to apply:** Before calling something a breach, compromise or data loss: (1) write the one-sentence boring explanation (a known vendor's script, a stale doc, a cache artifact); (2) name the single check that flips the verdict; (3) run it; (4) report as "probably X — the test that settles it is Y," not "this is malicious." Calibrate severity as a range, not a worst-case headline. Same discipline as [[verify-your-theories]] and [[verify-runtime-not-code-reading]]; the inverse of [[no-reflexive-agreement]] (don't reflexively ALARM to look vigilant); the user's pushback is the signal — see [[frustration-is-diagnostic]].
