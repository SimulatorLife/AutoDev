/**
What a Router worker reads on a timer for as long as it runs: each provider's
commits the shared gateway recorded; only a standalone worker owns quota.
*/
import { errorMessage } from "../shared/error-message.ts";
import { writeErrorLine } from "../shared/output.ts";
import { createQuotaPeriodicRead } from "./quota-periodic-read.ts";
import { QUOTA_POLL } from "./quota-poll.ts";
import { countRecordedGitCommits } from "./telemetry.ts";

const READ_INTERVAL_MS = 60_000;

export interface WorkerPeriodicReads {
    start(): void;
    /**
    Stop scheduling and cancel the active collector, refusing any late
    receipt. Its bounded shutdown also gives native probes time to clean up.
    */
    stop(): void;
    /**
    Give the cancelled collector its own cleanup and escalation budget
    before exiting. Direct process settlement is not proof that every
    descendant has exited.
    */
    settled(): Promise<void>;
}

function countCommits(): void {
    try {
        countRecordedGitCommits();
    } catch (error) {
        writeErrorLine(`AutoDev could not read recorded commits: ${errorMessage(error)}`);
    }
}

export function createWorkerPeriodicReads(onQuotaAccepted: () => void, isStandalone: boolean): WorkerPeriodicReads {
    const quota = isStandalone ? createQuotaPeriodicRead(QUOTA_POLL, onQuotaAccepted) : null;
    let interval: ReturnType<typeof setInterval> | null = null;

    return {
        start() {
            if (interval !== null) return;
            interval = setInterval(countCommits, READ_INTERVAL_MS);
            interval.unref();
            countCommits();
            quota?.start();
        },
        stop() {
            if (interval !== null) clearInterval(interval);
            interval = null;
            quota?.stop();
        },
        async settled() {
            await quota?.settled();
        }
    };
}
