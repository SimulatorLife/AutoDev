import { didSettleWithin } from "../shared/bounded-wait.ts";
import { errorMessage } from "../shared/error-message.ts";
import { writeErrorLine } from "../shared/output.ts";
import { QUOTA_READ_SETTLE_MS, type QuotaPoll, runQuotaAxiPollRead } from "./quota-poll.ts";

export const QUOTA_READ_INTERVAL_MS = 60_000;
export type QuotaReader = typeof runQuotaAxiPollRead;

/**
One lifetime-bound collector; a tick cannot overlap the preceding read.
Stopping revokes publication before cancelling its subprocess.
*/
export function createQuotaPeriodicRead(poll: QuotaPoll, onAccepted: () => void, reader: QuotaReader = runQuotaAxiPollRead) {
    const abort = new AbortController();
    let pending: Promise<void> | null = null;
    let interval: ReturnType<typeof setInterval> | null = null;

    const readOne = async (): Promise<void> => {
        try {
            await Promise.try(() =>
                reader(poll, abort.signal, () => {
                    if (!abort.signal.aborted) onAccepted();
                })
            );
        } catch (error) {
            writeErrorLine(`AutoDev quota-axi read failed: ${errorMessage(error)}`);
        } finally {
            pending = null;
        }
    };
    const read = (): void => {
        if (pending !== null || abort.signal.aborted) return;
        pending = readOne();
    };

    return {
        start() {
            if (interval !== null || abort.signal.aborted) return;
            interval = setInterval(read, QUOTA_READ_INTERVAL_MS);
            interval.unref();
            read();
        },
        stop() {
            if (interval !== null) clearInterval(interval);
            interval = null;
            abort.abort();
        },
        async settled() {
            if (pending && !(await didSettleWithin(pending, QUOTA_READ_SETTLE_MS))) {
                throw new Error("Quota collector did not settle within its shutdown budget");
            }
        }
    };
}
