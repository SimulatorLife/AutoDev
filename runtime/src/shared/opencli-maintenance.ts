/**
The OpenCLI browser service's maintenance contract. One process owns every
browser execution, so a single conditional request both proves that nothing is
running and closes admission; there is no separate commit.
*/
import { z } from "zod";

import { readBoundedJsonResponse } from "./bounded-response.ts";
import { remainingMaintenanceLeaseMs } from "./maintenance-challenge.ts";

/**
The launchd job that supervises the browser service.
*/
export const LABEL_OPENCLI_PROXY = "com.codex.opencli-proxy";

export const OPENCLI_MAINTENANCE_PREFIX = "/internal/maintenance/";
export const OPENCLI_MAINTENANCE_STATUS_PATH = `${OPENCLI_MAINTENANCE_PREFIX}status`;
export const OPENCLI_MAINTENANCE_PROTOCOL_VERSION = 2;
export const OPENCLI_MAINTENANCE_ACTIONS = ["drain", "release"] as const;
export type OpencliMaintenanceAction = (typeof OPENCLI_MAINTENANCE_ACTIONS)[number];

/**
A drain nobody follows up on reopens by itself after this long.
*/
export const OPENCLI_MAINTENANCE_LEASE_MS = 30_000;

export const opencliMaintenanceRequestSchema = z.strictObject({ incarnation: z.uuid(), challenge: z.uuid(), nonce: z.uuid() });
export type OpencliMaintenanceClaim = Readonly<z.infer<typeof opencliMaintenanceRequestSchema>>;

const opencliMaintenanceStatusSchema = z
    .strictObject({
        protocolVersion: z.literal(OPENCLI_MAINTENANCE_PROTOCOL_VERSION),
        incarnation: z.strictObject({ id: z.uuid(), pid: z.number().int().positive() }),
        challenge: z.uuid(),
        state: z.enum(["open", "drained"]),
        /**
        Only the matching drain response discloses its caller's nonce. An
        authenticated status observation does not grant another caller's lease.
        */
        drainedFor: z.uuid().nullable(),
        expiresInMs: z.number().int().min(0).max(OPENCLI_MAINTENANCE_LEASE_MS).nullable(),
        activeWork: z.number().int().nonnegative()
    })
    .refine(({ state, expiresInMs, drainedFor }) => (state === "open" ? expiresInMs === null && drainedFor === null : expiresInMs !== null));
export type OpencliMaintenanceStatus = z.infer<typeof opencliMaintenanceStatusSchema>;

const MAINTENANCE_TIMEOUT_MS = 5000;
const MAINTENANCE_RESPONSE_MAX_BYTES = 4096;

async function readOpencliMaintenanceStatus(
    baseUrl: string,
    token: string,
    action: OpencliMaintenanceAction | "status",
    claim?: OpencliMaintenanceClaim
): Promise<OpencliMaintenanceStatus | null> {
    const startedAt = performance.now();
    const signal = AbortSignal.timeout(MAINTENANCE_TIMEOUT_MS);
    try {
        const response = await fetch(`${baseUrl}${OPENCLI_MAINTENANCE_PREFIX}${action}`, {
            method: claim ? "POST" : "GET",
            headers: { authorization: `Bearer ${token}`, ...(claim && { "content-type": "application/json" }) },
            ...(claim && { body: JSON.stringify(claim) }),
            redirect: "error",
            signal
        });
        if (!response.ok) return null;
        const body = await readBoundedJsonResponse(response, {
            maxBytes: MAINTENANCE_RESPONSE_MAX_BYTES,
            signal,
            label: "OpenCLI maintenance response"
        });
        const parsed = opencliMaintenanceStatusSchema.safeParse(body.kind === "ok" ? body.data : null);
        if (!parsed.success) return null;
        return { ...parsed.data, expiresInMs: remainingMaintenanceLeaseMs(parsed.data.expiresInMs, startedAt) };
    } catch {
        return null;
    }
}

/**
Observe the authenticated service's current challenge without acquiring it.
An older protocol cannot supply a verifiable replay-safe lease.
*/
export async function queryOpencliMaintenance(baseUrl: string, token: string): Promise<OpencliMaintenanceStatus | null> {
    const status = await readOpencliMaintenanceStatus(baseUrl, token, "status");
    return status?.drainedFor === null ? status : null;
}

/**
Ask the observed service to drain or reopen. Only the exact incarnation,
challenge and nonce can acknowledge the caller's lease. Unknown observations,
expired acknowledgements and legacy responses grant no replacement authority.
*/
export async function requestOpencliMaintenance(
    baseUrl: string,
    token: string,
    action: OpencliMaintenanceAction,
    claim: OpencliMaintenanceClaim
): Promise<OpencliMaintenanceStatus | null> {
    const status = await readOpencliMaintenanceStatus(baseUrl, token, action, claim);
    if (!status || status.incarnation.id !== claim.incarnation) return null;
    const isSameChallenge = status.challenge === claim.challenge;
    if (action === "release") return !isSameChallenge && status.state === "open" ? status : null;
    if (status.state === "open") return !isSameChallenge && status.activeWork > 0 ? status : null;
    return isSameChallenge && status.activeWork === 0 && status.drainedFor === claim.nonce && (status.expiresInMs ?? 0) > 0 ? status : null;
}
