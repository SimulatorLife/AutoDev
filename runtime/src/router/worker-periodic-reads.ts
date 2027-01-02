/**
What a Router worker reads on a timer for as long as it runs: each provider's
quota, and the commits the shared gateway recorded.
*/
import { didSettleWithin } from "../shared/bounded-wait.ts";
import { errorMessage } from "../shared/error-message.ts";
import { writeErrorLine } from "../shared/output.ts";
import { QUOTA_POLL, QUOTA_READ_SETTLE_MS, runQuotaAxiPollRead } from "./quota-poll.ts";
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

export function createWorkerPeriodicReads(onQuotaAccepted: () => void): WorkerPeriodicReads {
    const quotaAbort = new AbortController();
    let quotaRead: Promise<void> | null = null;
    let interval: ReturnType<typeof setInterval> | null = null;

    const readQuota = async (): Promise<void> => {
        try {
            await runQuotaAxiPollRead(QUOTA_POLL, quotaAbort.signal, onQuotaAccepted);
        } catch (error) {
            writeErrorLine(`AutoDev quota-axi read failed: ${errorMessage(error)}`);
        } finally {
            quotaRead = null;
        }
    };
    const readAll = (): void => {
        quotaRead ??= readQuota();
        countCommits();
    };

    return {
        start() {
            if (interval !== null) return;
            interval = setInterval(readAll, READ_INTERVAL_MS);
            interval.unref();
            readAll();
        },
        stop() {
            if (interval !== null) clearInterval(interval);
            interval = null;
            quotaAbort.abort();
        },
        async settled() {
            if (quotaRead) await didSettleWithin(quotaRead, QUOTA_READ_SETTLE_MS);
        }
    };
}
