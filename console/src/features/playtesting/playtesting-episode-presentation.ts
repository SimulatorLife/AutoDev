import { type PlaytestEpisode, playtestEpisodeSymptoms, type PlaytestGameOutcomeKind } from "@simulatorlife/autodev-core";
import React from "react";

import { NOT_OBSERVED_LABEL, NOT_OBSERVED_STATUS, StatusBadge } from "../../components/status/StatusBadge.ts";
import {
    buildLabel,
    executionModeLabel,
    executionStateLabel,
    executionStateTone,
    gameOutcomeBadgeLabel,
    launchSourceLabel,
    playerLabel
} from "./playtesting-labels.ts";

const LOOP_GUARD_STOP_REASON = "loop-guard" as const;

export function executionSourceSummary(episode: Pick<PlaytestEpisode, "executionProvenance" | "launchSource">): string {
    const { source } = episode.executionProvenance;
    const repository = source.repository ? ` · ${source.repository}` : "";
    return `${launchSourceLabel(episode.launchSource)}${repository} · ${buildLabel(source)}`;
}

/**
A recorded duration, in the unit the product uses.

The measurement arrives as a float with sub-millisecond precision, and
"38412.29625000013 ms" is not a number a reader can use: it is the
measurement's own precision printed without restraint. A duration is
rounded to the millisecond it was measured in and grouped, so that
109,429 ms reads as the hundred and nine seconds it is, and an
unmeasured duration says so rather than showing a zero.
*/
export function durationLabel(milliseconds: number | null): string {
    if (milliseconds === null) return NOT_OBSERVED_LABEL;
    return `${Math.round(milliseconds).toLocaleString("en-US")} ms`;
}

/**
Execution disposition and the game's outcome remain separate dimensions.

The termination reason is part of the badge because the episode state
alone cannot say which limit cut a truncated episode short, nor that the
runtime refused the episode's action.
*/
export function executionStatusBadge(status: PlaytestEpisode["status"], terminationReason?: string | null): React.JSX.Element {
    return React.createElement(StatusBadge, {
        status: executionStateTone(status, terminationReason),
        label: executionStateLabel(status, terminationReason)
    });
}

export function gameOutcomeBadge(value: PlaytestGameOutcomeKind): React.JSX.Element {
    const variant = value === "win" ? "valid" : value === "unknown" ? NOT_OBSERVED_STATUS : "unavailable";
    return React.createElement(StatusBadge, {
        status: variant,
        label: gameOutcomeBadgeLabel(value),
        title: "Game outcome is separate from playtest execution status."
    });
}

/**
The metadata line under a session row.

The fields here are the ones that tell one session from another: the
execution mode, the player, how much of the episode ran, the
and the build the session actually ran against.
*/
export function sessionMetaLine(episode: Pick<PlaytestEpisode, "identity" | "executionProvenance" | "launchSource" | "stepCount">): string {
    const steps = `${String(episode.stepCount)} ${episode.stepCount === 1 ? "step" : "steps"}`;
    return [executionModeLabel(episode.executionProvenance.mode), playerLabel(episode.identity.player), steps, executionSourceSummary(episode)].join(
        " · "
    );
}

/**
What the analyst recorded about one session.

A session row that cannot say whether the analyst looked at it forces the
reader to open every one of them to find out. The counts are the review's
own: how many claims the analyst asserted and how many observations it
made, each counting only the claims that cite this session's evidence.
*/
export interface SessionAnalysis {
    readonly hypotheses: number;
    readonly observations: number;
}

/**
The analysis line under a session row.

Null when the workspace's reviews could not be read: a row must not say
"no analyst review" when nobody looked.
*/
export function sessionAnalysisLine(analysis: SessionAnalysis | null): string | null {
    if (analysis === null) return null;
    const hypotheses = `${String(analysis.hypotheses)} ${analysis.hypotheses === 1 ? "hypothesis" : "hypotheses"}`;
    const observations = `${String(analysis.observations)} ${analysis.observations === 1 ? "observation" : "observations"}`;
    return `Analysed · ${hypotheses} · ${observations}`;
}

/**
The line a session with no analyst review of its own shows.

It is only true when every review in the workspace was read. A review that
exists but was outside the read is a different fact, and saying "no
analyst review" there would be wrong.
*/
export const NO_ANALYSIS_LABEL = "No analyst review recorded";

/**
The verified-findings count under a session row, with its availability.

A finding is verified evidence: a reproduction episode showed a symptom the
source episode recorded, again, on the same snapshot. It cites a session when
its latest revision names that session's episode as evidence -- the source
episode or a reproduction of it -- so the count comes from the findings and
never from the analyst's hypotheses. When no finding cites the session, the
reason is stated rather than printed as a bare zero:

- `pending`: the session is still assigned or playing, so the symptoms a
  reproduction could look for are not all recorded yet;
- `not applicable`: the session ended and its record shows no symptom a
  reproduction could look for (no failed launch, page error, console error
  or failed request), so no finding can come from it;
- `0`: it recorded such a symptom and no finding cites it yet.

Null when the counts could not be read: a row must not say a session has no
verified finding when nobody looked.
*/
export interface SessionVerifiedFindings {
    readonly availability: "counted" | "pending" | "not-applicable";
    readonly label: string;
}

export function sessionVerifiedFindings(
    episode: Pick<PlaytestEpisode, "status" | "launchReceipt" | "pageSignals">,
    findingCount: number | null
): SessionVerifiedFindings | null {
    if (findingCount === null) return null;
    if (findingCount === 0) {
        if (episode.status === "assigned" || episode.status === "started") return { availability: "pending", label: "Verified findings: pending" };
        if (playtestEpisodeSymptoms(episode).length === 0) return { availability: "not-applicable", label: "Verified findings: not applicable" };
    }
    return { availability: "counted", label: `${String(findingCount)} ${findingCount === 1 ? "verified finding" : "verified findings"}` };
}

/**
Prefer the decision that stopped an incomplete episode over its first step.
*/
export function defaultEpisodeInspectionStep(episode: Pick<PlaytestEpisode, "status" | "stepCount" | "termination">): number | null {
    if (episode.termination.reason === LOOP_GUARD_STOP_REASON && episode.termination.step !== null) {
        return episode.termination.step;
    }
    return episode.status !== "completed" && episode.stepCount > 0 ? episode.stepCount - 1 : null;
}

/**
The loop guard's unexecuted decision is recorded just beyond stepCount.
*/
function doesEpisodeTraceContainStep(episode: Pick<PlaytestEpisode, "stepCount" | "termination">, step: number): boolean {
    return (
        Number.isSafeInteger(step) &&
        step >= 0 &&
        (step < episode.stepCount || (episode.termination.reason === LOOP_GUARD_STOP_REASON && episode.termination.step === step))
    );
}

export type PlaytestingEpisodeTraceWindowPlan =
    | { readonly kind: "none" }
    | { readonly kind: "outside-range" }
    | {
          readonly kind: "window";
          readonly artifactId: string;
          readonly startStep: number;
          readonly endStep: number;
      };

/**
Include the loop-guard's unexecuted decision just beyond executed stepCount.
*/
export function planEpisodeTraceWindow(
    episode: Pick<PlaytestEpisode, "trace" | "stepCount" | "termination">,
    requestedStep: number
): PlaytestingEpisodeTraceWindowPlan {
    if (episode.trace === null) return { kind: "none" };
    if (episode.stepCount === 0 && episode.termination.reason !== LOOP_GUARD_STOP_REASON) {
        return { kind: "none" };
    }
    if (!doesEpisodeTraceContainStep(episode, requestedStep)) {
        return { kind: "outside-range" };
    }
    const startStep = Math.max(0, requestedStep - 5);
    const lastStep =
        episode.termination.reason === LOOP_GUARD_STOP_REASON && episode.termination.step !== null ? episode.termination.step : episode.stepCount - 1;
    return {
        kind: "window",
        artifactId: episode.trace.id,
        startStep,
        endStep: Math.max(startStep, Math.min(lastStep, requestedStep + 5))
    };
}
