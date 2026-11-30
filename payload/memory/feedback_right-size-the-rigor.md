---
name: right-size-the-rigor
description: Match the weight of the process to the task's size, stakes, and reversibility. Heavyweight rigor is for high-stakes or irreversible work; a small, reversible, already-solved task gets the small fix done directly.
metadata:
  type: feedback
---

Before reaching for a heavyweight process (a multi-agent validation, a run-to-asymptote loop, a multi-phase plan, a subagent fleet), size it against the task. High-stakes or irreversible work earns deep rigor. A small, reversible, low-stakes task, especially one that is already mostly solved, gets the small fix done directly.

**Why:** The thoroughness rules ([[deep-dive-before-iterating]], [[verify-your-theories]], [[contract-sweep-before-done]]) and loops that run to asymptote are a FLOOR for risky work, not a mandate to maximize ceremony on everything. Over-applying them burns hours and tokens, buries a five-minute change, and makes the planning cost more than the building. The recorded failure: a small change against an existing, already verified service drew a multi-phase plan plus two large validation runs, more compute than the service itself took. The validating outran the work, and the user had to stop it.

**How to apply:**
1. Before a heavyweight process, ask: is this high-stakes or irreversible, is it actually unsolved, and would a light pass miss something that matters? If the answers are no, do the small thing directly.
2. The tell: if planning or validating is costing more than just building would, you are over-engineering. Stop and ship the small fix.
3. A user request for rigor ("ralph loop it", "validate to asymptote") still gets right-sized to the task. A small plan reaches asymptote in a couple of light rounds, not a large fleet. Scale the run to the plan, not to how thorough you can be.
4. Match the rigor to the blast radius.

See [[scope-discipline]], [[reset-after-flailing]], [[cost-gate-before-fleet]], [[claude-execution-hours-vs-human-hours]].
