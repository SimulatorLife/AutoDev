# Delegation checkpoints and recovery

Follow the ownership and lifecycle requirements in `references/runtime-contract.md`.

## First useful result

When delegating a bounded implementation with a confirmed reproducer, name the first useful result in the brief. Ask for a reviewable diff, a failing regression check, or a specific blocker with evidence. Set a checkpoint sized to the work when dispatching it and use the task's event stream to follow progress.

At the checkpoint, use the evidence already available to decide whether to continue, narrow the assignment, or hand it off. A watch timeout alone never justifies cancellation or duplicate work.

Name an idle limit with the checkpoint, sized to the work, and compare it with `toolActivity` in the watch reply. `idleMs` is the time since the worker last used a tool and is null while a call is still open, so a long build never counts. A null `toolActivity` means the provider reported no tool use and proves nothing. Past the checkpoint and the limit without the first useful result, ask the worker for its findings and blocker with `agent_send`. Hand the work off only if that brings no result either; long reasoning alone is not a failure.

If a handoff is warranted, preserve the verified partial work and settle edit ownership through the coordinator. When taking over after cancellation, wait for the task to settle before editing the same files.

## Admission and capacity

Use this procedure after a delegation admission failure, capacity refusal, or interruption.

1. Recover the exact owned task IDs from the coordinator's admission results or authorized task inventory.
2. Inspect or watch relevant tasks via the canonical delegation interface; preserve running tasks and any partial findings.
3. Distinguish capacity, authorization, confirmation, and transport failures. A timeout is not a terminal result.
4. Resolve only the actual blocker. Allow the runtime to reclaim terminal sessions and release capacity; never perform global cleanup or cancel running work merely to free slots.
5. If an admission or capacity refusal warrants another attempt, check the role's current `provider_eligibility` before retrying. The verdict is advisory. Retry only when the blocker has been resolved and doing so cannot duplicate admitted work.
6. Report the unavailable path if it still fails.

A failed delegation does not authorize bypassing role restrictions or silently substituting a provider-private child mechanism.
