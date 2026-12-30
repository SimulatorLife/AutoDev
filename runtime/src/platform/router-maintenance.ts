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
    type IngressMaintenanceStatus,
    type requestIngressMaintenance
} from "../shared/router-ingress-client.ts";

const DRAIN_WAIT_MS = 30_000;
const DRAIN_POLL_MS = 1000;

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

export type ServiceDrainOutcome = { readonly lease: ServiceDrainLease } | { readonly refusal: string };

function describeBlockers(status: IngressMaintenanceStatus): string {
    return status.blockers.map(({ kind, count, detail }) => `${count} ${kind}${detail ? ` (${detail})` : ""}`).join(", ");
}

/**
Drain the ingress and return its committed lease, or say why it was refused.

Owned work that never settles by itself refuses before admission is touched,
so an install that cannot succeed does not turn new work away while it waits.
*/
export async function drainRouterIngress(control: RouterMaintenanceControl): Promise<ServiceDrainOutcome> {
    const now = control.now ?? (() => performance.now());
    const observed = await control.query();
    if (!observed || observed.protocolVersion !== INGRESS_MAINTENANCE_PROTOCOL_VERSION || !observed.challenge)
        return { refusal: "the running ingress offers no verifiable maintenance drain" };
    if (observed.state !== "open") return { refusal: "the running ingress already has a maintenance transaction" };
    if (observed.blockers.some((blocker) => !blocker.isSettling)) {
        return { refusal: `owned work would be lost: ${describeBlockers(observed)}` };
    }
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
        if ((status.expiresInMs ?? 0) <= 0 || now() >= deadline || status.blockers.some((blocker) => !blocker.isSettling)) {
            await release();
            return { refusal: `owned work did not settle: ${describeBlockers(status) || status.state}` };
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
