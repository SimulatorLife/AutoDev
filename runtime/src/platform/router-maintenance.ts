/**
The caller's side of a planned Router ingress replacement: obtain the serving
ingress's own proof that nothing it owns would be lost, and hold it while the
service manager replaces that exact process.
*/
import { randomUUID } from "node:crypto";

import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import { errorMessage } from "../shared/error-message.ts";
import type { IngressMaintenanceStatus, requestIngressMaintenance } from "../shared/router-ingress-client.ts";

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
A proof the ingress is holding. `confirm` asks that same process again, right
before the effect; `release` reopens it when the effect did not happen.
*/
export interface RouterMaintenanceLease {
    readonly pid: number;
    readonly confirm: () => Promise<boolean>;
    readonly release: () => Promise<void>;
}

export type RouterMaintenanceOutcome = { readonly lease: RouterMaintenanceLease } | { readonly refusal: string };

function describeBlockers(status: IngressMaintenanceStatus): string {
    return status.blockers.map(({ kind, count, detail }) => `${count} ${kind}${detail ? ` (${detail})` : ""}`).join(", ");
}

/**
Drain the ingress and return its committed lease, or say why it was refused.

Owned work that never settles by itself refuses before admission is touched,
so an install that cannot succeed does not turn new work away while it waits.
*/
export async function drainRouterIngress(control: RouterMaintenanceControl): Promise<RouterMaintenanceOutcome> {
    const now = control.now ?? (() => performance.now());
    const observed = await control.query();
    if (!observed) return { refusal: "the running ingress offers no verifiable maintenance drain" };
    if (observed.blockers.some((blocker) => !blocker.isSettling)) {
        return { refusal: `owned work would be lost: ${describeBlockers(observed)}` };
    }
    const request = { incarnation: observed.incarnation.id, nonce: randomUUID() };
    const isCommitted = (status: IngressMaintenanceStatus): boolean =>
        status.state === "committed" && status.incarnation.id === request.incarnation && status.incarnation.pid === observed.incarnation.pid;
    const release = async (): Promise<void> => {
        try {
            await control.request("release", request);
        } catch (error) {
            // The lease expires by itself, so an unreachable ingress still reopens.
            writeErrorLine(`Router ingress maintenance release was not acknowledged; it reopens when its lease expires: ${errorMessage(error)}`);
        }
    };
    const lease: RouterMaintenanceLease = {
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
    const attempt = async (): Promise<RouterMaintenanceOutcome> => {
        const status = await control.request("commit", request);
        if (isCommitted(status)) return { lease };
        if (now() >= deadline || status.blockers.some((blocker) => !blocker.isSettling)) {
            await release();
            return { refusal: `owned work did not settle: ${describeBlockers(status) || status.state}` };
        }
        await control.sleep(DRAIN_POLL_MS);
        return attempt();
    };
    try {
        await control.request("prepare", request);
        return await attempt();
    } catch (error) {
        await release();
        return { refusal: errorMessage(error) };
    }
}
