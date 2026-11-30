---
name: fresh-session-handoff-cost
description: Past about 500K tokens, a new large task goes to a fresh session or sub-chat with a full brief; running work is never stopped for it; a handoff that costs more than staying is reported to {{USER_NAME}}.
metadata:
  type: feedback
---

When a session is past about 500K tokens, a new large task goes to a fresh session or a sub-chat with a full brief, because every step in a big session re-reads its whole context. Work already running keeps going where it is: never stop a running round to hand it off. Small follow-ups stay. If a handoff takes longer or costs more than staying would have, tell {{USER_NAME}}.

**How to apply:**
- Past about 500K, start a new large task in a fresh session or sub-chat, with a brief that names the files, what is ruled out and what done looks like.
- At a checkpoint, save and keep going; near the limit, let auto-compaction carry the session.
- After a handoff, compare the helper's tokens and time with similar work in the session, and tell {{USER_NAME}} if it was slower or costlier.
