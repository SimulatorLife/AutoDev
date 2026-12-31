/**
What a Router worker reads on a timer for as long as it runs: each provider's
quota, and the commits the shared gateway recorded.
*/
import { didSettleWithin } from "../shared/bounded-wait.ts";
import { errorMessage } from "../shared/error-message.ts";
import { writeErrorLine } from "../shared/output.ts";
import { runQuotaAxiPollRead } from "./quota-poll.ts";
import { countRecordedGitCommits } from "./telemetry.ts";

const READ_INTERVAL_MS = 60_000;

/**
How long the router waits for a cancelled quota read to settle before it
stops waiting and exits anyway.
*/
const QUOTA_READ_SETTLE_MS = 2000;

export interface WorkerPeriodicReads {
    start(): void;
    /**
    Stop reading. A quota-axi read still running is killed, not orphaned to
    finish a read nobody will publish and write its cache.
    */
    stop(): void;
    /**
    Wait for a cancelled quota read to settle. It is only settled once its
    process is gone; waiting keeps that process from outliving the router and
    still writing its cache into the home the router was reading.
    */
    settled(): Promise<void>;
}

export function createWorkerPeriodicReads(onQuotaAccepted: () => void): WorkerPeriodicReads {
    const quotaAbort = new AbortController();
    let quotaRead: Promise<void> | null = null;
    let interval: ReturnType<typeof setInterval> | null = null;

    const readQuota = async (): Promise<void> => {
        try {
            await runQuotaAxiPollRead(quotaAbort.signal, onQuotaAccepted);
        } catch (error) {
            writeErrorLine(`AutoDev quota-axi read failed: ${errorMessage(error)}`);
        } finally {
            quotaRead = null;
        }
    };
    const countCommits = async (): Promise<void> => {
        try {
            await countRecordedGitCommits();
        } catch (error) {
            writeErrorLine(`AutoDev could not read recorded commits: ${errorMessage(error)}`);
        }
    };
    const readAll = (): void => {
        quotaRead ??= readQuota();
        void countCommits();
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
