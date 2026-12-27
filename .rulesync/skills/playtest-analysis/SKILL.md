---
name: playtest-analysis
description: Trigger only when asked to review, interpret, diagnose, or verify an existing recorded gameplay session or trace (e.g. "analyze this playtest", "analyze this existing trace", "was this run confusing"). Owns the 8-step evidence-grounded review procedure, null-safe evidence rules, and experiment proposals. Not for executing/playing/simulating a game (use game-playtesting) or for ordinary code changes or GitHub issue creation.
targets: []
---

# Playtest Analysis

Turn a recorded gameplay session into an evidence-linked review, not an unsupported fun verdict. This skill owns interpreting play; it does not run episodes and does not publish issues.

## AutoDev tool invocation

Use only the Playtest MCP analysis operations authorized and exposed to the current role through its active tool interface. Discover callable names and argument schemas there. Dotted names (for example `playtest.prepareReview`) describe operations, not invocation syntax; resource listing does not enumerate tools. Report missing required capabilities rather than invoking shell, filesystem, network, or another role's capabilities.

## Strict `submitDiscoveryReview` shape

`playtest.submitDiscoveryReview` rejects unknown keys. Required inputs are `episodeIds`, `packetId`, `packetArtifactId`, `packetSha256`, `chronologicalSummary`, `observations`, `interpretations`, `alternativeExplanations`, `crossSessionContext`, and `experiments`. `episodeIds` are the sessions the packet covers, the same list given to `playtest.prepareReview`.

- Each observation, interpretation, alternative explanation, and cross-session context claim is exactly `{hypothesisId, status, text, evidenceRefs}`, with `status` either `hypothesis` or `not-observed`. Provide at least one observation and at least one interpretation; `alternativeExplanations` may be empty.
- A cross-session context claim compares the packet's sessions, so it cites evidence from at least two of them. `crossSessionContext` is empty for a one-session packet.
- Each experiment is exactly `{hypothesis, falsifier, controls, budget, evidenceRefs}`; `experiments` may be empty.
- Runtime derives provenance, author, version, and timestamps; do not submit them. There is no score, metric, finding, or verified-bug field.

Runtime rejects a submission when a claim cites evidence outside the prepared packet, or a cross-session claim cites fewer than two of its sessions.

## Trigger

Use this skill when the request is to review, interpret, diagnose, or verify an existing recorded gameplay session or trace (e.g. "analyze this existing trace", "why did the player get stuck in episode 17").

Do not use this skill for:

- Executing, playing, or simulating a game -- that is game-playtesting.
- Fixing code, game logic, metrics, or configuration -- ordinary coding skills apply instead; this skill never rewrites evaluation rules or source.
- Creating or publishing a GitHub issue -- publication goes through the root orchestrator's existing GitHub integration, never this skill directly.

### Negative trigger examples

Do not trigger for requests such as:

- "play ten episodes of the target game" (execution/simulation task, use game-playtesting)
- "run a playtest batch" (execution/simulation task, use game-playtesting)
- "fix this code so the build passes" (source code repair, use standard engineering skills)
- "file a GitHub issue for this bug" (root issue publication)

## Non-goals

- No single-number 0-100 "fun" score, and no substituting model confidence or win rate for an experience score.
- No running or modifying gameplay; use only the evidence the runner already produced.
- No GitHub issue creation -- propose findings/hypotheses only.

## Workspace authorization gate

Inspect only evidence that Runtime returns for the explicitly authorized workspace. Reject cross-workspace data access and unverified traces. A session of a URL target has no known build; say so instead of naming one.

## The 8-step review procedure

Full normative detail: docs/playtesting-target-state.md section 8 ("Analysis").

1. Obtain and verify the frozen critic input. Call `playtest.prepareReview` once, with every selected session, first. Its packet holds one entry per session in `packet.episodes`, earliest assigned first, and `packet.measures`, the observational measures' values over all of them. Check each entry's workspace, target, and policy identity, completeness, selected-window reasons, source-trace hash, and omitted/missing artifacts. The packet is the citation boundary for the submission; do not substitute ad hoc trace reads or cite evidence that is absent from it. Name missing evidence instead of filling it in.
2. Reconstruct decisions in context. For each sampled key moment: before-state, player-visible rules/alerts, visible alternatives, chosen action, stated intention/prediction (if collected), and the visible after-state.
3. Separate observations from interpretations. The recorded steps and frames establish what happened; you suggest why it may be a problem, against the target game's own goals, not universal norms.
4. Evaluate both interesting and routine play. Sample abnormal moments and representative ordinary phases; distinguish agent weakness, capture or timing limits, intended difficulty, and actual usability defects.
5. Handle experience dimensions honestly. Describe what the cited evidence shows about a dimension, or say it is unsupported; never emit a score or placeholder category.
6. Stay inside the supplied sessions. One session cannot establish a trend, a population estimate, or a difference between builds. Do not compute your own rates across sessions.
7. Propose discriminating experiments. For each high-value concern: competing causes, a minimal test, controls, budget, and what would refute the theory. Request execution via the root; you cannot run it yourself.
8. Publish an evidence-linked review artifact with `playtest.submitDiscoveryReview`, carrying the exact packet ID, packet artifact ID, and SHA-256 from step 1 -- see references/session-review.md. Never produce a GitHub issue directly.

## Required report sections

Every review covers: provenance/coverage, chronological episode summary, authoritative metrics (only facts Runtime recorded, such as step counts and termination, and `packet.measures` quoted as reported, never recomputed), scored experience dimensions (each null with its reason; describe evidence instead), evidence-linked observations, alternative explanations, cross-session context (only from the packet's sibling sessions, in `crossSessionContext`; a one-session packet supplies none), testable hypotheses/experiments (or a reason none is recommended), an evidence-status decision (`hypothesis` or `not-observed`), and suggested follow-up. Sections without their own input field belong in the chronological summary or the claim they support.

A review without evidence locators is invalid, not a successful empty report. Every summary, claim, and experiment must name a packet-specific fact supported by its locators (for example an outcome, step, phase, selected action, or visible value). A valid citation attached to generic prose does not make the text evidence-grounded. If the packet cannot support a claim, remove it or state it as not observed.

## Null-safe evidence and scores

- Insufficient evidence is null, never a mid-scale category.
- Reviews are hypothesis-only and accept no scored dimension field.
- Distinguish not observed (no evidence either way) from evidence that a goal was not met.

## Human validation (conditional)

Human judge/validation data is an optional input, not a separate skill. Read references/human-validation.md only when the task supplies or requests human PXI/miniPXI labels or preference data; otherwise label cohorts as unvalidated-synthetic and do not claim a human-proxy result.

## Gotchas

- Never cite an event/step/episode ID you did not actually retrieve; a nonexistent or irrelevant citation invalidates the claim, not just the score.
- A dominant-strategy win or an agent's poor play is not automatically a design flaw -- rule out player competence first.
- Do not equate surprise with confusion, loss with frustration, or predictability with boredom.
