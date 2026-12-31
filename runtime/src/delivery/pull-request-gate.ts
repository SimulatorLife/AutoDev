/**
The merge decision for one pull request, read once or after its checks end.
*/
import { setTimeout as delay } from "node:timers/promises";

import { evaluateMergeGate, type MergeGate, PULL_REQUEST_CHECK_GRACE_MS, type PullRequestState } from "@simulatorlife/autodev-core";

const FIRST_POLL_MS = 15_000;
const MAX_POLL_MS = 60_000;

export interface PullRequestGate extends MergeGate {
    readonly pullRequest: PullRequestState;
    /**
    Whether the wait ended before the checks did.
    */
    readonly didTimeOut: boolean;
}

export interface PullRequestGateOptions {
    readonly baseBranch: string;
    /**
    How long to wait for the checks of the current head. Zero reads once.
    */
    readonly waitMs: number;
    readonly now?: () => number;
    readonly sleep?: (ms: number) => Promise<unknown>;
}

/**
Checks that may still change. A head can have none for a moment after a push,
and the commit's own date does not say when it was pushed.
*/
function areChecksOpen({ isOpen, checks }: PullRequestState, waitedMs: number): boolean {
    return isOpen && (checks.state === "pending" || (checks.state === "none" && waitedMs < PULL_REQUEST_CHECK_GRACE_MS));
}

export async function readPullRequestGate(
    read: () => Promise<PullRequestState>,
    { baseBranch, waitMs, now = Date.now, sleep = delay }: PullRequestGateOptions
): Promise<PullRequestGate> {
    const startedAt = now();
    let pollMs = FIRST_POLL_MS;
    for (;;) {
        // eslint-disable-next-line no-await-in-loop -- each read decides whether another is needed.
        const pullRequest = await read();
        const waitedMs = now() - startedAt;
        const isStillOpen = waitMs > 0 && areChecksOpen(pullRequest, waitedMs);
        const remainingMs = waitMs - waitedMs;
        if (!isStillOpen || remainingMs <= 0) {
            return { ...evaluateMergeGate(pullRequest, { baseBranch, now: now() }), pullRequest, didTimeOut: isStillOpen };
        }
        // eslint-disable-next-line no-await-in-loop -- the interval between two reads.
        await sleep(Math.min(pollMs, remainingMs));
        pollMs = Math.min(pollMs * 2, MAX_POLL_MS);
    }
}
