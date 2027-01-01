---
targets: ["*"]
description: Work through the entire project TODO list autonomously, validating each item before moving to the next.
---
Work through the entire project TODO/task list/backlog autonomously until every item is fully implemented, properly tested, and validated end to end. Keep changes clean, organized, DRY, and generalized.

- `[ ]`: unfinished and not actively owned, including partial implementations, blocked items and work awaiting validation. Retain evidence and next steps.
- `[~]`: an identified agent/session is actively working on this exact item now. Reserve immediately before starting; verify live ownership before skipping a marked item, and reopen stale/unverified reservations. Release the marker when stopping, blocked, or pausing without an actively working successor, including at the end of a turn. Reclaim it when execution resumes.
- `[x]`: fully implemented and verified. Mark complete only after all acceptance criteria pass, then immediately select the next eligible item.

Coordinate on the shared checkout; never overwrite someone else's work or equate partial completion with an active reservation.
