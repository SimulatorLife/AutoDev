---
name: autodev-session-diagnostics
description: AutoDev-only. Diagnose session, delegation, routing, tool exposure, permission, telemetry, and runtime failures from authoritative live or recorded evidence. Use when an AutoDev session or subagent stalls, misbehaves, or has missing or inconsistent capabilities.
---

# AutoDev session diagnostics (AutoDev development only)

Diagnose what the system actually recorded, not what code or documentation says should happen. Establish the relevant execution architecture, trace the defect to its owner, fix it there, and prove the correction.

Use `autodev-request-capture` for offline wire-request reproduction. For current architecture, consult `docs/autodev-console-target-state.md` and `docs/xacpx-subagent-delegation.md`. Use `autodev-router-mcp` when a diagnosis needs a provider-routing change before an authorized reproduction; that skill owns Router settings and exact-provider routing, while this skill owns evidence gathering and failure diagnosis. For Codex-specific probes and historical rollout/bridge evidence, consult [references/codex-and-legacy-diagnostics.md](references/codex-and-legacy-diagnostics.md) only when applicable.

## 1. Obtain authoritative evidence

In an authorized AutoDev repository orchestrator session, use the internal `autodev` MCP first. These tools read the existing authenticated Control API and diagnostics engine; they do not maintain a second report parser or store.

- Call `list-recent-sessions` when the relevant session ID is unknown.
- Call `get-session-diagnostics` for one session or thread. Start with default summary fields; request `includeFailures`, `includeEfficiency`, `includeItems`, or `includeEvents` only when they answer a specific question.
- Call `get-recent-session-scan` to compare bounded fleet-level outcomes or find related failures.
- Call `list-hook-denials` for permission and PreToolUse denial patterns.
- Call `get-session-investigation-comparison` with before/after session IDs to compare observed investigation metrics. It fetches both reports itself; do not save JSON files and run a local comparison script.

The Control API contract excludes prompt bodies and credentials. Its deployment version and coverage still matter: distinguish historical Codex records from current pinned ACP sessions and XACPX task lifecycle. Do not assume every provider produces the same records.

If the AutoDev MCP is unavailable, run the same operations through the Runtime CLI (`pnpm autodev -- operations ...` from the repository):

```bash
autodev operations list-recent-sessions --limit 10
autodev operations get-recent-session-scan --limit 10
autodev operations get-session-diagnostics --session-id <id> --include-failures true
```

Add `--json` for machine-readable output and `--filter-output <keys>` (for example `delegation,aggregates.toolCallsTotal`) to keep the result bounded.

### Did the orchestrator delegate?

Read `delegation` on the session report, or on each fleet-scan row, with `totals.delegation` for the fleet. It counts the orchestrator's `xacpx` delegation calls (`delegationCalls`, `delegationCallsByTool`), its `task_watch` cycles, all of its MCP calls (`orchestratorMcpCalls`) and the ones outside `xacpx` (`inlineMcpCalls`). It also lists each delegated task with its role, state and `terminal` flag. Prefer `statusSource: "coordinator"` (the XACPX coordinator record) over `"rollout"` (the last state a call result reported). Only root threads count. Codex Desktop MCP calls are read from `item_completed` `McpToolCall` events, so encrypted `exec` cells do not hide them; do not parse rollout files by hand. `coverage: "not_covered"` (and `aggregates.toolCallsCoverage: "not_covered"`, `toolCallsTotal: null`) means no rollout recorded the session's calls, as for native ChatGPT and MiniMax Code sessions: treat that as unknown, not zero.

The former `session-trace.ts` and `investigation-compare.ts` skill scripts now live as AutoDev MCP operations. The remaining scripts are isolated development probes, not normal session-reporting paths: use `mcp-probe.ts`, `rule-loading-probe.ts`, or `git-write-access-probe.ts` only when their specific startup, rule-loading, or write-boundary question requires a controlled throwaway environment.

If the available engine does not cover the active execution path, name the gap and obtain evidence from the owning Runtime or authorized telemetry surface instead of inventing a result.

## 2. Evidence map

| Question | Authoritative evidence to seek |
| --- | --- |
| What happened, and when? | Session and turn lifecycle records; stable session/task identity |
| Which provider/model served the work? | Pinned session allocation and recorded provider attribution |
| Was delegation admitted and completed? | Coordinator-owned xacpx task lifecycle, admission, progress, and terminal result |
| Were expected tools, skills, prompts, and permissions exposed? | Actual role-scoped inventory, execution contract, permission decisions, and observed calls |
| Why did a tool or action fail? | Owning tool/server error, policy decision, and transport diagnostics |
| Was telemetry emitted, captured, and attributed? | Producer events, traces, logs, metrics, and documented correlation |
| Is the running system healthy and current? | Runtime health, service/process identity, deployed version, and drift |
| Is the issue isolated or systemic? | Comparable session/fleet evidence with coverage and missingness |

Discover available evidence through the active authorized interface. A root tool inventory does not prove a child's exposure; an installed MCP binary does not prove authorization or successful invocation through the actual role and gateway. Never use global inventory as child-ownership proof.

## 3. Investigate proportionately

- Pin the session, workspace, role, provider/model, deployment version, and relevant time range.
- Compare actual behavior with the canonical execution and permission contract. Verify both expected access and prohibited access, including provider parity.
- For changes to delegation tool exposure, check both the model-visible tool inventory and a role-authorized XACPX request. Tie lifecycle claims to the XACPX task record. When the host owns an unobservable tool inventory, report that limit separately from the observed gateway route.
- Trace failures across the owning boundaries: allocation, session lifecycle, delegation, tool discovery, permissions, execution, telemetry, and presentation.
- Check deployment drift before attributing behavior to checkout changes; prefer focused, bounded evidence and avoid repeated reads.
- Compare investigation costs by information capability (semantic discovery, structural analysis, language-aware analysis, source inspection) when observed. Retain originating tool identity. Existing diagnostic fields are implementation-specific; do not invent generic fields or claim unobserved counts. Missing observations are not zero.
- A timeout, absent telemetry, or empty transcript is not proof that a task failed or did not execute.

### Workspace admission refusals

When a local `filesystem` or `xacpx` call reports `The home directory and its ancestors are never a workspace`:

- Treat it as a workspace admission refusal, not a generic transport outage. Determine whether the rejected workspace came from an explicit `AUTODEV_MCP_WORKSPACE` or the MCP server's launch directory. If session evidence does not distinguish them, keep the source unknown.
- For local MCP clients, `runtime/src/mcp/gateway-client.ts` defers an inadmissible launch directory and resolves a workspace from MCP Roots when the host provides them. Without an admissible root, the refusal is intentional. Check the launch context and `roots/list` before attributing the error to backend availability.
- Restore the trusted binding at its owner: launch the client inside the intended workspace, set `AUTODEV_MCP_WORKSPACE` from an authorized execution context, or have the host advertise the project through MCP Roots. Do not infer a project from `$HOME`, broaden the workspace policy, or use native file or shell tools to bypass a repository-required MCP boundary. If no authorized workspace is available, report the blocker and stop workspace-scoped work.
- Verify the boundary with `runtime/tests/gateway-client.test.ts` (rootless refusal and MCP Roots admission) and `runtime/tests/gateway-local-admission.integration.test.ts` when its integration prerequisites are available. Passing the rootless-refusal test does not establish that a particular host supplies MCP Roots or a valid workspace.

## 4. Reproduce, fix, verify

Use hermetic reproductions first; isolate provider/session/workspace state and fake external services where feasible. Use an authorized live probe only when necessary, without interrupting unrelated work. Verify the regression test fails before the fix and passes afterward; run proportionate validation against an identified repository state.

Record observed evidence, owning cause, change, validation, deployment requirements, and unresolved gaps. Never print credentials or raw prompts, restart shared services without authorization, bypass permissions, or claim successful provider parity based only on configuration.
