/**
The OpenCLI browser service's maintenance contract. One process owns every
browser execution, so a single conditional request both proves that nothing is
running and closes admission; there is no separate commit.
*/
import { z } from "zod";

import { readBoundedJsonResponse } from "./bounded-response.ts";

export const OPENCLI_MAINTENANCE_PREFIX = "/internal/maintenance/";
export const OPENCLI_MAINTENANCE_ACTIONS = ["drain", "release"] as const;
export type OpencliMaintenanceAction = (typeof OPENCLI_MAINTENANCE_ACTIONS)[number];

/**
A drain nobody follows up on reopens by itself after this long.
*/
export const OPENCLI_MAINTENANCE_LEASE_MS = 30_000;

export const opencliMaintenanceRequestSchema = z.strictObject({ nonce: z.uuid() });

const opencliMaintenanceStatusSchema = z.strictObject({
    pid: z.number().int().positive(),
    /**
    The nonce admission is closed for, or null while it is open.
    */
    drainedFor: z.uuid().nullable(),
    activeWork: z.number().int().nonnegative()
});
export type OpencliMaintenanceStatus = z.infer<typeof opencliMaintenanceStatusSchema>;

const MAINTENANCE_TIMEOUT_MS = 5000;
const MAINTENANCE_RESPONSE_MAX_BYTES = 4096;

/**
Ask the service to drain or reopen. Null when it has no such contract, refuses
the credential, or cannot be reached.
*/
export async function requestOpencliMaintenance(
    baseUrl: string,
    token: string,
    action: OpencliMaintenanceAction,
    nonce: string
): Promise<OpencliMaintenanceStatus | null> {
    const signal = AbortSignal.timeout(MAINTENANCE_TIMEOUT_MS);
    try {
        const response = await fetch(`${baseUrl}${OPENCLI_MAINTENANCE_PREFIX}${action}`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ nonce }),
            redirect: "error",
            signal
        });
        const body = await readBoundedJsonResponse(response, {
            maxBytes: MAINTENANCE_RESPONSE_MAX_BYTES,
            signal,
            label: "OpenCLI maintenance response"
        });
        const parsed = opencliMaintenanceStatusSchema.safeParse(body.kind === "ok" ? body.data : null);
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}
