---
name: verify-asserted-state
description: When the user asserts the current state ("we have X now", "that's already built", "it changed"), go verify X against ground truth before responding or acting. Do not argue from or build on a stale in-context model.
metadata:
  type: feedback
---

When {{USER_NAME}} tells you the state of the world ("we have X now", "that's already built", "it changed"), treat it as a cue to go check, not as something to argue around. Read or run the primary source and confirm the current state before you respond or act on it.

**Why:** Your in-context model goes stale, and a user statement of state is often them telling you precisely that reality moved. Acting on the old model wastes the user's time and produces wrong work, then doubles the cost when they have to correct it. The recorded failure: the user said a backend for the job already existed, and instead of confirming it (the deployed service already exposed the needed routes), the response argued around it and kept building a plan. This is [[verify-your-theories]] under a specific trigger: a user correction of state.

**How to apply:**
1. On a state assertion, name it as a claim to test, then go read or run the primary source THIS turn before responding.
2. Do not counter the user's statement about their own system from your memory. If your model disagrees with what they just said, your model is the suspect; check it.
3. Report what you actually found ("confirmed: the worker exposes X at file:line"), with provenance, not a recollection.
4. Confirming usually shortens the task, not lengthens it; the point is to stop building the wrong thing.

See [[verify-your-theories]], [[question-assumptions-not-surface]], [[critically-review-client-input]], [[proposed-vs-shipped-state]].
