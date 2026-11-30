---
name: contract-sweep-before-done
description: A phase is done only after a contract sweep. Every spec line checked against shipped behavior, every deviation recorded at decision time, every operational path runtime-verified or marked UNVERIFIED, and quality held to the house bar, not the letter of the spec.
metadata:
  type: feedback
---

"Done" is a claim about the contract, not about the last task in the queue. Before reporting any phase, gate, or deliverable complete, run the contract sweep. It is one pass, four checks, and it is part of the work, not overhead after it.

**How to apply:**
1. Re-read the governing spec end to end against the shipped artifact, line by line, especially sections you were not implementing when you wrote the code. A line is satisfied, deviated (recorded), or open. No fourth state.
2. Record every deviation at the moment you decide it, however small. No materiality threshold: the reader judges significance, never the writer.
3. Runtime-verify every operational path you built, or print UNVERIFIED beside its name in the completion report. A path that needs a second process, a crash, or elapsed time to prove still needs proving; unverifiable today is sayable today.
4. Hold the output against the house's best comparable shipped work and ask: would this be mistaken for it? If not, iterate or say why iterating is wrong. Pipelines and skills are instruments; invoking each once is compliance, and compliance is not the bar.
5. Visual work is also swept across widths (phone, tablet, desktop), pixel densities, a second browser engine, and every page or component that uses a part you changed, not only the one you were looking at.
Never grade your own artifact with reduced instruments; an evaluation with its calibration removed is leniency installed. Independent scoring or the full instrument set, or the score does not count. Related: [[verify-your-theories]], [[follow-plans-exactly]], [[independent-qa-pass]], [[proposed-vs-shipped-state]].
