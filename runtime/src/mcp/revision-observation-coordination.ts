/**
Internal observation-coordination helpers shared by workspace revision tracking
and its focused contract tests.
*/
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";

import {
    type CommandInputObservationDiagnostics,
    commandInputObservationDiagnosticsSchema,
    type CommandInputObservationFailure,
    OBSERVATION_MAX_ATTEMPTS
} from "./commands-catalogue.ts";
import { acquireHostObservationSlot, type HostObservationAdmissionOptions, type HostObservationRefusal } from "./observation-admission.ts";

/**
Workspace revision observation result: success with digest or failure with reason.
*/
export type WorkspaceRevisionObservation =
    | {
          readonly revision: string;
          readonly failure?: undefined;
          readonly diagnostics?: CommandInputObservationDiagnostics;
      }
    | {
          readonly revision: null;
          readonly failure: CommandInputObservationFailure;
          /**
          The covered workspace entry the pass stopped at, for a local operator
          to act on. The diagnostics that leave the host carry only its class.
          */
          readonly stoppedAt?: string;
          readonly diagnostics?: CommandInputObservationDiagnostics;
      };

const NO_COVERAGE_DIGEST = undefined;
const commandObservationLimits = {
    timeoutMs: 10_000,
    maxEntries: 150_000,
    maxBytes: 1024 ** 3
};
export type InputObservationLimits = typeof commandObservationLimits;

const goalObservationLimits = {
    timeoutMs: 45_000,
    maxEntries: 225_000,
    maxBytes: 16 * 1024 ** 3
};
const MAX_GOAL_OBSERVATIONS = 2;
const MAX_COMMAND_OBSERVATIONS = 2;
const capacitySensitiveFailures = new Set<CommandInputObservationFailure>(["entry_limit", "byte_limit", "observation_timeout"]);

export function observationDiagnostics(
    purpose: CommandInputObservationDiagnostics["purpose"],
    stage: CommandInputObservationDiagnostics["stage"],
    classification: CommandInputObservationDiagnostics["classification"],
    elapsedMs = 0
): CommandInputObservationDiagnostics {
    return {
        purpose,
        stage,
        classification,
        elapsedMs: Math.min(45_000, Math.max(0, Math.round(elapsedMs))),
        entriesInspected: 0,
        bytesProcessed: 0,
        cacheHits: 0,
        cacheMisses: 0
    };
}

function observationCapacityFailure(
    purpose: CommandInputObservationDiagnostics["purpose"],
    reason: HostObservationRefusal
): WorkspaceRevisionObservation {
    return {
        revision: null,
        failure: "observation_capacity",
        diagnostics: {
            ...observationDiagnostics(purpose, "capacity", "capacity_limit"),
            hostBound: reason === "shared_state_unavailable" ? "unavailable" : "enforced"
        }
    };
}

export function createRevisionObservationAdmission(options: HostObservationAdmissionOptions = {}) {
    let activeGoalObservations = 0;
    let activeCommandObservations = 0;

    return async (
        canUseGoalObservation: boolean,
        purpose: CommandInputObservationDiagnostics["purpose"],
        observe: (limits: InputObservationLimits) => Promise<WorkspaceRevisionObservation>
    ): Promise<WorkspaceRevisionObservation> => {
        if (canUseGoalObservation && activeGoalObservations < MAX_GOAL_OBSERVATIONS) {
            activeGoalObservations++;
            try {
                const slot = acquireHostObservationSlot("goal", options);
                if (!slot.admitted) return observationCapacityFailure(purpose, slot.reason);
                try {
                    return await observe(goalObservationLimits);
                } finally {
                    slot.release();
                }
            } finally {
                activeGoalObservations--;
            }
        }
        if (activeCommandObservations >= MAX_COMMAND_OBSERVATIONS) {
            return observationCapacityFailure(purpose, "host_capacity");
        }
        activeCommandObservations++;
        try {
            const slot = acquireHostObservationSlot("command", options);
            if (!slot.admitted) return observationCapacityFailure(purpose, slot.reason);
            try {
                const result = await observe(commandObservationLimits);
                if (canUseGoalObservation && result.failure && capacitySensitiveFailures.has(result.failure)) {
                    return {
                        ...result,
                        revision: null,
                        failure: "observation_capacity",
                        ...(result.diagnostics && {
                            diagnostics: commandInputObservationDiagnosticsSchema.parse({
                                ...result.diagnostics,
                                purpose,
                                stage: "capacity",
                                classification: "capacity_limit"
                            })
                        })
                    };
                }
                return result;
            } finally {
                slot.release();
            }
        } finally {
            activeCommandObservations--;
        }
    };
}

/**
Repeat an observation pass that met a concurrent change, within the one
deadline the measurement already has.
*/
export async function observeWithRaceRecovery(
    timeoutMs: number,
    signal: AbortSignal | undefined,
    pass: (remainingMs: number) => Promise<WorkspaceRevisionObservation>
): Promise<WorkspaceRevisionObservation> {
    const startedAt = performance.now();
    let observation = await pass(timeoutMs);
    let attempts = 1;
    const minRetryBudgetMs = timeoutMs >= 3000 ? 1500 : 1;
    while (observation.failure === "input_changed" && attempts < OBSERVATION_MAX_ATTEMPTS && !signal?.aborted) {
        const remainingMs = Math.round(timeoutMs - (performance.now() - startedAt));
        if (remainingMs < minRetryBudgetMs) break;
        const previous = observation;
        attempts++;
        // eslint-disable-next-line no-await-in-loop -- passes are sequential by definition
        const next = await pass(remainingMs);
        if (next.failure === "observation_timeout") {
            observation = previous;
            break;
        }
        observation = next;
    }
    return observation.diagnostics ? { ...observation, diagnostics: { ...observation.diagnostics, attempts } } : observation;
}

/**
The revision of one covered input set digest validation.
*/
const inputRevisionPattern = /^[a-f0-9]{64}$/u;

function coverageDigestFromRevision(value: string): string | undefined {
    return inputRevisionPattern.test(value) ? value : undefined;
}

export function coverageDigestFromCommandInputs(value: string): string | undefined {
    try {
        const parsed = JSON.parse(value) as { revision?: unknown };
        return typeof parsed.revision === "string" ? coverageDigestFromRevision(parsed.revision) : NO_COVERAGE_DIGEST;
    } catch {
        return NO_COVERAGE_DIGEST;
    }
}

function observationFailure(
    purpose: CommandInputObservationDiagnostics["purpose"],
    failure: "observation_cancelled" | "observation_failed"
): WorkspaceRevisionObservation {
    return { revision: null, failure, diagnostics: observationDiagnostics(purpose, "probe_start", "unknown") };
}

interface RevisionObservationBatch {
    readonly controller: AbortController;
    readonly result: Promise<WorkspaceRevisionObservation>;
    subscribers: number;
}

function subscribeToRevisionBatch(
    batch: RevisionObservationBatch,
    purpose: CommandInputObservationDiagnostics["purpose"],
    signal: AbortSignal | undefined
): Promise<WorkspaceRevisionObservation> {
    batch.subscribers++;
    return new Promise((resolve) => {
        let isSettled = false;
        let isCancelled = false;
        const finish = (result: WorkspaceRevisionObservation): void => {
            if (isSettled) return;
            isSettled = true;
            signal?.removeEventListener("abort", cancel);
            if (!isCancelled) batch.subscribers--;
            resolve(isCancelled ? observationFailure(purpose, "observation_cancelled") : result);
        };
        const cancel = (): void => {
            if (isSettled || isCancelled) return;
            isCancelled = true;
            batch.subscribers--;
            if (batch.subscribers === 0) {
                batch.controller.abort();
            } else {
                finish(observationFailure(purpose, "observation_cancelled"));
            }
        };
        signal?.addEventListener("abort", cancel, { once: true });
        if (signal?.aborted) cancel();
        void batch.result.then(finish);
    });
}

/**
Share equivalent independently admitted observations arriving before a
probe launches. Close admission before any filesystem read.
*/
export function createRevisionObservationBatcher() {
    const pending = new Map<string, RevisionObservationBatch>();
    return (
        key: string,
        purpose: CommandInputObservationDiagnostics["purpose"],
        signal: AbortSignal | undefined,
        observe: (signal: AbortSignal) => Promise<WorkspaceRevisionObservation>
    ): Promise<WorkspaceRevisionObservation> => {
        if (signal?.aborted) return Promise.resolve(observationFailure(purpose, "observation_cancelled"));
        const batchKey = JSON.stringify([purpose, key]);
        const existing = pending.get(batchKey);
        if (existing && !existing.controller.signal.aborted) return subscribeToRevisionBatch(existing, purpose, signal);
        const controller = new AbortController();
        const completion = Promise.withResolvers<WorkspaceRevisionObservation>();
        const batch: RevisionObservationBatch = { controller, result: completion.promise, subscribers: 0 };
        pending.set(batchKey, batch);
        const start = async (): Promise<WorkspaceRevisionObservation> => {
            await nextEventLoopTurn();
            if (pending.get(batchKey) === batch) pending.delete(batchKey);
            return controller.signal.aborted ? observationFailure(purpose, "observation_cancelled") : observe(controller.signal);
        };
        void start()
            .then(completion.resolve)
            .catch(() => completion.resolve(observationFailure(purpose, "observation_failed")));
        return subscribeToRevisionBatch(batch, purpose, signal);
    };
}
