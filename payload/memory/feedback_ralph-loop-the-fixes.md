---
name: ralph-loop-the-fixes
description: Adversarially verify the FIXES a hardening pass introduces, not just the original draft — a fix can itself be a new blocker.
metadata:
  type: feedback
---

When a plan or design is hardened via a ralph-loop (or any adversarial pass), the fixes that pass INTRODUCES are new, unverified text: run a second, TARGETED pass on them.

**Why:** the first pass verifies the DRAFT; the fixes are written AFTER it, so they are the least-scrutinized, highest-risk part — and confirmation bias makes you trust your own corrections. For consent-critical or multi-system surfaces the yield is real.

**How to apply:** after folding a hardening pass's findings, run ONE targeted adversarial pass over just the newly-introduced fixes (a single fresh-context reviewer by default, far cheaper than a full loop; one finder per fix only for consent-critical or multi-system work, after a cost line and {{USER_NAME}}'s yes, see [[cost-gate-before-fleet]]). Converging signal = fewer findings + a softened verdict (BLOCK → buildable-with-fixes). Stop when the residual risk shifts from DESIGN to implementation-fidelity — that is caught at build time by the check gates + a code-review of the diff, not by another plan pass. Related: [[verify-your-theories]], [[contract-sweep-before-done]], [[independent-qa-pass]].
