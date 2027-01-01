/**
The caller's side of a planned OpenCLI browser service replacement.
*/
import { randomUUID } from "node:crypto";

import { writeErrorLine } from "@simulatorlife/autodev-runtime/shared/output";

import {
    OPENCLI_MAINTENANCE_PROTOCOL_VERSION,
    type OpencliMaintenanceStatus,
    type queryOpencliMaintenance,
    type requestOpencliMaintenance
} from "../shared/opencli-maintenance.ts";
import type { ServiceDrainOutcome } from "./router-maintenance.ts";

export interface OpencliMaintenanceControl {
    readonly query: () => ReturnType<typeof queryOpencliMaintenance>;
    readonly request: (
        action: Parameters<typeof requestOpencliMaintenance>[2],
        claim: Parameters<typeof requestOpencliMaintenance>[3]
    ) => ReturnType<typeof requestOpencliMaintenance>;
}

const QUERY_ATTEMPTS = 3;

/**
Ask for the service's state, again when a loaded machine made it miss the
reply deadline. Asking changes nothing, so it is safe to repeat.
*/
async function observeService(control: OpencliMaintenanceControl, attemptsLeft = QUERY_ATTEMPTS): Promise<OpencliMaintenanceStatus | null> {
    let observed: OpencliMaintenanceStatus | null;
    try {
        observed = await control.query();
    } catch {
        observed = null;
    }
    return observed === null && attemptsLeft > 1 ? observeService(control, attemptsLeft - 1) : observed;
}

const UNANSWERED = { refusal: "the running service offers no verifiable maintenance drain", isUnanswered: true } as const;

/**
Close the browser service to new turns if it is idle, or say why it was left
serving. A busy service is never fenced: its turns can run for hours, and the
Router routes to it until it is replaced.
*/
export async function drainOpencliProxy(control: OpencliMaintenanceControl): Promise<ServiceDrainOutcome> {
    const observed = await observeService(control);
    if (!observed || observed.protocolVersion !== OPENCLI_MAINTENANCE_PROTOCOL_VERSION || !observed.challenge) return UNANSWERED;
    if (observed.state !== "open") return { refusal: "another maintenance drain is in progress" };
    if (observed.activeWork > 0) return { refusal: `${observed.activeWork} browser operation(s) are running` };

    const claim = { incarnation: observed.incarnation.id, challenge: observed.challenge, nonce: randomUUID() };
    const isLeaseHeld = (status: OpencliMaintenanceStatus | null): boolean =>
        status?.protocolVersion === OPENCLI_MAINTENANCE_PROTOCOL_VERSION &&
        status.incarnation.id === claim.incarnation &&
        status.incarnation.pid === observed.incarnation.pid &&
        status.challenge === claim.challenge &&
        status.state === "drained" &&
        status.drainedFor === claim.nonce &&
        (status.expiresInMs ?? 0) > 0 &&
        status.activeWork === 0;
    const request = async (action: "drain" | "release"): Promise<OpencliMaintenanceStatus | null> => {
        try {
            return await control.request(action, claim);
        } catch {
            return null;
        }
    };
    let isReleased = false;
    const release = async (): Promise<void> => {
        // A confirmation on this caller object cannot reacquire its own lease.
        isReleased = true;
        if (!(await request("release"))) {
            writeErrorLine("OpenCLI maintenance release was not acknowledged; its owner retains expiry/reopen responsibility.");
        }
    };
    const status = await request("drain");
    if (!isLeaseHeld(status)) {
        // The drain's reply may be lost; abandon its exact challenge even when
        // it has not yet arrived. A competing owner cannot be reopened by it.
        await release();
        if (status?.state === "open" && status.activeWork > 0) return { refusal: `${status.activeWork} browser operation(s) are running` };
        return UNANSWERED;
    }
    return {
        lease: {
            pid: observed.incarnation.pid,
            confirm: async () => {
                if (isReleased) return false;
                const current = await request("drain");
                return !isReleased && isLeaseHeld(current);
            },
            release
        }
    };
}
