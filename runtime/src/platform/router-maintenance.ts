/**
The caller's side of a planned Router ingress replacement: obtain the serving
ingress's own proof that nothing it owns would be lost, and hold it while the
service manager replaces that exact process.
*/
import { randomUUID } from "node:crypto";

import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import { errorMessage } from "../shared/error-message.ts";
import {
    INGRESS_MAINTENANCE_PROTOCOL_VERSION,
    type IngressMaintenanceBlocker,
    type IngressMaintenanceStatus,
    type requestIngressMaintenance
} from "../shared/router-ingress-client.ts";

/**
How long a replacement waits for work that is still running. Admission stays
open meanwhile, so waiting costs the running service nothing.
*/
export const RUNNING_WORK_WAIT_MS = 600_000;
const RUNNING_WORK_POLL_MS = 5000;
const DRAIN_WAIT_MS = 30_000;
const DRAIN_POLL_MS = 1000;

/**
Owners that can outlast a closed admission by minutes. Everything else either
ends within the drain itself or is closed by it.
*/
const LONG_RUNNING_KINDS: ReadonlySet<IngressMaintenanceBlocker["kind"]> = new Set([
    "worker_starting",
    "worker_recovering",
    "generation_retiring",
    "delegated_executions",
    "managed_turns",
    "subagent_slots"
]);

export interface RouterMaintenanceControl {
    /**
    Null when the ingress has no maintenance contract or cannot be reached.
    */
    readonly query: () => Promise<IngressMaintenanceStatus | null>;
    readonly request: (
        action: Parameters<typeof requestIngressMaintenance>[2],
        request: Parameters<typeof requestIngressMaintenance>[3]
    ) => Promise<IngressMaintenanceStatus>;
    readonly sleep: (ms: number) => Promise<void>;
    readonly now?: () => number;
}

/**
A proof the running service is holding. `confirm` asks that same process again, right
before the effect; `release` reopens it when the effect did not happen.
*/
export interface ServiceDrainLease {
    readonly pid: number;
    readonly confirm: () => Promise<boolean>;
    readonly release: () => Promise<void>;
}

/**
`isUnanswered` marks a refusal where the service never gave a usable answer, as
opposed to one it gave because it has work to finish.
*/
export type ServiceDrainOutcome = { readonly lease: ServiceDrainLease } | { readonly refusal: string; readonly isUnanswered?: true };

function describeBlockers(blockers: readonly IngressMaintenanceBlocker[]): string {
    return blockers.map(({ kind, count, detail }) => `${count} ${kind}${detail ? ` (${detail})` : ""}`).join(", ");
}

/**
What ends each owner that does not end by itself.
*/
const UNSETTLING_REMEDIES: Partial<Record<IngressMaintenanceBlocker["kind"], string>> = {
    session_affinity: "close the open client sessions where they were started",
    xacpx_coordinator:
        "run `autodev xacpx list` to find each named coordinator's workspace, then `autodev xacpx inspect <coordinator> <workspace>` for the evidence it needs"
};

/**
Why this work rules a replacement out however long it waits, or null.
*/
export function unsettlingRefusal(status: IngressMaintenanceStatus): string | null {
    const unsettling = status.blockers.filter((blocker) => !blocker.isSettling);
    if (unsettling.length === 0) return null;
    const remedies = new Set(unsettling.flatMap(({ kind }) => UNSETTLING_REMEDIES[kind] ?? []));
    return `owned work would be lost and does not end by itself: ${describeBlockers(unsettling)}${remedies.size > 0 ? `; ${[...remedies].join("; ")}` : ""}`;
}

/**
The work a replacement would first have to wait for, or null when none runs.
*/
export function runningWork(status: IngressMaintenanceStatus): string | null {
    const running = status.blockers.filter(({ kind }) => LONG_RUNNING_KINDS.has(kind));
    return running.length > 0 ? describeBlockers(running) : null;
}

type SettledObservation = { readonly observed: IngressMaintenanceStatus } | { readonly refusal: string };

/**
Wait, with admission open, until no long-running work is left.
*/
function awaitRunningWork(control: RouterMaintenanceControl, now: () => number): Promise<SettledObservation> {
    const deadline = now() + RUNNING_WORK_WAIT_MS;
    let reported: string | null = null;
    let hasAnswered = false;
    // Each observation decides whether another one is needed.
    const observe = async (): Promise<SettledObservation> => {
        const observed = await control.query();
        // A busy host can lose one answer of many; only a first silence, or a
        // lasting one, says that this ingress cannot be asked.
        if (!observed && hasAnswered && now() < deadline) {
            await control.sleep(RUNNING_WORK_POLL_MS);
            return observe();
        }
        if (!observed || observed.protocolVersion !== INGRESS_MAINTENANCE_PROTOCOL_VERSION || !observed.challenge)
            return { refusal: "the running ingress offers no verifiable maintenance drain" };
        hasAnswered = true;
        if (observed.state !== "open") return { refusal: "the running ingress already has a maintenance transaction" };
        const refusal = unsettlingRefusal(observed);
        if (refusal) return { refusal };
        const running = runningWork(observed);
        if (!running) return { observed };
        if (now() >= deadline) return { refusal: `owned work is still running: ${running}` };
        if (running !== reported) {
            writeErrorLine(`Waiting up to ${RUNNING_WORK_WAIT_MS / 60_000} minutes for running Router work to finish: ${running}.`);
            reported = running;
        }
        await control.sleep(RUNNING_WORK_POLL_MS);
        return observe();
    };
    return observe();
}

/**
Drain the ingress and return its committed lease, or say why it was refused.

Admission is closed only once nothing long-running is left, and never for work
that does not settle by itself, so a replacement that cannot succeed turns no
new work away.
*/
export async function drainRouterIngress(control: RouterMaintenanceControl): Promise<ServiceDrainOutcome> {
    const now = control.now ?? (() => performance.now());
    const settled = await awaitRunningWork(control, now);
    if ("refusal" in settled) return settled;
    const { observed } = settled;
    const request = { incarnation: observed.incarnation.id, challenge: observed.challenge, nonce: randomUUID() };
    const isSameTransaction = (status: IngressMaintenanceStatus): boolean =>
        status.protocolVersion === INGRESS_MAINTENANCE_PROTOCOL_VERSION &&
        status.incarnation.id === request.incarnation &&
        status.incarnation.pid === observed.incarnation.pid &&
        status.challenge === request.challenge;
    const isCommitted = (status: IngressMaintenanceStatus): boolean =>
        isSameTransaction(status) && status.state === "committed" && (status.expiresInMs ?? 0) > 0 && status.blockers.length === 0;
    const release = async (): Promise<void> => {
        try {
            await control.request("release", request);
        } catch (error) {
            // The exact owner is responsible for expiry and acknowledged reopen;
            // a disconnected caller cannot certify that admission has reopened.
            writeErrorLine(
                `Router ingress maintenance release was not acknowledged; its owner retains expiry/reopen responsibility: ${errorMessage(error)}`
            );
        }
    };
    const lease: ServiceDrainLease = {
        pid: observed.incarnation.pid,
        confirm: async () => {
            try {
                return isCommitted(await control.request("commit", request));
            } catch {
                return false;
            }
        },
        release
    };
    const deadline = now() + DRAIN_WAIT_MS;
    // Each attempt acts on what the previous one left, so they are sequential.
    const attempt = async (): Promise<ServiceDrainOutcome> => {
        const status = await control.request("commit", request);
        if (!isSameTransaction(status)) throw new Error("Router ingress maintenance challenge changed before commit.");
        if (isCommitted(status)) return { lease };
        const unsettling = unsettlingRefusal(status);
        if (unsettling || (status.expiresInMs ?? 0) <= 0 || now() >= deadline) {
            await release();
            return { refusal: unsettling ?? `owned work did not settle: ${describeBlockers(status.blockers) || status.state}` };
        }
        await control.sleep(DRAIN_POLL_MS);
        return attempt();
    };
    try {
        const prepared = await control.request("prepare", request);
        if (!isSameTransaction(prepared) || prepared.state !== "draining" || (prepared.expiresInMs ?? 0) <= 0) {
            throw new Error("Router ingress maintenance prepare acknowledgement is unverifiable.");
        }
        return await attempt();
    } catch (error) {
        await release();
        return { refusal: errorMessage(error) };
    }
}
