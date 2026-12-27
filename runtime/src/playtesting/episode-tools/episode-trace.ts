/**
The trace and frame record of an episode the playtester played, derived from
what its tools recorded.

One trace step is one look at the screen -- a `playtest.snapshot` or
`playtest.screenshot` -- and what the player did after it until it looked
again: the inputs it sent, as Runtime carried them out, and the intention and
expectation it noted before the first of them. The step's visible state is
the observation Runtime built for that call, so the analyst's packet reads the
same bounded, redacted state the player read.
*/
import {
    PLAYTEST_EPISODE_TOOLS,
    type PlaytestEpisodeNote,
    type PlaytestEpisodeToolEvent,
    type PlaytestEvidenceLocator,
    type PlaytestEvidenceTraceStep,
    type PlaytestJsonValue,
    type PlaytestPlayerEvidenceReference,
    type PlaytestVisualObservation
} from "@simulatorlife/autodev-core";

import type { PlaytestEpisodeFrame, PlaytestEpisodeObservation } from "./episode-tool-session.ts";

/**
The most inputs one step carries in its outcome. An input past this bound is
still in the tool timeline.
*/
const MAX_STEP_INPUTS = 20;

export interface PlaytestEpisodeTrace {
    readonly steps: readonly PlaytestEvidenceTraceStep[];
    /**
  Every frame the episode captured, in capture order, with the step it
  belongs to.
  */
    readonly frames: readonly PlaytestEvidenceLocator[];
}

function visibleObservation(observation: PlaytestVisualObservation): PlaytestJsonValue {
    return {
        capturedAt: observation.capturedAt,
        viewport: observation.viewport,
        privacyState: observation.privacyState,
        controls: observation.controls.map((control) => ({
            controlId: control.controlId,
            name: control.name,
            role: control.role,
            bounds: control.bounds,
            enabled: control.enabled
        })),
        warnings: observation.visibleWarnings,
        phase: observation.phaseEvidence,
        progress: observation.progressEvidence
    } as unknown as PlaytestJsonValue;
}

function isInput(event: PlaytestEpisodeToolEvent): boolean {
    return event.tool !== null && PLAYTEST_EPISODE_TOOLS[event.tool].input !== null;
}

function targetReference(event: PlaytestEpisodeToolEvent): string | null {
    const value = event.arguments as { readonly target?: { readonly ref?: unknown } } | null;
    return typeof value?.target?.ref === "string" ? value.target.ref : null;
}

function latestNote(notes: readonly PlaytestEpisodeNote[], kind: PlaytestEpisodeNote["kind"], from: number, before: number): string | null {
    const note = notes.findLast((entry) => entry.kind === kind && entry.sequence > from && entry.sequence < before);
    return note?.text ?? null;
}

function stepFor(sequence: number, observations: readonly PlaytestEpisodeObservation[]): number {
    const index = observations.findLastIndex((entry) => entry.sequence <= sequence);
    return Math.max(0, index);
}

/**
Derive the trace and the frame record from the episode's own record.
*/
export function playtestEpisodeTrace(input: {
    readonly events: readonly PlaytestEpisodeToolEvent[];
    readonly observations: readonly PlaytestEpisodeObservation[];
    readonly notes: readonly PlaytestEpisodeNote[];
    readonly frames: readonly PlaytestEpisodeFrame[];
}): PlaytestEpisodeTrace {
    const { events, observations, notes } = input;
    const steps = observations.map((entry, index): PlaytestEvidenceTraceStep => {
        const end = observations[index + 1]?.sequence ?? Infinity;
        const inputs = events.filter((event) => isInput(event) && event.sequence > entry.sequence && event.sequence < end);
        const first = inputs[0];
        const legalActionIds = entry.observation.controls.filter((control) => control.enabled).map((control) => control.controlId);
        const reference = first === undefined || first.outcome !== "completed" ? null : targetReference(first);
        const intention = latestNote(notes, "intention", entry.sequence, first?.sequence ?? end);
        const expectation = latestNote(notes, "expectation", entry.sequence, first?.sequence ?? end);
        return {
            step: index,
            phaseId: entry.observation.phaseEvidence,
            revisionBefore: index,
            revisionAfter: index + 1,
            observationVisibility: "visual-only",
            visibleObservation: visibleObservation(entry.observation),
            legalActionIds,
            selectedActionId: reference !== null && legalActionIds.includes(reference) ? reference : null,
            preActionPrediction: intention === null || expectation === null ? null : { intention, predictedVisibleEffect: expectation },
            authoritativeOutcome: {
                observedBy: entry.sequence,
                inputCount: inputs.length,
                inputs: inputs.slice(0, MAX_STEP_INPUTS).map((event) => ({
                    sequence: event.sequence,
                    tool: event.tool,
                    outcome: event.outcome,
                    refusal: event.refusal,
                    frameBefore: event.frameBefore,
                    frameAfter: event.frameAfter,
                    receivedAt: event.receivedAt,
                    completedAt: event.completedAt
                }))
            } as unknown as PlaytestJsonValue,
            events: [],
            frameRefs: [{ id: entry.observation.frame.artifactId, kind: "frame" }]
        };
    });
    const frames = input.frames.map((frame): PlaytestEvidenceLocator => ({
        id: frame.artifactId,
        kind: "frame",
        step: stepFor(frame.sequence, observations),
        frameIndex: frame.frameIndex
    }));
    return { steps, frames };
}

/**
The debrief's evidence, as the episode's frame record locates it. A frame the
record does not hold is dropped rather than cited.
*/
export function playtestDebriefEvidence(
    evidence: readonly PlaytestPlayerEvidenceReference[],
    frames: readonly PlaytestEvidenceLocator[]
): readonly PlaytestPlayerEvidenceReference[] {
    const resolved: PlaytestPlayerEvidenceReference[] = [];
    for (const reference of evidence) {
        const frame = frames.find((entry) => entry.id === reference.id);
        if (frame?.step !== undefined && frame.frameIndex !== undefined) {
            resolved.push({ kind: "frame", id: frame.id, step: frame.step, frameIndex: frame.frameIndex });
        }
    }
    return resolved;
}
