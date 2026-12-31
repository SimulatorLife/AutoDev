import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, request as httpRequest, type Server, type ServerResponse } from "node:http";
import path from "node:path";

import { ACP_CREATE_NOT_ADMITTED, ACP_CREATE_OUTCOME_HEADER, ACP_SESSION_ID_HEADER, ACP_SETTLEMENT_HEADER } from "../shared/acp-http-affinity.ts";
import { createSerialQueue } from "../shared/serial-queue.ts";
import type { XacpxCheckpointSuccession } from "../shared/xacpx-recovery-contract.ts";
import { AcpSessionCreates } from "./acp-session-creates.ts";
import { isControlApiPath } from "./control-plane-config.ts";
import type { IngressAdmission } from "./ingress-maintenance.ts";
import { SessionAffinityHistory } from "./session-affinity-history.ts";

export const DEFAULT_RETIREMENT_DRAIN_TIMEOUT_MS = 30_000;
/**
Upper bound on how long a retiring generation's running delegated executions
may hold it past the ordinary drain deadline. Matches the Router's longest
upstream turn, so a turn admitted just before cutover can finish.
*/
export const DEFAULT_EXECUTION_DRAIN_CEILING_MS = 7_200_000;
/**
Private parent-IPC message a managed worker sends whenever its count of
running delegated executions changes; it holds the worker's retirement.
*/
export const WORKER_EXECUTIONS_MESSAGE = "autodev-router-worker-executions";
export type RetirementProof = "unknown" | "open" | "worker_fenced" | "confirmed";
type RetirementProbe = () => Promise<RetirementProof>;

export const SESSION_GENERATION_LOST = Symbol("session_generation_lost");
export const SESSION_AFFINITY_UNAVAILABLE = Symbol("session_affinity_unavailable");
export const SESSION_RETIREMENT_PENDING = Symbol("session_retirement_pending");
export const INGRESS_MAINTENANCE = Symbol("ingress_maintenance");
export type SessionAffinityFailure =
    typeof SESSION_GENERATION_LOST | typeof SESSION_AFFINITY_UNAVAILABLE | typeof SESSION_RETIREMENT_PENDING | typeof INGRESS_MAINTENANCE;

const RETRYABLE_FAILURE_CODES = new Map<SessionAffinityFailure, string>([
    [SESSION_RETIREMENT_PENDING, "router_generation_retirement_pending"],
    [INGRESS_MAINTENANCE, "router_maintenance"]
]);

const HOP_BY_HOP_HEADERS = [
    "connection",
    "proxy-connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade"
];

/**
Forward end-to-end headers only, including Connection-nominated fields.
*/
function endToEndHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
    const result = { ...headers };
    const connectionTokens = String(headers.connection ?? "")
        .split(",")
        .map((token) => token.trim().toLowerCase());
    for (const token of [...HOP_BY_HOP_HEADERS, ...connectionTokens]) delete result[token];
    return result;
}

/**
A worker's private listener; only the ingress owns the public port.
*/
export interface RouterGenerationEndpoint {
    id: string;
    host: string;
    port: number;
    xacpxJournalVersion?: number;
}

/**
Every generation transition the ingress and its supervisor report. Restart
and rollback name the generation whose release the new one runs.
*/
export type RouterIngressEvent =
    | { phase: "generation_activated"; generationId: string }
    | { phase: "generation_retired"; generationId: string; quiescence: "verified" | "unverified" }
    | {
          phase: "generation_drain_deadline_expired";
          generationId: string;
          inFlight: number;
      }
    | {
          phase: "generation_interrupted";
          generationId: string;
          inFlight: number;
          activeExecutions: number;
      }
    | {
          phase: "generation_drain_held";
          generationId: string;
          inFlight: number;
          activeExecutions: number;
      }
    | { phase: "successor_readiness_failed"; generationId: string }
    | {
          phase: "generation_worker_exited";
          generationId: string;
          exitCode: number | null;
          signal: string | null;
      }
    | {
          phase: "generation_restarted" | "generation_rolled_back";
          generationId: string;
          sourceGenerationId: string;
      }
    | { phase: "generation_restart_exhausted"; generationId: string }
    | { phase: "generation_worker_unhealthy"; generationId: string }
    | { phase: "generation_recovery_scheduled"; generationId: string }
    | { phase: "client_disconnected"; generationId: string; requestId: string }
    | {
          phase: "backend_connection_failed";
          generationId: string;
          requestId: string;
      };

interface Generation {
    endpoint: RouterGenerationEndpoint;
    state: "active" | "retiring" | "retired";
    isReady: boolean;
    requests: Set<AbortController>;
    sessions: Set<string>;
    /**
  Delegated executions (XACPX worker turns) the worker reports as running.
  They outlive any one RPC, so request accounting cannot see them.
  */
    activeExecutions: number;
    drainStartedAt?: number;
    drainDeadlineAt?: number;
    readonly probeRetirement?: RetirementProbe;
    isRetirementProbePending: boolean;
    retirementProof: RetirementProof;
    isDrainDeadlinePassed: boolean;
    hasReportedDrainHold: boolean;
    isRetirementForced: boolean;
    drainTimer?: NodeJS.Timeout;
    retired: Promise<void>;
    resolveRetired: () => void;
}

export interface GenerationRequestAdmission {
    readonly generationId: string;
    readonly signal: AbortSignal;
    finish(): void;
}

const MCP_SESSION_KEY_PREFIX = "mcp:";
const XACPX_SESSION_KEY_PREFIX = "xacpx:";

function xacpxAffinityKey(coordinatorSession: string): string {
    return XACPX_SESSION_KEY_PREFIX + coordinatorSession;
}

const ACP_SESSION_PATH_PATTERN = /^\/v1\/acp\/sessions\/([^/]+)(?:\/(?:prompt|cancel))?$/u;

interface SessionClaim {
    readonly generationId: string;
    // An ACP session's creates; the claim is forgotten when none left a session.
    readonly creates: AcpSessionCreates;
}

interface SessionAffinity {
    key: string;
    endsSession: boolean;
    isMcp?: boolean;
    isAcpCreation?: boolean;
    claim?: SessionClaim;
    // What a close can account for, read when it is sent.
    unansweredCreates?: number;
}

const ACP_SETTLEMENT_PATTERN = /^[1-9]\d{0,14}$/u;

function acpSettlement(headers: IncomingHttpHeaders): number | null {
    const value = headerValue(headers, ACP_SETTLEMENT_HEADER);
    return value !== null && ACP_SETTLEMENT_PATTERN.test(value) ? Number(value) : null;
}

function writeAffinityFailure(response: ServerResponse, failure: SessionAffinityFailure, isMcp: boolean): void {
    const isUnavailable = failure !== SESSION_GENERATION_LOST;
    const retryableCode = RETRYABLE_FAILURE_CODES.get(failure);
    response.writeHead(isUnavailable ? 503 : isMcp ? 404 : 410, {
        "content-type": "application/json",
        "cache-control": "no-store",
        ...(retryableCode !== undefined && { "retry-after": "1" })
    });
    const body = isUnavailable
        ? { error: { code: retryableCode ?? "router_session_affinity_unavailable" } }
        : isMcp
          ? {
                jsonrpc: "2.0",
                error: { code: -32_001, message: "Session not found" },
                id: null
            }
          : { error: { code: "router_session_generation_lost" } };
    response.end(JSON.stringify(body));
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | null {
    const raw = headers[name];
    if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
    if (Array.isArray(raw) && typeof raw[0] === "string" && raw[0].trim()) {
        return raw[0].trim();
    }
    return null;
}

function requestPathname(rawUrl: string | undefined): string {
    try {
        return new URL(rawUrl ?? "/", "http://127.0.0.1").pathname;
    } catch {
        return "/";
    }
}

/**
The session a worker holds state for, or null when any worker can answer.
Only ACP and MCP sessions live inside a worker process; a header that merely
names the caller's own session pins nothing.
*/
function extractSessionAffinity(request: IncomingMessage, headers: IncomingHttpHeaders): SessionAffinity | null {
    const pathname = requestPathname(request.url);
    if (pathname === "/v1/acp/sessions" && request.method === "POST") {
        const id = headerValue(headers, ACP_SESSION_ID_HEADER) ?? randomUUID();
        headers[ACP_SESSION_ID_HEADER] = id;
        return { key: `acp:${id}`, endsSession: false, isAcpCreation: true };
    }
    const acpMatch = ACP_SESSION_PATH_PATTERN.exec(pathname);
    if (acpMatch) {
        try {
            const sessionId = decodeURIComponent(acpMatch[1] ?? "").trim();
            if (sessionId) {
                const isItemPath = !pathname.endsWith("/prompt") && !pathname.endsWith("/cancel");
                return {
                    key: `acp:${sessionId}`,
                    endsSession: request.method === "DELETE" && isItemPath
                };
            }
        } catch {
            /*
      ignore invalid URI component
      */
        }
    }
    const mcpId = headerValue(headers, "mcp-session-id");
    if (mcpId) {
        return {
            key: MCP_SESSION_KEY_PREFIX + mcpId,
            endsSession: request.method === "DELETE",
            isMcp: true
        };
    }
    return null;
}

export interface RouterIngressOptions {
    readinessTimeoutMs?: number;
    /**
    Timeout for health probes after a worker has become active.
    */
    healthProbeTimeoutMs?: number;
    retirementDrainTimeoutMs?: number;
    executionDrainCeilingMs?: number;
    onEvent?: (event: RouterIngressEvent) => void;
}

/**
Stable public HTTP listener. Each request captures its backend at admission,
so replacing the active generation cannot move an established SSE stream.
The worker remains independently responsible for authentication, routing,
request handling, Control API authorization and provider telemetry.
*/
export class RouterIngress {
    private readonly generations = new Map<string, Generation>();
    private readonly sessionGenerations = new Map<string, SessionClaim>();
    private sessionHistory?: SessionAffinityHistory;
    private active: Generation | null = null;
    private admission: IngressAdmission = "open";
    /**
    Admitted Control API reads. They observe and own nothing, so planned
    maintenance ends them instead of waiting on a stream that never settles.
    */
    private readonly observations = new Set<AbortController>();
    private readonly serialized = createSerialQueue();
    private readonly readinessTimeoutMs: number;
    private readonly healthProbeTimeoutMs: number;
    private readonly retirementDrainTimeoutMs: number;
    private readonly executionDrainCeilingMs: number;
    private readonly onEvent: (event: RouterIngressEvent) => void;

    readonly server: Server;

    constructor(options: RouterIngressOptions = {}) {
        this.readinessTimeoutMs = options.readinessTimeoutMs ?? 5000;
        this.healthProbeTimeoutMs = options.healthProbeTimeoutMs ?? 10_000;
        this.retirementDrainTimeoutMs = options.retirementDrainTimeoutMs ?? DEFAULT_RETIREMENT_DRAIN_TIMEOUT_MS;
        if (
            !Number.isSafeInteger(this.retirementDrainTimeoutMs) ||
            this.retirementDrainTimeoutMs < 1 ||
            this.retirementDrainTimeoutMs > 2_147_483_647
        ) {
            throw new Error("Invalid ingress retirement drain timeout");
        }
        this.executionDrainCeilingMs = options.executionDrainCeilingMs ?? DEFAULT_EXECUTION_DRAIN_CEILING_MS;
        if (
            !Number.isSafeInteger(this.executionDrainCeilingMs) ||
            this.executionDrainCeilingMs < this.retirementDrainTimeoutMs ||
            this.executionDrainCeilingMs > 2_147_483_647
        ) {
            throw new Error("Invalid ingress execution drain ceiling");
        }
        this.onEvent = options.onEvent ?? (() => undefined);
        this.server = createServer((request, response) => this.forward(request, response));
        // HTTP upgrades cannot be forwarded by the HTTP/SSE adapter. Refuse
        // explicitly before admission rather than silently dropping the socket.
        this.server.on("upgrade", (_request, socket) => {
            socket.once("error", () => socket.destroy());
            socket.end("HTTP/1.1 501 Not Implemented\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", () => socket.destroy());
        });
        this.server.keepAliveTimeout = 65_000;
        this.server.headersTimeout = 66_000;
    }

    private beginRetirement(generation: Generation): void {
        generation.state = "retiring";
        generation.drainStartedAt = performance.now();
        generation.drainDeadlineAt = generation.drainStartedAt + this.retirementDrainTimeoutMs;
        this.scheduleDrainCheck(generation);
        this.finishRetirement(generation);
    }

    /**
    An asynchronous zero is not a retirement witness. The bounded ordinary
    deadline permits a conditional worker fence despite remaining affinity;
    a busy or unresponsive worker stays routable until settlement or the
    separate execution ceiling.
    */
    private scheduleDrainCheck(generation: Generation): void {
        if (generation.state !== "retiring" || generation.isRetirementForced) return;
        clearTimeout(generation.drainTimer);
        const now = performance.now();
        const ceiling = (generation.drainStartedAt ?? now) + this.executionDrainCeilingMs;
        const retryAt = now + Math.min(1000, this.retirementDrainTimeoutMs);
        const canProbe = generation.probeRetirement !== undefined && generation.retirementProof !== "confirmed";
        const canProbeEarly = canProbe && generation.requests.size === 0 && generation.sessions.size === 0;
        const deadline = generation.drainDeadlineAt ?? now;
        const next = generation.isDrainDeadlinePassed ? (canProbe ? retryAt : ceiling) : canProbeEarly ? Math.min(retryAt, deadline) : deadline;
        const checkAt = Math.min(ceiling, next);
        generation.drainTimer = setTimeout(() => this.onDrainDeadline(generation), Math.max(1, Math.ceil(checkAt - now)));
        generation.drainTimer.unref();
    }

    private onDrainDeadline(generation: Generation): void {
        if (generation.state !== "retiring" || generation.isRetirementForced) return;
        const now = performance.now();
        if (now >= (generation.drainStartedAt ?? now) + this.executionDrainCeilingMs) {
            this.expireDrain(generation);
            return;
        }
        if (!generation.isDrainDeadlinePassed && now >= (generation.drainDeadlineAt ?? now)) {
            generation.isDrainDeadlinePassed = true;
            if (generation.retirementProof !== "confirmed" && !generation.hasReportedDrainHold) {
                generation.hasReportedDrainHold = true;
                this.report({
                    phase: "generation_drain_held",
                    generationId: generation.endpoint.id,
                    inFlight: generation.requests.size,
                    activeExecutions: generation.activeExecutions
                });
            }
        }
        this.finishRetirement(generation);
        this.scheduleDrainCheck(generation);
    }

    private async requestRetirementProof(generation: Generation): Promise<void> {
        if (generation.isRetirementProbePending || !generation.probeRetirement) return;
        generation.isRetirementProbePending = true;
        let proof: RetirementProof = "unknown";
        try {
            proof = await generation.probeRetirement();
        } catch {
            // A missing proof is not a successful fence; retry only within
            // the existing ceiling.
        }
        this.settleRetirementProof(generation, proof);
    }

    private settleRetirementProof(generation: Generation, proof: RetirementProof): void {
        generation.isRetirementProbePending = false;
        if (generation.state !== "retiring" || generation.isRetirementForced) return;
        if (proof === "worker_fenced" || proof === "open") generation.retirementProof = proof;
        if (proof !== "confirmed") {
            // A worker that has or may have fenced itself cannot be reopened by
            // an unrelated, failed or delayed shared-state observation.
            this.scheduleDrainCheck(generation);
            return;
        }
        // The authenticated worker has closed its admission, and the
        // shared reservations owner atomically confirmed its own fence.
        // Remaining old transport affinities can no longer start work.
        generation.retirementProof = "confirmed";
        this.expireGenerationSessions(generation);
        this.finishRetirement(generation);
    }

    private expireDrain(generation: Generation): void {
        if (generation.state !== "retiring") return;
        clearTimeout(generation.drainTimer);
        // The bounded execution ceiling is a forced retirement, not a claim
        // that the last observed worker activity settled.
        generation.isRetirementForced = true;
        this.report({
            phase: "generation_drain_deadline_expired",
            generationId: generation.endpoint.id,
            inFlight: generation.requests.size
        });
        this.expireGenerationSessions(generation);
        for (const request of generation.requests) request.abort();
        this.finishRetirement(generation);
    }

    private expireGenerationSessions(generation: Generation): void {
        // Unknown MCP IDs already receive 404. Keep other owners so caller-assigned
        // identities cannot be mistaken for first use after the worker is gone.
        for (const key of generation.sessions) {
            if (this.sessionHistory || key.startsWith(MCP_SESSION_KEY_PREFIX)) {
                this.sessionGenerations.delete(key);
            }
        }
        generation.sessions.clear();
    }

    private admitRequest(generation: Generation, isObservation = false): GenerationRequestAdmission {
        const request = new AbortController();
        generation.requests.add(request);
        if (isObservation) this.observations.add(request);
        return {
            generationId: generation.endpoint.id,
            signal: request.signal,
            finish: () => {
                this.observations.delete(request);
                if (generation.requests.delete(request)) {
                    this.finishRetirement(generation);
                }
            }
        };
    }

    private finishRetirement(generation: Generation): void {
        if (generation.state !== "retiring") return;
        if (!generation.isRetirementForced && generation.retirementProof !== "confirmed") {
            // Once a request has been admitted, it may still be in transit to
            // the worker. Never close its admission before it gets a chance
            // to execute. The post-deadline probe fences only when no such
            // transport is outstanding; known active affinity stays routable.
            if (
                generation.requests.size === 0 &&
                (generation.sessions.size === 0 ||
                    generation.retirementProof === "worker_fenced" ||
                    (generation.isDrainDeadlinePassed && generation.activeExecutions === 0))
            ) {
                void this.requestRetirementProof(generation);
            }
            return;
        }
        if (generation.requests.size > 0 || generation.sessions.size > 0) return;
        clearTimeout(generation.drainTimer);
        generation.state = "retired";
        generation.resolveRetired();
        this.report({
            phase: "generation_retired",
            generationId: generation.endpoint.id,
            quiescence: generation.isRetirementForced ? "unverified" : "verified"
        });
    }

    private probeReadiness(endpoint: RouterGenerationEndpoint, timeoutMs = this.readinessTimeoutMs): Promise<boolean> {
        return new Promise<boolean>((resolve) => {
            const probe = httpRequest(
                {
                    hostname: endpoint.host,
                    port: endpoint.port,
                    path: "/health/readiness",
                    method: "GET",
                    headers: { accept: "application/json", connection: "close" },
                    timeout: timeoutMs
                },
                (response) => {
                    const chunks: Buffer[] = [];
                    let size = 0;
                    response.on("data", (chunk: Buffer) => {
                        size += chunk.length;
                        if (size > 4096) {
                            probe.destroy();
                            return;
                        }
                        chunks.push(chunk);
                    });
                    response.once("end", () => {
                        try {
                            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                                status?: string;
                                router?: string;
                                lifecycle?: { state?: string; draining?: boolean };
                            };
                            resolve(
                                response.statusCode === 200 &&
                                    body.status === "ready" &&
                                    body.router === "codex-model-router" &&
                                    body.lifecycle?.state === "ready" &&
                                    body.lifecycle.draining === false
                            );
                        } catch {
                            resolve(false);
                        }
                    });
                    response.once("error", () => resolve(false));
                }
            );
            probe.once("timeout", () => {
                probe.destroy();
                resolve(false);
            });
            probe.once("error", () => resolve(false));
            probe.end();
        });
    }

    private unpinSession(generation: Generation, key: string): void {
        if (this.sessionGenerations.get(key)?.generationId === generation.endpoint.id) {
            if (!key.startsWith(MCP_SESSION_KEY_PREFIX)) {
                this.sessionHistory?.forget(key);
            }
            this.sessionGenerations.delete(key);
        }
        generation.sessions.delete(key);
    }

    private pinSession(generation: Generation, key: string): boolean {
        if (generation.retirementProof === "confirmed" || generation.isRetirementForced || generation.state === "retired") return false;
        const previousId = this.sessionGenerations.get(key)?.generationId;
        if (previousId) return previousId === generation.endpoint.id;
        if (this.sessionHistory && !key.startsWith(MCP_SESSION_KEY_PREFIX) && !this.sessionHistory.claim(key)) {
            return false;
        }
        this.sessionGenerations.set(key, { generationId: generation.endpoint.id, creates: new AcpSessionCreates() });
        generation.sessions.add(key);
        return true;
    }

    private resolveTargetGeneration(affinity: SessionAffinity | null): Generation | SessionAffinityFailure | null {
        const target = this.active;
        if (!affinity) return target;
        const claim = this.sessionGenerations.get(affinity.key);
        if (claim) {
            const pinned = this.generations.get(claim.generationId);
            if (!pinned || pinned.state === "retired" || pinned.retirementProof === "confirmed" || pinned.isRetirementForced)
                return SESSION_GENERATION_LOST;
            // No fresh old-affinity request may cross a conditional fence in
            // flight. Refuse before forwarding, retaining its exact affinity
            // and making a busy probe retryable rather than losing the owner.
            if (pinned.isRetirementProbePending || pinned.retirementProof === "worker_fenced") return SESSION_RETIREMENT_PENDING;
            this.useClaim(affinity, claim);
            return pinned;
        }
        // MCP IDs are assigned by the worker and captured on its response.
        if (affinity.isMcp) return SESSION_GENERATION_LOST;
        try {
            // ACP item/prompt/cancel routes cannot create a session. Preserve
            // a durable lost owner's refusal; otherwise let the active worker
            // answer the lookup/error without manufacturing an affinity.
            const mayCreate = !affinity.key.startsWith("acp:") || affinity.isAcpCreation;
            if (mayCreate && target && !affinity.endsSession) {
                if (!this.pinSession(target, affinity.key)) return SESSION_GENERATION_LOST;
                this.useClaim(affinity, this.sessionGenerations.get(affinity.key)!);
                return target;
            }
            return this.sessionHistory?.has(affinity.key) ? SESSION_GENERATION_LOST : target;
        } catch {
            return SESSION_AFFINITY_UNAVAILABLE;
        }
    }

    private useClaim(affinity: SessionAffinity, claim: SessionClaim): void {
        affinity.claim = claim;
        if (affinity.isAcpCreation) claim.creates.begin();
        else if (affinity.endsSession) affinity.unansweredCreates = claim.creates.beginClose();
    }

    private hasCurrentClaim(affinity: SessionAffinity): affinity is SessionAffinity & { claim: SessionClaim } {
        return affinity.claim !== undefined && this.sessionGenerations.get(affinity.key) === affinity.claim;
    }

    private settleAcpCreation(
        generation: Generation,
        affinity: SessionAffinity,
        upstreamHeaders: IncomingHttpHeaders,
        statusCode: number
    ): SessionAffinityFailure | null {
        const responseId = headerValue(upstreamHeaders, ACP_SESSION_ID_HEADER);
        const isExactId = responseId !== null && affinity.key === `acp:${responseId}`;
        const isPreAdmissionRejection =
            isExactId && statusCode >= 400 && statusCode < 500 && headerValue(upstreamHeaders, ACP_CREATE_OUTCOME_HEADER) === ACP_CREATE_NOT_ADMITTED;
        // Never import a different response ID or treat an ordinary 400,
        // disconnect or uncertain execution as non-admission.
        const isForAnotherId = responseId !== null && !isExactId;
        this.settleAcpCreate(
            generation,
            affinity,
            isPreAdmissionRejection
                ? { hasMadeNothing: true }
                : { hasMadeNothing: false, settlement: isForAnotherId ? null : acpSettlement(upstreamHeaders) }
        );
        return isForAnotherId ? SESSION_AFFINITY_UNAVAILABLE : null;
    }

    /**
  Count one create's outcome against the claim it used, once: a create that
  ends without an answer settles as one that may have made the session.
  */
    private settleAcpCreate(generation: Generation, affinity: SessionAffinity, outcome: Parameters<AcpSessionCreates["settle"]>[0]): void {
        if (!affinity.claim) return;
        affinity.claim.creates.settle(outcome);
        this.forgetClosedAcpSession(generation, affinity);
        delete affinity.claim;
    }

    private settleAcpClose(generation: Generation, affinity: SessionAffinity, settlement: number | null): void {
        if (settlement === null) return;
        affinity.claim?.creates.settleClose(settlement, affinity.unansweredCreates ?? 0);
        this.forgetClosedAcpSession(generation, affinity);
    }

    private forgetClosedAcpSession(generation: Generation, affinity: SessionAffinity): void {
        if (this.hasCurrentClaim(affinity) && affinity.claim.creates.hasNoSession) this.unpinSession(generation, affinity.key);
    }

    private captureResponseSessionAffinity(
        generation: Generation,
        requestAffinity: SessionAffinity | null,
        upstreamHeaders: IncomingHttpHeaders,
        statusCode: number
    ): SessionAffinityFailure | null {
        try {
            if (requestAffinity?.isAcpCreation) {
                return this.settleAcpCreation(generation, requestAffinity, upstreamHeaders, statusCode);
            }
            if (requestAffinity?.endsSession) {
                const isOk = statusCode >= 200 && statusCode < 300;
                if (requestAffinity.key.startsWith("acp:")) {
                    const isEnded =
                        headerValue(upstreamHeaders, ACP_SESSION_ID_HEADER) === requestAffinity.key.slice(4) &&
                        headerValue(upstreamHeaders, "x-autodev-session-ended") === "1";
                    if (isEnded) this.settleAcpClose(generation, requestAffinity, acpSettlement(upstreamHeaders));
                    if (isOk || isEnded) return null;
                } else if (isOk) {
                    if (this.hasCurrentClaim(requestAffinity)) this.unpinSession(generation, requestAffinity.key);
                    return null;
                }
            }
            const mcpId = headerValue(upstreamHeaders, "mcp-session-id");
            if (mcpId && !this.pinSession(generation, MCP_SESSION_KEY_PREFIX + mcpId)) return SESSION_GENERATION_LOST;
        } catch {
            return SESSION_AFFINITY_UNAVAILABLE;
        }
        return null;
    }

    /**
  Whether a lost coordinator's durable journal still proves that it can own
  the session it is restoring.
  */
    private canRestoreXacpxJournal(input: {
        readonly workspace: string | undefined;
        readonly checkpointAvailable: boolean;
        readonly checkpointVersion: number;
    }): boolean {
        return Boolean(
            input.workspace &&
            input.checkpointAvailable &&
            (this.active?.endpoint.xacpxJournalVersion ?? 0) >= input.checkpointVersion &&
            this.active?.state === "active"
        );
    }

    /**
  The generation a lost XACPX coordinator claims as its successor.

  A journal outlives both a closed affinity claim and a lost generation, so
  the successor is claimed only while the coordinator's own evidence still
  proves that it owned the coordinator.
  */
    private restoreXacpxGeneration(input: {
        readonly generation: Generation | SessionAffinityFailure | null;
        readonly key: string | null;
        readonly workspace: string | undefined;
        readonly isJournalExists: boolean;
        readonly canRestoreJournal: boolean;
    }): Generation | SessionAffinityFailure | null {
        if (input.generation !== SESSION_GENERATION_LOST) return input.generation;
        if (!input.key || !input.workspace) return input.generation;
        const hasEvidence = input.isJournalExists ? input.canRestoreJournal : this.sessionHistory?.isIdleXacpx(input.key, input.workspace);
        if (!hasEvidence) return input.generation;
        const active = this.active;
        if (!active || active.state !== "active") return input.generation;
        this.sessionGenerations.set(input.key, { generationId: active.endpoint.id, creates: new AcpSessionCreates() });
        active.sessions.add(input.key);
        return active;
    }

    /**
  Record or invalidate the idle evidence for a claimed XACPX session.
  */
    private updateIdleXacpxEvidence(input: {
        readonly key: string;
        readonly history: SessionAffinityHistory;
        readonly newlyClaimed: boolean | undefined;
        readonly workspace: string | undefined;
        readonly isJournalExists: boolean;
        readonly readOnly: boolean;
    }): void {
        if (input.newlyClaimed && input.workspace && !input.isJournalExists) {
            input.history.markIdleXacpx(input.key, input.workspace);
        } else if (input.newlyClaimed || (!input.readOnly && (!input.workspace || !input.history.isIdleXacpx(input.key, input.workspace)))) {
            input.history.invalidateIdleXacpx(input.key);
        }
    }

    /**
    Whether planned maintenance still admits this session. A session some
    generation already owns may settle its work; anything else is fresh.
    */
    private isAdmitting(key: string | null, isStartingWork = false): boolean {
        if (this.admission === "open") return true;
        return !isStartingWork && this.admission === "owned_only" && key !== null && this.sessionGenerations.has(key);
    }

    private forward(request: IncomingMessage, response: ServerResponse): void {
        // The stable listener owns its readiness; ordinary health, Control API and
        // model routes pass unchanged to the selected worker generation.
        if (request.method === "GET" && request.url === "/_autodev/ingress/readiness") {
            const status = this.getStatus();
            response.writeHead(status.ready ? 200 : 503, {
                "content-type": "application/json",
                "cache-control": "no-store"
            });
            response.end(JSON.stringify(status));
            return;
        }
        const headers = endToEndHeaders(request.headers);
        // Worker-only receipt vocabulary must not arrive from the caller.
        delete headers[ACP_CREATE_OUTCOME_HEADER];
        const affinity = extractSessionAffinity(request, headers);
        if (!this.isAdmitting(affinity?.key ?? null)) {
            writeAffinityFailure(response, INGRESS_MAINTENANCE, false);
            return;
        }
        const generation = this.resolveTargetGeneration(affinity);
        if (typeof generation === "symbol") {
            writeAffinityFailure(response, generation, affinity?.isMcp === true);
            return;
        }
        this.forwardToGeneration(generation, request, response, headers, affinity);
    }

    private forwardToGeneration(
        generation: Generation | null,
        request: IncomingMessage,
        response: ServerResponse,
        headers: IncomingHttpHeaders,
        requestAffinity: SessionAffinity | null,
        isObservation = false
    ): void {
        if (!generation) {
            response.writeHead(503, {
                "content-type": "application/json",
                "retry-after": "1"
            });
            response.end(JSON.stringify({ error: { code: "router_generation_unavailable" } }));
            return;
        }
        const requestIdHeader = headers["x-request-id"];
        const requestId = typeof requestIdHeader === "string" ? requestIdHeader : randomUUID();
        headers["x-request-id"] = requestId;
        let isBackendCompleted = false;
        const backend = httpRequest(
            {
                hostname: generation.endpoint.host,
                port: generation.endpoint.port,
                method: request.method,
                path: request.url,
                headers
            },
            (upstream) => {
                if (signal.aborted) {
                    upstream.destroy();
                    return;
                }
                const statusCode = upstream.statusCode ?? 502;
                const failure = this.captureResponseSessionAffinity(generation, requestAffinity, upstream.headers, statusCode);
                if (failure) {
                    upstream.destroy();
                    writeAffinityFailure(response, failure, requestAffinity?.isMcp === true);
                    return;
                }
                const responseHeaders = endToEndHeaders(upstream.headers);
                delete responseHeaders[ACP_CREATE_OUTCOME_HEADER];
                delete responseHeaders[ACP_SETTLEMENT_HEADER];
                response.writeHead(statusCode, responseHeaders);
                upstream.pipe(response);
                upstream.once("end", () => {
                    isBackendCompleted = true;
                });
                upstream.once("error", () => response.destroy());
            }
        );
        const { signal, finish } = this.admitRequest(generation, isObservation);
        signal.addEventListener(
            "abort",
            () => {
                backend.destroy();
                // A response already flushed must not close a reused keep-alive socket.
                if (!response.writableFinished) response.destroy();
                finish();
            },
            { once: true }
        );
        request.once("aborted", () => backend.destroy());
        response.once("close", () => {
            if (!isBackendCompleted && !signal.aborted && !response.writableEnded)
                this.report({
                    phase: "client_disconnected",
                    generationId: generation.endpoint.id,
                    requestId
                });
            backend.destroy();
            if (requestAffinity?.isAcpCreation) this.settleAcpCreate(generation, requestAffinity, { hasMadeNothing: false, settlement: null });
            finish();
        });
        backend.once("error", () => {
            if (signal.aborted || response.destroyed) return;
            if (response.headersSent) {
                response.destroy();
            } else {
                this.report({
                    phase: "backend_connection_failed",
                    generationId: generation.endpoint.id,
                    requestId
                });
                response.writeHead(502, { "content-type": "application/json" });
                response.end(JSON.stringify({ error: { code: "router_backend_unavailable" } }));
            }
        });
        request.pipe(backend);
    }

    listen(port: number, host: string): Promise<void> {
        return new Promise((resolve, reject) => {
            const onError = (error: Error) => {
                this.server.off("listening", onListening);
                reject(error);
            };
            const onListening = () => {
                this.server.off("error", onError);
                resolve();
            };
            this.server.once("error", onError);
            this.server.once("listening", onListening);
            this.server.listen(port, host);
        });
    }

    openSessionHistory(directory: string): void {
        this.sessionHistory = new SessionAffinityHistory(directory);
    }

    closeSessionHistory(): void {
        this.sessionHistory?.close();
    }

    getStatus(): {
        ready: boolean;
        activeGenerationId: string | null;
        generations: Array<{
            id: string;
            state: Generation["state"];
            inFlight: number;
            activeExecutions: number;
        }>;
    } {
        return {
            ready: this.active?.isReady === true && this.admission === "open",
            activeGenerationId: this.active?.endpoint.id ?? null,
            generations: Array.from(this.generations.values(), (generation) => ({
                id: generation.endpoint.id,
                state: generation.state,
                inFlight: generation.requests.size,
                activeExecutions: generation.activeExecutions
            }))
        };
    }

    setAdmission(admission: IngressAdmission): void {
        this.admission = admission;
    }

    endObservations(): void {
        for (const observation of this.observations) observation.abort();
    }

    /**
    What the active generation owns beyond its reported counts: requests that
    are not mere observation, client sessions no successor could restore, and
    coordinators a replacement would interrupt, each with whether it settles.
    The caller judges a coordinator's journal, and answers null when it has
    none; only then can the durable empty-session evidence speak for it.
    */
    activeOwnership(readSuccession: (coordinatorSession: string) => XacpxCheckpointSuccession | null): {
        readonly requests: number;
        readonly activeExecutions: number;
        readonly unrestorableSessions: ReadonlyMap<string, number>;
        readonly heldCoordinators: ReadonlyMap<string, { readonly isSettling: boolean }>;
    } {
        const unrestorableSessions = new Map<string, number>();
        const heldCoordinators = new Map<string, { readonly isSettling: boolean }>();
        const sessions = this.active?.sessions ?? new Set<string>();
        for (const key of sessions) {
            if (key.startsWith(XACPX_SESSION_KEY_PREFIX)) {
                const session = key.slice(XACPX_SESSION_KEY_PREFIX.length);
                const succession = readSuccession(session) ?? (this.sessionHistory?.hasIdleXacpx(key) === true ? "restorable" : "unverifiable");
                if (succession === "settling" || succession === "unverifiable")
                    heldCoordinators.set(session, { isSettling: succession === "settling" });
                continue;
            }
            const kind = key.slice(0, key.indexOf(":"));
            unrestorableSessions.set(kind, (unrestorableSessions.get(kind) ?? 0) + 1);
        }
        const requests = this.active?.requests ?? new Set<AbortController>();
        return {
            requests: requests.difference(this.observations).size,
            activeExecutions: this.active?.activeExecutions ?? 0,
            unrestorableSessions,
            heldCoordinators
        };
    }

    /**
    An unplanned stop is about to cut off whatever is still owned. Report each
    kind of work apart; neither count claims that anything settled.
    */
    reportInterruption(): void {
        for (const generation of this.generations.values()) {
            const { activeExecutions, endpoint, requests, state } = generation;
            if (state === "retired" || (activeExecutions === 0 && requests.size === 0)) continue;
            this.report({ phase: "generation_interrupted", generationId: endpoint.id, inFlight: requests.size, activeExecutions });
        }
    }

    /**
  Verify first, commit the selection, then switch and retire the previous worker.
  */
    activateGeneration(
        endpoint: RouterGenerationEndpoint,
        commit?: (previousId: string | null) => void,
        probeRetirement?: RetirementProbe
    ): Promise<string | null> {
        return this.serialized(async () => {
            if (!endpoint.id || endpoint.host !== "127.0.0.1" || !Number.isSafeInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65_535)
                throw new Error("Invalid router generation endpoint");
            if (this.generations.has(endpoint.id)) throw new Error(`Router generation id already used: ${endpoint.id}`);
            if (!(await this.probeReadiness(endpoint))) {
                this.report({
                    phase: "successor_readiness_failed",
                    generationId: endpoint.id
                });
                throw new Error(`Router generation ${endpoint.id} is not ready`);
            }
            const { promise: retired, resolve: resolveRetiredPromise } = Promise.withResolvers<undefined>();
            const resolveRetired = (): void => {
                resolveRetiredPromise(undefined);
            };
            const previous = this.active;
            commit?.(previous?.endpoint.id ?? null);
            const generation: Generation = {
                endpoint: { ...endpoint },
                state: "active",
                isReady: true,
                requests: new Set(),
                sessions: new Set(),
                activeExecutions: 0,
                ...(probeRetirement && { probeRetirement }),
                isRetirementProbePending: false,
                retirementProof: "unknown",
                isDrainDeadlinePassed: false,
                hasReportedDrainHold: false,
                isRetirementForced: false,
                retired,
                resolveRetired
            };
            this.generations.set(endpoint.id, generation);
            this.active = generation;
            this.report({ phase: "generation_activated", generationId: endpoint.id });
            if (previous) this.beginRetirement(previous);
            return previous?.endpoint.id ?? null;
        });
    }

    /**
  Resolves after all admitted requests finish or are cancelled at the deadline.
  */
    async waitForRetirement(generationId: string): Promise<void> {
        const generation = this.generations.get(generationId);
        if (!generation) throw new Error(`Unknown router generation: ${generationId}`);
        if (generation.state === "active") throw new Error(`Cannot retire active router generation: ${generationId}`);
        await generation.retired;
    }

    /**
  The generation's worker is gone: stop admitting to it, flip readiness to
  unavailable if it was active, and cancel what it had admitted (those
  requests have no backend left) so it retires at once instead of answering
  502 until someone notices.
  */
    failGeneration(generationId: string): void {
        const generation = this.generations.get(generationId);
        if (!generation || generation.state === "retired") return;
        if (this.active === generation) this.active = null;
        generation.state = "retiring";
        generation.isRetirementForced = true;
        this.expireGenerationSessions(generation);
        for (const request of generation.requests) request.abort();
        this.finishRetirement(generation);
    }

    isGenerationRetired(id: string): boolean {
        const generation = this.generations.get(id);
        return generation !== undefined && (generation.state === "retired" || generation.isRetirementForced);
    }

    /**
  The worker's report of its running delegated executions. Once a held
  generation's executions settle after its drain deadline, its remaining
  requests get one more ordinary drain period: a coordinator's long-poll
  watch is carrying the terminal result at that moment, and aborting it
  would report an unknown outcome for work that completed.
  */
    setGenerationActiveExecutions(generationId: string, count: number): void {
        const generation = this.generations.get(generationId);
        if (!generation || generation.state === "retired" || !Number.isSafeInteger(count) || count < 0) return;
        const didSettle = generation.activeExecutions > 0 && count === 0;
        generation.activeExecutions = count;
        if (!didSettle || generation.state !== "retiring" || generation.isRetirementForced) return;
        if (
            generation.isDrainDeadlinePassed &&
            !generation.isRetirementProbePending &&
            (generation.retirementProof === "unknown" || generation.retirementProof === "open") &&
            (generation.requests.size > 0 || generation.sessions.size > 0)
        ) {
            // Give a terminal watch a fresh ordinary period, but never extend
            // the ceiling of the original retirement.
            generation.isDrainDeadlinePassed = false;
            generation.drainDeadlineAt = performance.now() + this.retirementDrainTimeoutMs;
            this.scheduleDrainCheck(generation);
        }
        this.finishRetirement(generation);
    }

    /**
  The one telemetry sink for ingress and supervisor transitions.
  */
    report(event: RouterIngressEvent): void {
        try {
            this.onEvent(event);
        } catch {
            /*
      telemetry must not break traffic
      */
        }
    }

    async probeGenerationReadiness(generationId: string, timeoutMs?: number): Promise<boolean> {
        const generation = this.generations.get(generationId);
        if (!generation || generation.state !== "active") return false;
        const isReady = await this.probeReadiness(generation.endpoint, timeoutMs ?? this.healthProbeTimeoutMs);
        // A superseded probe cannot publish readiness on behalf of its successor.
        // Retain the old worker's request/session ownership until real retirement.
        if (this.active === generation) generation.isReady = isReady;
        return isReady;
    }

    /**
  Operator management must use the existing owner, never create affinity.
  */
    admitXacpxOwnerControl(coordinatorSession: string): GenerationRequestAdmission | null {
        const id = this.sessionGenerations.get(xacpxAffinityKey(coordinatorSession))?.generationId;
        const generation = id ? this.generations.get(id) : undefined;
        return generation &&
            generation.state !== "retired" &&
            generation.retirementProof !== "confirmed" &&
            generation.retirementProof !== "worker_fenced" &&
            !generation.isRetirementProbePending &&
            !generation.isRetirementForced
            ? this.admitRequest(generation)
            : null;
    }

    /**
  A lost coordinator can be re-registered only when durable admission
  evidence proves it never received a state-changing operation, or a
  compatible worker can restore its verified checkpoint. Invalidate
  that evidence before forwarding any possible mutation, not after its
  response: an uncertain RPC may already have executed.
  */
    admitXacpxRequest(
        coordinatorSession: string | null,
        isClosingSession: boolean,
        request?: {
            readonly registrationWorkspace?: string;
            readonly readOnly: boolean;
            readonly startsWork?: boolean;
            readonly checkpointAvailable?: boolean;
            readonly checkpointVersion?: 1 | 2;
            readonly journalExists?: boolean;
        }
    ): GenerationRequestAdmission | SessionAffinityFailure | null {
        const key = coordinatorSession ? xacpxAffinityKey(coordinatorSession) : null;
        if (!this.isAdmitting(key, request?.startsWork)) return INGRESS_MAINTENANCE;
        const history = this.sessionHistory;
        try {
            const registeredWorkspace = request?.registrationWorkspace;
            const workspace = registeredWorkspace && path.isAbsolute(registeredWorkspace) ? realpathSync(registeredWorkspace) : undefined;
            const pinnedId = key ? this.sessionGenerations.get(key)?.generationId : undefined;
            const pinned = pinnedId ? this.generations.get(pinnedId) : undefined;
            // When no worker generation is live and this coordinator has no live
            // pinned generation, surface ORCHESTRATION_UNAVAILABLE rather than
            // misleadingly claiming SESSION_GENERATION_LOST and thrashing frontends.
            if (!this.active && (!pinned || pinned.state === "retired")) {
                return null;
            }
            const isJournalExists = request?.journalExists === true;
            const canRestoreJournal = this.canRestoreXacpxJournal({
                workspace,
                checkpointAvailable: request?.checkpointAvailable === true,
                checkpointVersion: request?.checkpointVersion ?? 1
            });
            // A journal outlives both a closed affinity claim and a lost generation.
            // Require verified registration before claiming a successor. An older
            // empty-session marker cannot authorize a journal that is still leased,
            // invalid, inaccessible, or bound to another workspace.
            if (key && isJournalExists && (!pinned || pinned.state === "retired")) {
                history?.invalidateIdleXacpx(key);
                if (!canRestoreJournal) return SESSION_GENERATION_LOST;
            }
            const newlyClaimed = key !== null && history && !history.has(key) && !this.sessionGenerations.has(key);
            const generation = this.restoreXacpxGeneration({
                generation: this.resolveTargetGeneration(key ? { key, endsSession: isClosingSession } : null),
                key,
                workspace,
                isJournalExists,
                canRestoreJournal
            });
            if (generation === null || typeof generation === "symbol") return generation;
            if (isJournalExists && ![1, 2].includes(generation.endpoint.xacpxJournalVersion ?? 0)) return SESSION_AFFINITY_UNAVAILABLE;
            if (key && history) {
                this.updateIdleXacpxEvidence({
                    key,
                    history,
                    newlyClaimed,
                    workspace,
                    isJournalExists,
                    readOnly: request?.readOnly === true
                });
            }
            return this.admitRequest(generation);
        } catch {
            return SESSION_AFFINITY_UNAVAILABLE;
        }
    }

    /**
  Unpin a closed XACPX coordinator so a retiring generation can finish
  retirement immediately once no other requests or sessions remain.
  */
    releaseXacpxCoordinator(coordinatorSession: string, generationId: string): void {
        const generation = this.generations.get(generationId);
        if (!generation) return;
        this.unpinSession(generation, xacpxAffinityKey(coordinatorSession));
        this.finishRetirement(generation);
    }

    /**
  Forward a request directly to the active worker generation (used by the
  persistent Control API listener hosted beside the ingress public port).
  */
    forwardControlRequest(request: IncomingMessage, response: ServerResponse): void {
        if (!isControlApiPath(requestPathname(request.url))) {
            response.writeHead(404, { "cache-control": "no-store" }).end();
            return;
        }
        if (this.admission !== "open") {
            writeAffinityFailure(response, INGRESS_MAINTENANCE, false);
            return;
        }
        const headers = endToEndHeaders(request.headers);
        this.forwardToGeneration(this.active, request, response, headers, null, request.method === "GET");
    }
}
