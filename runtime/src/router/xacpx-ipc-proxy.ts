import { mkdirSync } from "node:fs";
import { connect as connectIpcEndpoint, createServer, type Socket } from "node:net";
import path from "node:path";

import { isRecord } from "@simulatorlife/autodev-core";

import { listenOnOwnedIpcEndpoint } from "../shared/unix-socket-ownership.ts";
import {
    isReadOnlyXacpxRpc,
    isWorkStartingXacpxRpc,
    orchestrationCoordinatorSession,
    orchestrationPeerRequestId,
    stableXacpxCoordinatorSession,
    XACPX_WORKSPACE_RETIRE_METHOD
} from "../shared/xacpx-coordinator-session.ts";
import { isWindowsNamedPipePath } from "../shared/xacpx-socket-path.ts";
import {
    type GenerationRequestAdmission,
    INGRESS_MAINTENANCE,
    SESSION_AFFINITY_UNAVAILABLE,
    SESSION_GENERATION_LOST,
    SESSION_RETIREMENT_PENDING,
    type SessionAffinityFailure
} from "./ingress.ts";

const MAX_RPC_LINE_BYTES = 1_048_576;
const MAX_TRACKED_PEER_REQUESTS = 4096;

type AdmitXacpxRequest = (
    coordinatorSession: string | null,
    isClosingSession: boolean,
    request: {
        readonly registrationWorkspace?: string;
        readonly readOnly: boolean;
        readonly startsWork: boolean;
    }
) => GenerationRequestAdmission | SessionAffinityFailure | null;

interface RpcEnvelope {
    id: string;
    method?: string;
    params?: Record<string, unknown>;
}

/**
The forwarded request's context, kept together so the response handling does
not reach back into the forwarding scope.
*/
interface ForwardedRpc {
    readonly clientSocket: Socket;
    readonly parsed: RpcEnvelope;
    readonly coordinatorSession: string | null;
    readonly isCloseMethod: boolean;
    readonly isPeerAffinityResponseMethod: boolean;
    readonly admission: GenerationRequestAdmission;
    readonly finish: () => void;
    readonly fail: () => void;
}

/**
The envelope a line carries, or null when the line is not an RPC envelope.
*/
function parseRpcEnvelope(line: string): RpcEnvelope | null {
    try {
        const candidate: unknown = JSON.parse(line);
        if (!candidate || typeof candidate !== "object" || typeof (candidate as { id?: unknown }).id !== "string") {
            return null;
        }
        return candidate as RpcEnvelope;
    } catch {
        return null;
    }
}

/**
The methods that close a coordinator session.
*/
function isCoordinatorCloseMethod(method: string | undefined): boolean {
    return typeof method === "string" && ["coordinator.close", "coordinator.unregister_external", XACPX_WORKSPACE_RETIRE_METHOD].includes(method);
}

/**
The methods whose reply carries the peer request's affinity.
*/
function isPeerAffinityMethod(method: string | undefined): boolean {
    return typeof method === "string" && ["peer.delegate", "peer.approve", "peer.get", "peer.list"].includes(method);
}

/**
The workspace an external coordinator registers, when it registers one.
*/
function registrationWorkspaceOf(parsed: RpcEnvelope): string | null {
    if (parsed.method !== "coordinator.register_external") return null;
    const workspace = parsed.params?.workspace;
    return typeof workspace === "string" ? workspace : null;
}

function writeRpcLine(socket: Socket, line: string): void {
    if (socket.destroyed || socket.writableEnded || !socket.writable) return;
    socket.write(`${line}\n`);
}

function writeRpcError(socket: Socket, id: string, code: string, message: string): void {
    writeRpcLine(socket, JSON.stringify({ id, ok: false, error: { code, message } }));
}

/**
Single-owner Unix socket router for XACPX orchestration IPC (`xacpx-orchestration.sock`).
Keeps one public socket open across worker generation cutovers while pinning
each `coordinatorSession` to the worker generation that holds its in-memory
coordinator/task/session state.
*/
export class XacpxOrchestrationSocketRouter {
    private closeSocket: (() => Promise<void>) | null = null;
    private readonly workerSockets = new Map<string, string>();
    private readonly peerRequestCoordinators = new Map<string, string>();
    private readonly upstreamSockets = new Set<Socket>();
    private readonly admitRequest: AdmitXacpxRequest;
    private readonly onCoordinatorClosed: ((coordinatorSession: string, generationId: string) => void) | undefined;
    private readonly resolvePeerCoordinator: ((requestId: string) => string | null) | undefined;

    readonly socketPath: string;

    constructor(
        socketPath: string,
        admitRequest: AdmitXacpxRequest,
        onCoordinatorClosed?: (coordinatorSession: string, generationId: string) => void,
        resolvePeerCoordinator?: (requestId: string) => string | null
    ) {
        this.socketPath = socketPath;
        this.admitRequest = admitRequest;
        this.onCoordinatorClosed = onCoordinatorClosed;
        this.resolvePeerCoordinator = resolvePeerCoordinator;
    }

    private rememberPeerRequest(requestId: string, coordinatorSession: string): void {
        const normalized = stableXacpxCoordinatorSession(coordinatorSession.trim());
        if (!requestId || !normalized) return;
        if (this.peerRequestCoordinators.has(requestId)) {
            this.peerRequestCoordinators.delete(requestId);
        } else if (this.peerRequestCoordinators.size >= MAX_TRACKED_PEER_REQUESTS) {
            const oldest = this.peerRequestCoordinators.keys().next().value;
            if (oldest !== undefined) this.peerRequestCoordinators.delete(oldest);
        }
        this.peerRequestCoordinators.set(requestId, normalized);
    }

    private recordPeerAffinityFromResult(method: string | undefined, result: unknown, fallbackCoordinator: string | null): void {
        const recordEntry = (entry: unknown) => {
            if (!isRecord(entry) || typeof entry.requestId !== "string") return;
            const coordinator = typeof entry.coordinator === "string" && entry.coordinator.trim() ? entry.coordinator : fallbackCoordinator;
            if (coordinator) {
                this.rememberPeerRequest(entry.requestId.trim(), coordinator);
            }
        };
        if (typeof method === "string" && ["peer.delegate", "peer.approve", "peer.get"].includes(method)) {
            recordEntry(result);
        } else if (method === "peer.list" && Array.isArray(result)) {
            for (const entry of result) recordEntry(entry);
        }
    }

    private forgetCoordinatorPeerRequests(coordinatorSession: string): void {
        const normalized = stableXacpxCoordinatorSession(coordinatorSession);
        for (const [requestId, owner] of this.peerRequestCoordinators) {
            if (owner === normalized) {
                this.peerRequestCoordinators.delete(requestId);
            }
        }
    }

    /**
    The coordinator session a peer request belongs to, when the request does not
    name one itself.
    */
    private resolvePeerCoordinatorSession(parsed: RpcEnvelope, explicitCoordinator: string | null): string | null {
        if (explicitCoordinator) return null;
        const peerRequestId = orchestrationPeerRequestId(parsed.method, parsed.params);
        if (!peerRequestId) return null;
        let peerCoordinator = this.peerRequestCoordinators.get(peerRequestId) ?? null;
        if (!peerCoordinator && this.resolvePeerCoordinator) {
            try {
                peerCoordinator = this.resolvePeerCoordinator(peerRequestId);
            } catch {
                peerCoordinator = null;
            }
            if (peerCoordinator) {
                this.rememberPeerRequest(peerRequestId, peerCoordinator);
            }
        }
        return peerCoordinator;
    }

    /**
    Record the affinity a peer reply carries and confirm a retirement the
    worker acknowledged.
    */
    private handleWorkerResponse(context: ForwardedRpc, responseLine: string): void {
        const { admission, clientSocket, coordinatorSession, isCloseMethod, isPeerAffinityResponseMethod, parsed } = context;
        if (isPeerAffinityResponseMethod || (isCloseMethod && coordinatorSession)) {
            let reply: {
                id?: unknown;
                ok?: unknown;
                result?: unknown;
            } | null = null;
            try {
                reply = JSON.parse(responseLine) as {
                    id?: unknown;
                    ok?: unknown;
                    result?: unknown;
                };
            } catch {
                // Leave affinity state intact if response was malformed.
            }
            const isAcknowledged = reply?.id === parsed.id && reply.ok === true;
            if (isAcknowledged && isPeerAffinityResponseMethod) {
                this.recordPeerAffinityFromResult(parsed.method, reply?.result, coordinatorSession);
            }
            const retirementConfirmed =
                parsed.method !== XACPX_WORKSPACE_RETIRE_METHOD ||
                (isRecord(reply?.result) && reply.result.coordinatorSession === coordinatorSession && reply.result.closed === true);
            if (isAcknowledged && isCloseMethod && coordinatorSession && retirementConfirmed) {
                try {
                    this.onCoordinatorClosed?.(coordinatorSession, admission.generationId);
                } catch {
                    context.finish();
                    writeRpcError(
                        clientSocket,
                        parsed.id,
                        "ORCHESTRATION_SESSION_AFFINITY_UNAVAILABLE",
                        "The Router could not record the coordinator's close."
                    );
                    return;
                }
                this.forgetCoordinatorPeerRequests(coordinatorSession);
            }
        }
        writeRpcLine(clientSocket, responseLine);
        context.finish();
    }

    private forwardLine(line: string, clientSocket: Socket): void {
        const parsed = parseRpcEnvelope(line);
        if (!parsed) return;

        const explicitCoordinator = orchestrationCoordinatorSession(parsed.method, parsed.params);
        const peerCoordinator = this.resolvePeerCoordinatorSession(parsed, explicitCoordinator);
        const coordinatorSession = explicitCoordinator ?? peerCoordinator;
        const isCloseMethod = isCoordinatorCloseMethod(parsed.method);
        const isPeerAffinityResponseMethod = isPeerAffinityMethod(parsed.method);
        const registrationWorkspace = registrationWorkspaceOf(parsed);
        const admission = this.admitRequest(coordinatorSession, isCloseMethod, {
            ...(registrationWorkspace !== null && { registrationWorkspace }),
            readOnly: isReadOnlyXacpxRpc(parsed.method),
            startsWork: isWorkStartingXacpxRpc(parsed.method)
        });
        if (admission === SESSION_GENERATION_LOST) {
            writeRpcError(
                clientSocket,
                parsed.id,
                "ORCHESTRATION_SESSION_GENERATION_LOST",
                "The Router worker that owned this XACPX coordinator is gone."
            );
            return;
        }
        if (admission === SESSION_RETIREMENT_PENDING) {
            writeRpcError(
                clientSocket,
                parsed.id,
                "ORCHESTRATION_UNAVAILABLE",
                "The owning Router generation is checking retirement. This request was not admitted; retry with the same coordinator."
            );
            return;
        }
        if (admission === INGRESS_MAINTENANCE) {
            writeRpcError(
                clientSocket,
                parsed.id,
                "ORCHESTRATION_UNAVAILABLE",
                "The Router is preparing planned maintenance. This request was not admitted; retry shortly with the same coordinator."
            );
            return;
        }
        if (admission === SESSION_AFFINITY_UNAVAILABLE) {
            writeRpcError(
                clientSocket,
                parsed.id,
                "ORCHESTRATION_SESSION_AFFINITY_UNAVAILABLE",
                "The Router could not record the coordinator's session ownership."
            );
            return;
        }
        const workerSocket = admission && this.workerSockets.get(admission.generationId);
        if (!admission || !workerSocket) {
            admission?.finish();
            writeRpcError(
                clientSocket,
                parsed.id,
                "ORCHESTRATION_UNAVAILABLE",
                "No live router worker generation is available for XACPX orchestration."
            );
            return;
        }

        const upstream = connectIpcEndpoint(workerSocket);
        this.upstreamSockets.add(upstream);
        let hasSettled = false;
        let wasForwarded = false;
        let buffer = "";

        const finish = () => {
            hasSettled = true;
            admission.signal.removeEventListener("abort", fail);
            this.upstreamSockets.delete(upstream);
            upstream.destroy();
            admission.finish();
        };

        const fail = () => {
            if (hasSettled) return;
            finish();
            writeRpcError(
                clientSocket,
                parsed.id,
                wasForwarded ? "ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN" : "ORCHESTRATION_UNAVAILABLE",
                wasForwarded
                    ? "The XACPX worker did not reply. The request may have executed."
                    : "The XACPX worker was unavailable before the request was sent."
            );
        };

        const context: ForwardedRpc = {
            admission,
            clientSocket,
            coordinatorSession,
            fail,
            finish,
            isCloseMethod,
            isPeerAffinityResponseMethod,
            parsed
        };

        admission.signal.addEventListener("abort", fail, { once: true });
        upstream.once("connect", () => {
            if (hasSettled) return;
            wasForwarded = true;
            upstream.write(`${line}\n`);
        });
        upstream.setEncoding("utf8");
        upstream.on("data", (chunk: string) => {
            if (hasSettled) return;
            buffer += chunk;
            const newlineIndex = buffer.indexOf("\n");
            if (newlineIndex === -1) return;
            const responseLine = buffer.slice(0, newlineIndex).trim();
            if (!responseLine) {
                fail();
                return;
            }
            this.handleWorkerResponse(context, responseLine);
        });
        // A client disconnect cannot determine whether its request ran.
        // Retain the worker admission until the upstream settles or expires.
        // Keep the upstream error listener attached for the socket's full lifetime
        // so a secondary error during destroy cannot surface as unhandled.
        upstream.on("error", fail);
        upstream.once("close", fail);
    }

    registerGeneration(generationId: string, workerSocketPath: string): void {
        this.workerSockets.set(generationId, workerSocketPath);
    }

    unregisterGeneration(generationId: string): void {
        this.workerSockets.delete(generationId);
    }

    async listen(): Promise<void> {
        if (this.closeSocket) return;
        if (!isWindowsNamedPipePath(this.socketPath)) mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
        const server = createServer((socket) => {
            // A peer that disconnects or resets while a reply or error is in flight
            // emits EPIPE/ECONNRESET on the accepted socket; absorb it so a dying
            // client cannot crash the Router ingress supervisor.
            socket.on("error", () => undefined);
            let buffer = "";
            socket.setEncoding("utf8");
            socket.on("data", (chunk: string) => {
                buffer += chunk;
                if (Buffer.byteLength(buffer, "utf8") > MAX_RPC_LINE_BYTES) {
                    buffer = "";
                    socket.destroy();
                    return;
                }
                while (true) {
                    const newlineIndex = buffer.indexOf("\n");
                    if (newlineIndex === -1) break;
                    const line = buffer.slice(0, newlineIndex).trim();
                    buffer = buffer.slice(newlineIndex + 1);
                    if (line.length > 0) {
                        this.forwardLine(line, socket);
                    }
                }
            });
        });
        this.closeSocket = await listenOnOwnedIpcEndpoint(server, this.socketPath);
    }

    async close(): Promise<void> {
        const closeSocket = this.closeSocket;
        if (!closeSocket) return;
        this.closeSocket = null;
        this.workerSockets.clear();
        this.peerRequestCoordinators.clear();
        for (const upstream of this.upstreamSockets) upstream.destroy();
        await closeSocket();
    }
}
