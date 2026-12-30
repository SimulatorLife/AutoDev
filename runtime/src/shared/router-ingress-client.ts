import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import path from "node:path";

import { errorMessage } from "./error-message.ts";
import type { HostPressureReading } from "./host-pressure/host-pressure-monitor.ts";
import type { XacpxOperatorRecoveryRequest } from "./xacpx-recovery-contract.ts";

/** Default managed Router lifecycle budgets. The outer launchd job must
outlive a candidate startup already in flight and the worker shutdown.
*/
export const ROUTER_WORKER_STARTUP_TIMEOUT_MS = 30_000;
export const ROUTER_WORKER_STARTUP_CLEANUP_TIMEOUT_MS = 5000;
export const ROUTER_WORKER_SHUTDOWN_TIMEOUT_MS = 60_000;
/** Client timeout for `/v1/generations` and `/v1/rollback`: covers one
already-queued worker startup plus this request's own startup, verification,
and bounded startup-failure cleanup.
*/
export const ROUTER_INGRESS_ACTIVATION_CLIENT_TIMEOUT_MS = (ROUTER_WORKER_STARTUP_TIMEOUT_MS + ROUTER_WORKER_STARTUP_CLEANUP_TIMEOUT_MS) * 2 + 10_000;
export const ROUTER_LAUNCHD_EXIT_TIMEOUT_SECONDS = Math.ceil((ROUTER_WORKER_STARTUP_TIMEOUT_MS + ROUTER_WORKER_SHUTDOWN_TIMEOUT_MS) / 1000) + 10;

// Increment when the stable ingress must be replaced to support a new
// required ownership, listener, shared-state RPC or lifecycle contract.
// Worker-only changes do not change this version.
export const ROUTER_INGRESS_CONTRACT_VERSION = 20;

// Shared-state wire version is independent of the ingress lifecycle version.
// Both the worker handshake and installer consume this single declaration.
// Version 13 requires managed-turn reasoningEffort propagation and
// reasoning_effort_unsupported admission denial.
export const SHARED_ROUTER_STATE_CONTRACT_VERSION = 13;

/**
Single authoritative catalogue of shared-state RPC actions supported by the
ingress owner and required by workers. Both worker negotiation and installer
qualification check this set so adding an RPC cannot drift behind the ingress.
*/
export const SHARED_ROUTER_STATE_RPC_ACTIONS = [
    "hello",
    "set_concurrency_limit",
    "record_concurrency_denial",
    "reset_concurrency_telemetry",
    "reserve_managed_turn",
    "bind_managed_executor",
    "register_managed_executor",
    "has_eligible_role_capacity",
    "inspect_role_eligibility",
    "reserve_specialized_turn",
    "authorize_specialized_turn",
    "release_managed_turn",
    "try_acquire_subagent_slot",
    "set_generation_subagent_slots",
    "release_subagent_slot",
    "patch_routing_policy",
    "apply_cooldown_delta",
    "update_active_provider_requests",
    "report_persisted_sections"
] as const;

export type SharedRouterStateAction = (typeof SHARED_ROUTER_STATE_RPC_ACTIONS)[number];

/**
Where the ingress keeps its sockets below the Codex home.
*/
export const ROUTER_INGRESS_RELATIVE_DIRECTORY = path.join("run", "router-ingress");

/**
The longest ingress directory under the Codex home that still leaves room
for the ingress's longest socket name within macOS's 104-byte `sun_path`.
A longer home uses a digest-named directory under `/tmp` instead.
*/
export const PREFERRED_INGRESS_DIRECTORY_MAX_BYTES = 76;

/**
Canonical private ingress directory, including the macOS Unix path limit.
*/
export function ingressSocketDirectory(codexHome: string): string {
    const preferred = path.join(codexHome, ROUTER_INGRESS_RELATIVE_DIRECTORY);
    if (Buffer.byteLength(preferred, "utf8") <= PREFERRED_INGRESS_DIRECTORY_MAX_BYTES) return preferred;
    const digest = createHash("sha256").update(preferred).digest("hex").slice(0, 16);
    return path.join("/tmp", `autodev-router-ingress-${digest}`);
}

export function ingressControlSocketPath(codexHome: string): string {
    return path.join(ingressSocketDirectory(codexHome), "control.sock");
}

export function routerSharedStateSocketPath(controlSocket: string): string {
    return path.join(path.dirname(controlSocket), "shared-state.sock");
}

/**
One ingress process. Its identity changes with every start, so an answer from
a predecessor can never authorize an effect on its successor.
*/
export interface IngressIncarnation {
    readonly id: string;
    readonly pid: number;
}

export type IngressMaintenanceState = "open" | "draining" | "committing" | "committed" | "reopening";

/**
One owner a whole-ingress replacement would lose or leave uncertain.
`isSettling` says it ends by itself, so waiting for it can succeed.
*/
export interface IngressMaintenanceBlocker {
    readonly kind:
        | "worker_starting"
        | "worker_recovering"
        | "generation_retiring"
        | "http_requests"
        | "delegated_executions"
        | "session_affinity"
        | "managed_turns"
        | "provider_requests"
        | "subagent_slots"
        | "worker_protocol_unsupported"
        | "shared_state_unavailable";
    readonly count: number;
    readonly detail?: string;
    readonly isSettling: boolean;
}

export interface IngressMaintenanceStatus {
    readonly incarnation: IngressIncarnation;
    readonly state: IngressMaintenanceState;
    readonly expiresInMs: number | null;
    readonly blockers: readonly IngressMaintenanceBlocker[];
}

export const INGRESS_MAINTENANCE_PATH = "/v1/maintenance";

export interface IngressStatusResponse {
    readonly ingressContractVersion?: number;
    readonly ingressReleaseName?: string | null;
    readonly xacpxSocketPath?: string | null;
    readonly sharedStateSocketPath?: string | null;
    readonly sharedStateContractVersion?: number | null;
    readonly sharedStateCapabilities?: readonly string[] | null;
    readonly hostPressure?: HostPressureReading | null;
    readonly ready: boolean;
    readonly activeGenerationId: string | null;
    readonly activeReleaseName: string | null;
    readonly rollbackGenerationId: string | null;
    readonly generations: ReadonlyArray<{
        readonly id: string;
        readonly state: "active" | "retiring" | "retired";
        readonly inFlight: number;
    }>;
}

export interface IngressActivationResponse {
    readonly activeGenerationId: string;
    readonly retiringGenerationId: string | null;
}

function controlRequest<T>(options: {
    controlSocket: string;
    controlToken: string;
    method: "GET" | "POST";
    pathname: string;
    body?: unknown;
    timeoutMs?: number;
}): Promise<{ status: number; body: T }> {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    return new Promise<{ status: number; body: T }>((resolve, reject) => {
        const request = httpRequest(
            {
                socketPath: options.controlSocket,
                path: options.pathname,
                method: options.method,
                headers: {
                    authorization: `Bearer ${options.controlToken}`,
                    accept: "application/json",
                    ...(payload !== undefined && {
                        "content-type": "application/json",
                        "content-length": Buffer.byteLength(payload)
                    })
                },
                timeout: options.timeoutMs ?? 15_000
            },
            (response) => {
                const chunks: Buffer[] = [];
                response.on("data", (chunk: Buffer) => {
                    chunks.push(chunk);
                });
                response.once("end", () => {
                    try {
                        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
                        resolve({ status: response.statusCode ?? 500, body: parsed });
                    } catch (error) {
                        reject(new Error(`Invalid JSON response from ingress ${options.pathname}: ${errorMessage(error)}`));
                    }
                });
                response.once("error", reject);
            }
        );
        request.once("timeout", () => {
            request.destroy(new Error(`Ingress request timed out: ${options.pathname}`));
        });
        request.once("error", reject);
        if (payload !== undefined) request.write(payload);
        request.end();
    });
}

export async function queryIngressStatus(controlSocket: string, controlToken: string, timeoutMs = 3000): Promise<IngressStatusResponse | null> {
    try {
        const result = await controlRequest<IngressStatusResponse>({
            controlSocket,
            controlToken,
            method: "GET",
            pathname: "/v1/status",
            timeoutMs
        });
        return result.status === 200 ? result.body : null;
    } catch {
        return null;
    }
}

export async function requestLiveXacpxRecovery(controlSocket: string, controlToken: string, request: XacpxOperatorRecoveryRequest): Promise<unknown> {
    const result = await controlRequest<{ error?: string; message?: string }>({
        controlSocket,
        controlToken,
        method: "POST",
        pathname: "/v1/xacpx/recovery",
        body: request,
        timeoutMs: 10_000
    });
    if (result.status !== 200) throw new Error(result.body.message ?? result.body.error ?? `XACPX owner recovery failed (${result.status})`);
    return result.body;
}

/**
The ingress's maintenance status, or null when it has none to give: it cannot
be reached, or it runs a release without the maintenance contract.
*/
export async function queryIngressMaintenance(controlSocket: string, controlToken: string): Promise<IngressMaintenanceStatus | null> {
    try {
        const result = await controlRequest<IngressMaintenanceStatus>({
            controlSocket,
            controlToken,
            method: "GET",
            pathname: INGRESS_MAINTENANCE_PATH,
            timeoutMs: 3000
        });
        return result.status === 200 ? result.body : null;
    } catch {
        return null;
    }
}

export async function requestIngressMaintenance(
    controlSocket: string,
    controlToken: string,
    action: "prepare" | "commit" | "release",
    request: { readonly incarnation: string; readonly nonce: string; readonly leaseMs?: number }
): Promise<IngressMaintenanceStatus> {
    const result = await controlRequest<IngressMaintenanceStatus & { error?: string }>({
        controlSocket,
        controlToken,
        method: "POST",
        pathname: `${INGRESS_MAINTENANCE_PATH}/${action}`,
        body: request,
        timeoutMs: 10_000
    });
    if (result.status !== 200) throw new Error(`Router ingress maintenance ${action} was refused: ${result.body.error ?? result.status}`);
    return result.body;
}

export async function rotateIngressControlSecret(controlSocket: string, controlToken: string): Promise<void> {
    const result = await controlRequest<{ rotated?: boolean }>({
        controlSocket,
        controlToken,
        method: "POST",
        pathname: "/v1/control-secret/rotate",
        timeoutMs: 3000
    });
    if (result.status !== 200 || result.body?.rotated !== true) {
        throw new Error(`Router ingress refused control-secret rotation (HTTP ${result.status})`);
    }
}

export async function activateIngressGeneration(
    controlSocket: string,
    controlToken: string,
    id: string,
    entry: string,
    timeoutMs = ROUTER_INGRESS_ACTIVATION_CLIENT_TIMEOUT_MS
): Promise<IngressActivationResponse> {
    const result = await controlRequest<IngressActivationResponse & { error?: string; message?: string }>({
        controlSocket,
        controlToken,
        method: "POST",
        pathname: "/v1/generations",
        body: { id, entry },
        timeoutMs
    });
    if (result.status !== 200) {
        throw new Error(result.body?.message ?? result.body?.error ?? `Ingress activation failed (${result.status})`);
    }
    return result.body;
}

export async function rollbackIngressGeneration(
    controlSocket: string,
    controlToken: string,
    id: string,
    timeoutMs = ROUTER_INGRESS_ACTIVATION_CLIENT_TIMEOUT_MS
): Promise<IngressActivationResponse> {
    const result = await controlRequest<IngressActivationResponse & { error?: string; message?: string }>({
        controlSocket,
        controlToken,
        method: "POST",
        pathname: "/v1/rollback",
        body: { id },
        timeoutMs
    });
    if (result.status !== 200) {
        throw new Error(result.body?.message ?? result.body?.error ?? `Ingress rollback failed (${result.status})`);
    }
    return result.body;
}

const GENERATION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,110}$/u;
const LEADING_DOTS = /^\.+/u;

/**
Derive a valid ingress generation ID (`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)
from `base` that no generation in `status` already uses. A base outside the
ID grammar becomes `release`; a used one gains the first free `.<n>` suffix.
*/
export function uniqueGenerationId(base: string, status: IngressStatusResponse | null): string {
    const candidate = GENERATION_ID_PATTERN.test(base) ? base : "release";
    const used = new Set(status?.generations.map((item) => item.id));
    if (status?.rollbackGenerationId) used.add(status.rollbackGenerationId);
    if (!used.has(candidate)) return candidate;
    let counter = 2;
    while (used.has(`${candidate}.${counter}`)) counter += 1;
    return `${candidate}.${counter}`;
}

/**
Derive a unique ingress generation ID for a content-addressed `.src-<hash>`
release entry.
*/
export function generationIdForRelease(workerEntryPath: string, status: IngressStatusResponse | null): string {
    const releaseDirectory = path.dirname(path.dirname(workerEntryPath));
    return uniqueGenerationId(path.basename(releaseDirectory).replace(LEADING_DOTS, ""), status);
}
