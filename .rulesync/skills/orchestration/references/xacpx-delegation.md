# Delegating through xacpx MCP

Use the single authorized AutoDev delegation surface: xacpx MCP. The canonical architecture is documented in `docs/xacpx-subagent-delegation.md`. Discover actual callable names and schemas through the current role's active interface; do not assume a particular provider or Code Mode wrapper.

## Task operations

- `provider_eligibility`: inspect the canonical fresh-child allocation verdict and immediate capacity for a declared delegated role. This is an advisory read, not a reservation or a settings change. Continue to use the ordinary delegation tools for actual admission. Its `recovery` is null unless this coordinator has unresolved executions. When a delegation is refused with `ORCHESTRATION_RECOVERY_REQUIRED`, read it instead of retrying: `retrying` settles by itself after `nextAttemptAt`; `independent_work` leaves work that does not overlap the listed `cwd`s available; `operator_required` needs the stated evidence from an operator, whom you should tell. You cannot clear it.
- `delegate_request`: delegate a bounded task to a configured `targetAgent`, with the full `task` and absolute `workingDirectory`. Set `role`, `groupId`, or `parallel` only when supported and appropriate. When exact routing is requested and the tool schema supports it, set `routingConstraint: { provider, model? }`; this constrains only this child, never shared priorities, and cannot bypass Router admission.
- `delegate_batch`: dispatch multiple independent tasks together using `tasks`; each carries the same request fields. Inspect each admission result independently. For native MCP Tasks, use the single-request operation as advertised instead.
- `task_watch`: follow the returned opaque task ID; use `mode: "until_attention_or_terminal"` and a bounded timeout appropriate to the task. One watch waits at most 45 seconds whatever `timeoutMs` asks for, and reports the wait it applied as `timeoutMs`; `timeout` means the task is still running. Continue from the returned `nextAfterSeq`, which returns only events you have not seen. `toolActivity` says whether a running worker is using tools; `references/recovery.md` says how to act on it. The reply leaves out the prompt and earlier events; a terminal watch already includes the result.
- `task_get`: recover or inspect a known task when necessary; do not fetch again after a terminal watch already supplied the output.
- `task_cancel`: cancel only an owned task when cancellation is actually justified, not merely because a watch timed out.
- Respond to confirmation or worker questions using the applicable authorized coordinator operations and the returned task context. Never approve an action beyond the user's authorization.

When the client supports MCP Tasks, use its advertised task execution and lifecycle operations for native handles. Otherwise use the xacpx task operations above. Do not substitute provider-private delegation APIs, create competing children, or bypass missing authorization. If xacpx is not exposed to a role that requires it, report the capability blocker.

## Peer messaging

- Use `agent_list` to discover a relevant owned target. Send only actionable corrections or genuinely unblocking questions; do not send status polls or acknowledgements.
- `agent_send` admits asynchronously. Generate a fresh opaque `messageId` for each intentional message, and reuse it with precisely the same request only to recover an ambiguous admission. Admission does not prove delivery.
- Use `agent_message_get` with that identity and a bounded timeout when the outcome matters; `notify` retains terminal status and `result` retains a bounded final response. External hosts do not receive unsolicited completion prompts. Do not resend merely because a wait timed out. A lost queued message is cancelled; an uncertain dispatch must be reconciled before any replacement is considered.
- Prefer auto/queue; only request interrupt if waiting would materially harm the task. Never assume same-turn steering is supported.

## Efficient execution

Batch independent delegations when supported. Keep tool output and reads bounded; prefer targeted discovery, avoid repeating evidence already in context, and choose semantic, structural, language-aware, or source inspection according to the question and available capabilities. Wait for meaningful task events rather than repeatedly polling; timeout does not mean failure.

Use the authorized workspace file and command interfaces. File access remains subject to the configured workspace and role boundaries; never use another interface to circumvent a denial.
