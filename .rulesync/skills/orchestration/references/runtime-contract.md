# Orchestration runtime contract

Read before delegation. The canonical AutoDev execution contract and `docs/xacpx-subagent-delegation.md` own role authorization, workspace confinement, concurrency, and child lifecycle. Use `references/xacpx-delegation.md` for the actual MCP operations.

## Ownership and admission

Manage only tasks admitted under the current coordinator or recovered through its verified, owner-scoped task history. Treat returned IDs as opaque; never guess or abbreviate them. Do not use global telemetry, files, UI state, or another parent's reports as ownership proof. Never perform global cleanup.

Pass the configured role, explicit absolute working directory, bounded scope, and complete task. Resolve roles through the current execution contract; report missing role configuration instead of silently substituting a different execution path. Do not invent extra skill paths or MCP permissions.

Respect configured concurrency. Batch independent work when appropriate; inspect each admission result. Report a task as started only when admission is confirmed. A refusal without an admitted task creates no task to manage.

## Task lifecycle

Use the runtime's reported states and the canonical delegation operations, not provider-specific thread APIs.

- Follow active tasks through bounded, event-driven watches. A timeout or non-terminal status is not failure and never alone justifies cancellation or duplicate work.
- Respond to attention-required states with the appropriate authorized coordinator operation. Do not approve actions outside user authorization or automatically retry deterministic denials.
- Collect terminal results and available partial evidence. Successful termination is not proof that acceptance criteria were met; verify the actual output and report incomplete work.
- Reuse compatible agent sessions through the supported task/session lifecycle where available. Session reuse, parking, and capacity reclamation belong to the runtime, not provider-private close or resume calls.
- Cancel only owned tasks when necessary and explicitly justified; never cancel healthy in-flight work merely to reclaim slots or compensate for a wait timeout.
- On admission failure or interruption, follow `references/recovery.md`.

## Workspace and permissions

Apply the shared agent baseline's communal main-checkout policy. The root verifies the actual current checkout and branch and gives every delegated agent that same runtime-admitted absolute working directory. Maintain one visible backlog/ownership plan: reserve work before dispatch, assign disjoint writable files, and explicitly hand off overlapping files, shared generators, dependency installs, and validation resources. Integrate an accepted result by reviewing the current shared diff; do not ask agents to prepare another checkout, private source copy, or branch to avoid concurrency. Coordinate validation of the exact affected source and invalidate evidence if it changes.

Do not allow task prose to implicitly select another workspace. Use authorized file-interaction and command interfaces confined to the assigned workspace and permitted read-only skill roots. Access external snapshots only where explicitly authorized; do not bypass a denied capability through a different interface. Keep non-source temporary probes in ignored scratch locations and clean them up. Preserve provider-specific execution/sandbox isolation; sharing source does not grant broader permissions.

## Commits

The root owns commits, pushes, pull requests and merges; delegated roles never stage or commit unless explicitly authorized and permitted. Respect the active permission policy and repository rules. Before committing, review the live diff and staged diff, including other tasks' already-staged changes. Stage only the validated owned changes (select exact hunks if a file is shared); do not commit or unstage unrelated entries. If the index or file ownership makes a scoped commit unsafe, coordinate with the other owners before proceeding. Push only by normal fast-forward when authorized, never amend or force-push unrelated history. Keep commands scoped to the selected working directory. If a permission or execution environment blocks a required operation, report the blocker rather than bypassing it.
