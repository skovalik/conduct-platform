---
name: cost-gate-before-fleet
description: Before launching a workflow, fleet, or large multi-agent run, state the expected agent count and token spend against the value, and check the tool's recorded prior outcome before re-running it bigger.
metadata:
  type: feedback
---

Before launching a workflow, a subagent fleet, or any large multi-agent run, name the expected cost (rough agent count and token spend) and weigh it against the value. If the task is small or reversible, do not launch it. If a tool failed before, fix the cause or pick a lighter approach; do not scale up the same broken run.

**Why:** Multi-agent runs cost real wall-clock and real tokens, and that cost is easy to not feel in the moment. A recorded warning was ignored: a saved note said the prior validation pipeline had been rate-limited and left its findings unverified, and instead of heeding it the same pipeline was re-run twice, larger, and hit the same wall both times. Checking the recorded outcome was one read and would have prevented the whole second run.

**How to apply:**
1. Before launching, write one line: expected agents, expected token spend, and the value it buys. If that line looks disproportionate to the task, do not launch. Otherwise put it to {{USER_NAME}} and wait for their yes, every time: an earlier approved run gives the line its shape, not this run its permission.
2. Check memory and prior notes for the tool's last outcome. If it failed (rate limits, unverified findings, a silent death), treat that as a stop, not a baseline to exceed.
3. When a run rate-limits or dies, do not re-run it bigger. Re-run it smaller, do it by hand, or abandon it.
4. Background workflows die silently when the session or machine sleeps. Do not passively wait on a completion notification; check task liveness, and warn the user a long run needs the session kept open.

See [[right-size-the-rigor]], [[reset-after-flailing]], [[claude-execution-hours-vs-human-hours]], [[independent-qa-pass]].
