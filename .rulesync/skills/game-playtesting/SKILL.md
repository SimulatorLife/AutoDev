---
name: game-playtesting
description: Trigger only when asked to execute, play, run, or simulate a game (e.g. "play ten episodes", "run a playtest batch", "simulate this level"). Covers launch authorization, capability preflight, launch idempotency, bounded execution, and factual evidence handoff. Not for analyzing, scoring, comparing, or publishing recorded sessions; use playtest-analysis for analysis, and not for ordinary code changes.
targets: []
---

# Game Playtesting

Execute one explicitly authorized bounded gameplay workflow and hand off its evidence. This skill owns running play, not interpreting it.

## AutoDev tool invocation

Use only the Playtest MCP operations authorized and exposed to the current role through its active tool interface. Discover callable names and schemas there; dotted `playtest.*` names describe operations, not invocation syntax. Do not infer availability from another agent's inventory or probe unrelated/global servers. If the required scoped operations are unavailable, report the capability blocker and stop.

## Trigger

Use this skill only for an explicit request to execute, play, run, or simulate a target game: a bounded run in which an agent plays from what the screen shows.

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

## Workspace and grant authorization gate

Runtime has one execution mode, `autonomous-visual`: an agent plays the game from what the screen shows. One Playtesting grant per workspace, approved by an operator in Workspaces, permits it and caps what it may spend.

- Workspace enablement alone is not run approval. A code-implementation request does not authorize gameplay: do not run merely because this task asked for code. Before playtest.run, require explicit exact operator authorization for the workspace and launch source.
- Launch only under the grant that playtest.capabilities reports as in force: its grantId, revision, permitted inputs, and limits. You cannot approve, widen, or revoke a grant.
- Launch only a source reported ready: `commit` (the workspace's current commit) or `working-tree`. A game already served at a URL is started by an operator in Console, never by an agent. Until Runtime can build and start a game in its sandbox, both agent sources are refused as unavailable; report that and stop.
- The session records what it was launched from. A session played at a URL stays Build unknown / Commit not applicable; never inherit this AutoDev checkout's HEAD or any other game's HEAD.
- A refused or not-ready request is a typed refusal. Report it; never look for another way to run.
- Never fabricate or relax a grant, origin, sandbox, request budget, capabilityRevision, build SHA, or trusted actor/session identity. The permissions and evidence contract is in docs/playtesting-target-state.md. The role receives only its trusted workspace-bound session context; the general Control API token, provider API keys, and analyst-only credentials are not available for forwarding.

## Workflow

1. Establish the assigned workspace, launch source, persona, exact operator approval, goal/focus, and budget. If authorization or the assigned payload is missing, do not run.
2. Call playtest.capabilities and copy capabilityRevision unchanged into the launch request. Require readiness.status = ready, a grant, and launchSources[<source>].status = ready. Check each limit against the grant's. If anything is not ready, the grant is missing or revoked, or capabilityRevision changed, report the typed reasons and stop.
3. Build exactly one versioned PlaytestLaunchRequest (schema autodev-playtest-launch-v2): workspaceId, requestId, capabilityRevision, launchSource ({kind:"commit"} or {kind:"working-tree"}), persona (first-time-player, readme-informed-player, or exploratory-stress-tester), verbatim areasOfFocus (or null), and limits: episodeCount, wallTimeMs, inputsPerEpisode, toolCallsPerEpisode, modelCostUsdCentsPerEpisode, artifactBytesPerEpisode, launchAttemptsPerEpisode. A request may only lower the grant's limits. The request carries no other fields.
4. Same-request idempotency applies. For a new request, generate one unique 1-128 character requestId from letters, digits, dot, underscore, colon, or hyphen. For recovery, preserve the exact original requestId and immutable payload; never create a replacement ID. Keep the exact launchRequest until acceptance is confirmed. If a POST outcome is uncertain, call playtest.lookupRequest using the same ID; retry only the identical payload after not-found. After a not-found receipt, re-submit the exact stored payload only. If the exact payload or authorized recovery action is unavailable, stop and ask the parent.
5. Call playtest.run with launchRequest. Use bounded playtest.wait calls for status. To stop, inspect playtest.activeRuns in the same trusted workspace and cancel only the server-generated batch ID; cancellation is partial evidence, never a game outcome.
6. Read playtest.listEpisodes/readEpisode/readWindow only to confirm completeness and report factual evidence/failures. Preserve all returned event/frame references. Do not analyze, score, or critique the play.
7. Hand off evidence IDs to the parent. Analysis stays separate: the operator triggers analysis in Console; `playtest-analyst` independently reviews completed evidence through its read-only role.

## Explicit evidence/report format

- Workspace & build authorization: workspace ID; launch source; grant ID and revision, input permissions, readiness and limits; the build Runtime recorded, or Build unknown / Commit not applicable.
- Run configuration: persona, verbatim areasOfFocus, Runtime-resolved policy/model identity, limits, and assignment inventory. Do not invent a policy revision.
- Execution: batch/run/episode IDs, recorded status/counts/duration, and completeness.
- Authoritative trace & evidence locators: actual trace/frame/step locators and integrity hashes returned by Runtime.
- Observed anomalies & failures: only recorded facts (crashes, timeouts, browser/screenshot failures, Smart-direct refusals, missing evidence).
- Handoff: evidence IDs to the parent; analysis is independently requested through Console, never by this role.

## Gotchas

- A gameplay loss, DNF, or crash is an observation, not automatically a bug.
- A screenshot is evidence only when the approved Runtime browser driver actually captured and linked it; never fake frames.
- Do not critique the play inside this skill; that crosses into playtest-analysis.
- A code task alone never authorizes play. Require explicit exact operator approval.
- Never ask for more than the grant's limits. docs/playtesting-target-state.md owns the authorization and evidence contract.
