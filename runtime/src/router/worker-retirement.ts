import type { IncomingMessage, ServerResponse } from "node:http";

/**
Private parent/child IPC; a count notification is never this acknowledgement.
*/
export const WORKER_RETIREMENT_PROTOCOL = 1;
export const WORKER_RETIREMENT_PROBE = "autodev-router-worker-retirement-probe";
export const WORKER_RETIREMENT_RESULT = "autodev-router-worker-retirement-result";
export const WORKER_RETIREMENT_RELEASE = "autodev-router-worker-retirement-release";
export const WORKER_RETIREMENT_RELEASE_RESULT = "autodev-router-worker-retirement-release-result";

/**
Asks the worker to close the finished, idle workers it keeps for follow-ups.
Nothing else ends them, and an open one cannot be handed to a successor.
Never acknowledged: each coordinator's durable checkpoint is the evidence.
*/
export const WORKER_SETTLE_IDLE_COORDINATORS = "autodev-router-worker-settle-idle-coordinators";

export type WorkerRequest = (request: IncomingMessage, response: ServerResponse) => Promise<void>;
export type WorkerRequestDispatch = (request: IncomingMessage, response: ServerResponse, handleRequest: WorkerRequest) => void;

/**
One worker-local admission owner spanning the HTTP listeners and other process
work. An accepted handler remains live until both its promise and its
response settle; a disconnected client alone cannot certify completion.
The supplied synchronous predicate reads the other actual operation owners.
*/
export function createWorkerRetirementFence(canCloseOtherOwners: () => boolean): {
    isClosed(): boolean;
    tryClose(nonce: string): boolean;
    release(nonce: string): boolean;
    dispatch: WorkerRequestDispatch;
} {
    let closedByNonce: string | null = null;
    let activeHttpOperations = 0;
    const dispatch: WorkerRequestDispatch = (request, response, handleRequest) => {
        if (closedByNonce !== null) {
            response.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
            response.end(JSON.stringify({ error: { code: "router_draining", retryable: true } }));
            return;
        }
        activeHttpOperations += 1;
        let isHandlerSettled = false;
        let isResponseSettled = false;
        const settle = (): void => {
            if (isHandlerSettled && isResponseSettled) activeHttpOperations -= 1;
        };
        const responseSettled = (): void => {
            if (isResponseSettled) return;
            isResponseSettled = true;
            settle();
        };
        response.once("finish", responseSettled);
        response.once("close", responseSettled);
        void Promise.try(() => handleRequest(request, response)).finally(() => {
            isHandlerSettled = true;
            settle();
        });
    };
    return {
        isClosed: () => closedByNonce !== null,
        tryClose(nonce) {
            // Busy observations leave every admission open. No await may
            // separate the final owner check and closing the common gate.
            if (closedByNonce !== null) {
                // A retransmitted proof uses its new authenticated correlation;
                // an older delayed release must not reopen it.
                closedByNonce = nonce;
                return true;
            }
            if (activeHttpOperations > 0) return false;
            try {
                if (canCloseOtherOwners()) closedByNonce = nonce;
            } catch {
                // An unavailable owner cannot certify quiescence. Keep the
                // worker open so its already accepted operations may settle.
            }
            return closedByNonce !== null;
        },
        release(nonce) {
            if (closedByNonce === null) return true;
            if (closedByNonce !== nonce) return false;
            closedByNonce = null;
            return true;
        },
        dispatch
    };
}
