---
name: game-playtesting
description: Trigger only when asked to execute, play, run, or simulate a game (e.g. "play ten episodes", "run a playtest batch", "simulate this level"). Covers visual-target authorization, capability preflight, launch idempotency, bounded execution, and factual evidence handoff. Not for analyzing, scoring, comparing, or publishing recorded sessions; use playtest-analysis for analysis, and not for ordinary code changes.
targets: []
---

# Game Playtesting

Execute one explicitly authorized bounded gameplay workflow and hand off its evidence. This skill owns running play, not interpreting it.

## AutoDev tool invocation

Use only the Playtest MCP operations authorized and exposed to the current role through its active tool interface. Discover callable names and schemas there; dotted `playtest.*` names describe operations, not invocation syntax. Do not infer availability from another agent's inventory or probe unrelated/global servers. If the required scoped operations are unavailable, report the capability blocker and stop.

## Trigger

Use this skill only for an explicit request to execute, play, run, or simulate a target game: a bounded Smart-directed visual run against an approved browser target.

### Negative trigger examples

Do not use this skill for:

- Reviewing, scoring, interpreting, or comparing an existing session; that belongs to playtest-analysis.
- Fixing code, game logic, or configuration; use ordinary engineering skills.
- Filing or triaging a GitHub issue; that is a separately authorized root step.
- Asking the Console to analyze an existing result; that belongs to playtest-analysis.
- "fix this code so the build passes"
- "analyze this existing trace"
- "score the difficulty curve"
- "file a GitHub issue for this bug"

## Workspace and target authorization gate

Runtime has one execution mode, `autonomous-visual`: an agent plays the approved browser target from what the screen shows.

- Workspace enablement alone is not run approval. A code-implementation request does not authorize gameplay: do not run merely because this task asked for code. Before playtest.run, require explicit exact operator authorization for the workspace and target.
- Use only the active Workspaces-approved visual target: exact targetId, targetRevision, approvalId, origin, permitted inputs, and per-episode limits.
- The target is a URL, not a build. It stays Build unknown / Commit not applicable; never inherit this AutoDev checkout's HEAD or any other game's HEAD.
- A refused or not-ready request is a typed refusal. Report it; never look for another way to run.
- Never fabricate or relax a target approval, origin, sandbox, capture policy, request budget, capabilityRevision, build SHA, or trusted actor/session identity. The permissions and evidence contract is in docs/playtesting-target-state.md. The role receives only its trusted workspace-bound session context; the general Control API token, provider API keys, and analyst-only credentials are not available for forwarding.

## Workflow

1. Establish the assigned workspace, target, exact operator approval, goal/focus, and budget. If authorization or the assigned payload is missing, do not run.
2. Call playtest.capabilities and copy capabilityRevision unchanged into the launch request. Require modeReadiness["autonomous-visual"].status = ready, targetStore = available, and selected target eligibility = supported. Verify target revision/approval/origin/input permissions and each limit against the approved target. If status is not ready, the target is unsupported or revoked, or capabilityRevision changed, report the typed blocker and stop.
3. Build exactly one versioned PlaytestLaunchRequest (schema autodev-playtest-launch-v1): mode=autonomous-visual, workspaceId, requestId, capabilityRevision, targetId, policyId=`smart-direct`, verbatim areasOfFocus (or null), and limits: episodeCount, maxStepsPerEpisode, wallTimeMs, smartRequestsPerEpisode, smartTokensPerEpisode, screenshotCountPerEpisode, artifactBytesPerEpisode. Each limit must be within its approved ceiling. The request carries no other fields.
4. Same-request idempotency applies. For a new request, generate one unique 1-128 character requestId from letters, digits, dot, underscore, colon, or hyphen. For recovery, preserve the exact original requestId and immutable payload; never create a replacement ID. Keep the exact launchRequest until acceptance is confirmed. If a POST outcome is uncertain, call playtest.lookupRequest using the same ID; retry only the identical payload after not-found. After a not-found receipt, re-submit the exact stored payload only. If the exact payload or authorized recovery action is unavailable, stop and ask the parent.
5. Call playtest.run with launchRequest. Use bounded playtest.wait calls for status. To stop, inspect playtest.activeRuns in the same trusted workspace and cancel only the server-generated batch ID; cancellation is partial evidence, never a game outcome.
6. Read playtest.listEpisodes/readEpisode/readWindow only to confirm completeness and report factual evidence/failures. Preserve all returned event/frame references. Do not analyze, score, or critique the play.
7. Hand off evidence IDs to the parent. Analysis stays separate: the operator triggers analysis in Console; `playtest-analyst` independently reviews completed evidence through its read-only role.

## Explicit evidence/report format

- Workspace & build authorization: workspace ID; target ID/revision/approval ID/origin/input permissions/readiness/ceilings; Build unknown / Commit not applicable.
- Run configuration: verbatim areasOfFocus, Runtime-resolved policy/model identity, limits, and assignment inventory. Do not invent a policy revision.
- Execution: batch/run/episode IDs, recorded status/counts/duration, and completeness.
- Authoritative trace & evidence locators: actual trace/frame/step locators and integrity hashes returned by Runtime.
- Observed anomalies & failures: only recorded facts (crashes, timeouts, browser/screenshot failures, Smart-direct refusals, missing evidence).
- Handoff: evidence IDs to the parent; analysis is independently requested through Console, never by this role.

## Gotchas

- A gameplay loss, DNF, or crash is an observation, not automatically a bug.
- A screenshot is evidence only when the approved Runtime browser driver actually captured and linked it; never fake frames.
- Do not critique the play inside this skill; that crosses into playtest-analysis.
- A code task alone never authorizes play. Require explicit exact operator approval.
- Never relax an approved limit. docs/playtesting-target-state.md owns the authorization and evidence contract.
