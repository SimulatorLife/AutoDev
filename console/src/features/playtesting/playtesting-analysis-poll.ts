/**
Operation-specific live-poll contract for playtesting analyst run status.

Keeps analyst status observation on the Console's shared live-poll lifecycle
(visibility gating, immediate read on visibility return, no overlapping reads,
abort on unmount/workspace change, late-reply suppression, and coalesced
revalidation) while preserving analyst-specific backoff, terminal stop,
missing-active-run merging, and stale-on-failure semantics.
*/

import { type ControlApiPlaytestingAnalysesResponse, isRecord } from "@simulatorlife/autodev-core";
import { isControlApiPlaytestingAnalysesResponse } from "@simulatorlife/autodev-core/control-api/playtesting-guards";

import { startLivePoll } from "../../components/live-poll/live-poll.ts";
import type { VisibilitySource } from "../../components/navigation/visibility.ts";
import { readBoundedJsonResponse } from "../../lib/bounded-response.ts";
import { responseMessage } from "./playtesting-run-messages.ts";

export const ANALYSIS_STATUS_POLL_MS = 1500;
export const ANALYSIS_STATUS_MAX_POLL_MS = 8000;
const ANALYST_STATUS_MAX_BYTES = 4 * 1024 * 1024;
const ANALYST_STATUS_READ_TIMEOUT_MS = 10_000;
const ANALYSIS_RUN_COLLATOR = new Intl.Collator(undefined, { numeric: true });

export type AnalystRuns = ControlApiPlaytestingAnalysesResponse["runs"];

export type AnalystStatusAnswer =
    | {
          readonly ok: true;
          readonly runs: AnalystRuns;
      }
    | {
          readonly ok: false;
          readonly message: string;
      };

export interface AnalystStatusReading {
    readonly status: "observed" | "stale";
    readonly workspaceId: string;
    readonly runs: AnalystRuns;
    readonly stale: boolean;
    readonly keepPolling: boolean;
    readonly message: string | null;
}

async function readJsonOrNull(response: Response, signal: AbortSignal): Promise<unknown> {
    const result = await readBoundedJsonResponse(response, {
        maxBytes: ANALYST_STATUS_MAX_BYTES,
        timeoutMs: ANALYST_STATUS_READ_TIMEOUT_MS,
        signal,
        label: "Playtesting analyst status response"
    });
    return result.kind === "ok" ? result.data : null;
}

/**
Merge previously known running runs that were omitted from a successful reply
so an in-flight analyst process never vanishes silently from the operator view.
*/
export function mergeAnalystRuns(
    incomingRuns: AnalystRuns,
    previousRuns: AnalystRuns
): { readonly runs: AnalystRuns; readonly missingActiveCount: number } {
    const incomingIds = new Set(incomingRuns.map((run) => run.analysisId));
    const missingActiveRuns = previousRuns.filter((run) => run.status === "running" && !incomingIds.has(run.analysisId));
    const runs = [...incomingRuns, ...missingActiveRuns].sort((left, right) => ANALYSIS_RUN_COLLATOR.compare(right.createdAt, left.createdAt));
    return { runs, missingActiveCount: missingActiveRuns.length };
}

/**
Read the workspace's analyst run status with Core schema and workspace correlation checks.
*/
export async function readAnalystStatus(
    workspaceId: string,
    signal: AbortSignal,
    fetchImplementation: typeof fetch = fetch
): Promise<AnalystStatusAnswer> {
    const response = await fetchImplementation(`/api/playtesting/analyses?workspaceId=${encodeURIComponent(workspaceId)}`, {
        headers: { accept: "application/json" },
        signal
    });
    const payload: unknown = await readJsonOrNull(response, signal);
    const envelope = isRecord(payload) ? payload : null;
    const data = envelope?.kind === "ok" ? envelope.data : null;
    if (!response.ok || !isControlApiPlaytestingAnalysesResponse(data) || data.workspaceId !== workspaceId) {
        return { ok: false, message: responseMessage(payload) };
    }
    return { ok: true, runs: data.runs };
}

export function nextAnalystStatusDelayMs(reading: AnalystStatusReading, previousDelayMs: number | null): number | null {
    if (!reading.keepPolling) return null;
    if (previousDelayMs === null) return ANALYSIS_STATUS_POLL_MS;
    return Math.min(ANALYSIS_STATUS_MAX_POLL_MS, previousDelayMs * 2);
}

export interface StartAnalystStatusPollOptions {
    readonly workspaceId: string;
    readonly onReading: (reading: AnalystStatusReading) => void;
    readonly getRetainedRuns?: () => AnalystRuns;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutScheduler?: Pick<typeof globalThis, "setTimeout" | "clearTimeout">;
    readonly visibility?: VisibilitySource;
    readonly revalidationTarget?: EventTarget;
}

/**
Observe analyst run status for one workspace through the shared Console live-poll owner.
*/
export function startAnalystStatusPoll(options: StartAnalystStatusPollOptions): () => void {
    let hasSuccessfulRead = false;
    let retainedRuns: AnalystRuns = [];

    const currentRetainedRuns = (): AnalystRuns => options.getRetainedRuns?.() ?? retainedRuns;

    const failedReading = (message: string): AnalystStatusReading => {
        const runs = currentRetainedRuns();
        const isLastKnownActive = runs.some((run) => run.status === "running");
        return {
            status: "stale",
            workspaceId: options.workspaceId,
            runs,
            stale: true,
            // Keep retrying after a failed read if the last known list was active;
            // an initial failure also gets bounded retries until one source read works.
            keepPolling: !hasSuccessfulRead || isLastKnownActive,
            message
        };
    };

    return startLivePoll<AnalystStatusAnswer, AnalystStatusReading>({
        read: (signal) => readAnalystStatus(options.workspaceId, signal, options.fetchImpl),
        reading: (answer) => {
            if (!answer.ok) {
                return failedReading(answer.message);
            }
            hasSuccessfulRead = true;
            const merged = mergeAnalystRuns(answer.runs, currentRetainedRuns());
            retainedRuns = merged.runs;
            const isStale = merged.missingActiveCount > 0;
            const isLastKnownActive = merged.runs.some((run) => run.status === "running");
            return {
                status: isStale ? "stale" : "observed",
                workspaceId: options.workspaceId,
                runs: merged.runs,
                stale: isStale,
                keepPolling: isLastKnownActive,
                message: null
            };
        },
        failure: (error) => failedReading(error instanceof Error ? error.message : "Unable to read analyst status."),
        onReading: options.onReading,
        nextDelayMs: nextAnalystStatusDelayMs,
        timeoutScheduler: options.timeoutScheduler,
        visibility: options.visibility,
        revalidationTarget: options.revalidationTarget
    });
}
