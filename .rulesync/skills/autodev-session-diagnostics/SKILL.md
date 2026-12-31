---
name: autodev-session-diagnostics
description: AutoDev-only. Diagnose session, delegation, routing, tool exposure, permission, telemetry, and runtime failures from authoritative live or recorded evidence. Use when an AutoDev session or subagent stalls, misbehaves, or has missing or inconsistent capabilities.
---

# AutoDev session diagnostics (AutoDev development only)

Diagnose what the system actually recorded, not what code or documentation says should happen. Establish the relevant execution architecture, trace the defect to its owner, fix it there, and prove the correction.

Use `autodev-request-capture` for offline wire-request reproduction. For current architecture, consult `docs/autodev-console-target-state.md` and `docs/xacpx-subagent-delegation.md`. Use `autodev-router-mcp` when a diagnosis needs a provider-routing change before an authorized reproduction; that skill owns Router settings and exact-provider routing, while this skill owns evidence gathering and failure diagnosis. For Codex-specific probes and historical rollout/bridge evidence, consult [references/codex-and-legacy-diagnostics.md](references/codex-and-legacy-diagnostics.md) only when applicable.

## 1. Obtain authoritative evidence

Use the internal `autodev` MCP for admitted operations. Detailed session diagnostics require the trusted local CLI or authenticated Control API read authority; repository and orchestrator role alone do not authorize access to private session records. Where a gateway session is granted them, `list-delegated-tasks` and `get-delegated-task-lookup` read only the tasks its own binding admitted, as metadata and counts; the detailed reports below stay refused there. The following canonical diagnostic operations share the Runtime engine; they do not maintain a second report parser or store.

- Call `list-recent-sessions` when the relevant session ID is unknown.
- Call `get-session-diagnostics` for one session or thread. Start with default summary fields; request `includeFailures`, `includeEfficiency`, `includeItems`, or `includeEvents` only when they answer a specific question.
- Call `get-recent-session-scan` to compare bounded fleet-level outcomes or find related failures.
- Call `list-delegated-tasks` for the newest delegated tasks with totals by status, then `get-delegated-task-lookup` for one of them. With `includeDiagnostics` a gateway session also gets, for a completed fresh Codex task, token and operation counts, the hook denials by policy, and `investigation`: files read, searches and code-context calls before the first edit. Compare two tasks by looking up both. `partial` counts are a lower bound; `unavailable` is unknown, not zero.
- Call `list-hook-denials` for permission and PreToolUse denial patterns.
- Call `get-session-investigation-comparison` with before/after session IDs to compare observed investigation metrics. It fetches both reports itself; do not save JSON files and run a local comparison script.

Detailed diagnostic reports can contain redacted excerpts. Redaction is not authorization, and a detailed report is not metadata-only. Its deployment version and coverage still matter: distinguish historical Codex records from current pinned ACP sessions and XACPX task lifecycle. Do not assume every provider produces the same records.

Use the same canonical Runtime CLI operation from the AutoDev repository only in an explicitly authorized local CLI context. A gateway-bound CLI remains scoped; changing transports cannot grant access:

```bash
pnpm autodev -- operations list-recent-sessions --limit 10
pnpm autodev -- operations get-recent-session-scan --limit 10
pnpm autodev -- operations get-session-diagnostics --session-id <id> --include-efficiency true --include-failures true
pnpm autodev -- operations list-hook-denials --since-days 7
pnpm autodev -- operations get-session-investigation-comparison --before-session-id <before-id> --after-session-id <after-id>
pnpm autodev -- operations list-delegated-tasks --limit 20
pnpm autodev -- operations get-router-status
```

Add `--json` for machine-readable output and `--filter-output <keys>` (for example `delegation,aggregates.toolCallsTotal`) to keep the result bounded. Use the authenticated Console Usage view as an authorized alternative when available. If neither surface is available, identify the missing diagnostic capability; do not bypass role or workspace restrictions, invoke an unverified shell command, or infer a successful observation.

The fleet scan uses the same newest bounded identity cohort as `list-recent-sessions`. Check `totals.rolloutSessionsObserved`, `tokenSessionsObserved`, and `routerSessionsObserved` before comparing metrics: null means unobserved, never zero. Native lifecycle-only sessions can still have authoritative coordinator task or child Router evidence. Task totals count recorded distinct identities, not an inferred amount of unobserved work.

### Did the orchestrator delegate?

Read `delegation` on the session report, or on each fleet-scan row, with `totals.delegation` for the fleet. It counts the orchestrator's `xacpx` delegation calls (`delegationCalls`, `delegationCallsByTool`), its `task_watch` cycles, all of its MCP calls (`orchestratorMcpCalls`) and the ones outside `xacpx` (`inlineMcpCalls`). It also lists each delegated task with its role, state and `terminal` flag. Prefer `statusSource: "coordinator"` (the XACPX coordinator record) over `"rollout"` (the last state a call result reported). Only root threads count. Codex Desktop MCP calls are read from `item_completed` `McpToolCall` events, so encrypted `exec` cells do not hide them; do not parse rollout files by hand. `coverage: "not_covered"` (and `aggregates.toolCallsCoverage: "not_covered"`, `toolCallsTotal: null`) means no rollout recorded the session's calls, as for native ChatGPT and MiniMax Code sessions: treat that as unknown, not zero.

The skill's scripts are isolated development probes, not normal session-reporting paths: use `mcp-probe.ts`, `rule-loading-probe.ts`, or `git-write-access-probe.ts` only when their specific startup, rule-loading, or write-boundary question requires a controlled throwaway environment.

If the available engine does not cover the active execution path, name the gap and obtain evidence from the owning Runtime or authorized telemetry surface instead of inventing a result.

## 2. Evidence map

| Question                                                       | Authoritative evidence to seek                                                             |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| What happened, and when?                                       | Session and turn lifecycle records; stable session/task identity                           |
| Which provider/model served the work?                          | Pinned session allocation and recorded provider attribution                                |
| Was delegation admitted and completed?                         | Coordinator-owned xacpx task lifecycle, admission, progress, and terminal result           |
| Were expected tools, skills, prompts, and permissions exposed? | Actual role-scoped inventory, execution contract, permission decisions, and observed calls |
| Why did a tool or action fail?                                 | Owning tool/server error, policy decision, and transport diagnostics                       |
| Was telemetry emitted, captured, and attributed?               | Producer events, traces, logs, metrics, and documented correlation                         |
| Is the running system healthy and current?                     | Runtime health, service/process identity, deployed version, and drift                      |
| Is the issue isolated or systemic?                             | Comparable session/fleet evidence with coverage and missingness                            |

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

- Treat it as a workspace admission refusal, not a generic transport outage. Determine whether the rejected workspace came from an explicit `AUTODEV_MCP_WORKSPACE`, an MCP client root, or the server's launch directory. If session evidence does not distinguish them, keep the source unknown.
- Unless the process received a Runtime-issued grant or explicit `AUTODEV_MCP_WORKSPACE`, local MCP clients that advertise Roots resolve `roots/list` before using an otherwise admissible launch directory, so the client's selected workspace can scope tool discovery and calls. A nonempty refused root set does not fall back to a different directory. Empty or unavailable Roots can use an admitted launch directory only before a Roots binding has been established.
- Antigravity's documented MCP configuration has a global `~/.gemini/config/mcp_config.json` and a workspace-local `<workspace>/.agents/mcp_config.json`; its stdio `cwd` field sets the server's launch directory ([Antigravity MCP docs](https://antigravity.google/docs/mcp/)). The IDE's Roots behavior is unqualified, so do not assume that selecting a folder makes it available to a global MCP process. When Roots are not provided, restore the trusted binding at its owner with an explicit workspace-local `cwd` or `AUTODEV_MCP_WORKSPACE` value from authorized context.
- A folder selected by the user is authorized, but the gateway still needs that path through trusted launch context or MCP Roots. Do not infer a project from `$HOME`, broaden workspace policy, or use native file or shell tools to bypass a repository-required MCP boundary. If the selected path is not available to the gateway, report the context handoff gap rather than claiming the user lacks authorization.
- Verify the boundary with `runtime/tests/gateway-client.test.ts` (Roots-over-cwd precedence, rootless refusal, and fallback before binding) and `runtime/tests/gateway-local-admission.integration.test.ts` when its integration prerequisites are available. Passing local tests does not establish that a particular host supplies MCP Roots or the selected workspace.

## 4. Reproduce, fix, verify

Use hermetic reproductions first; isolate provider/session/workspace state and fake external services where feasible. Use an authorized live probe only when necessary, without interrupting unrelated work. Verify the regression test fails before the fix and passes afterward; run proportionate validation against an identified repository state.

Record observed evidence, owning cause, change, validation, deployment requirements, and unresolved gaps. Never print credentials or raw prompts, restart shared services without authorization, bypass permissions, or claim successful provider parity based only on configuration.
