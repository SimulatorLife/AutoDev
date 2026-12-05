import { isRecord } from "@simulatorlife/autodev-core";

/**
Private gateway-to-Router retirement RPC; older workers must reject it.
*/
export const XACPX_WORKSPACE_RETIRE_METHOD = "coordinator.retire_workspace";

/**
Private gateway-to-Router attestation of the goal incarnation a delegation was
admitted under; the next `delegate.request` stamps its task record with it.
*/
export const XACPX_COORDINATOR_BIND_GOAL_METHOD = "coordinator.bind_goal";
/**
A binding outlives its in-flight delegation call only by this bound; the
gateway clears it as soon as the last call settles.
*/
export const GOAL_BINDING_TTL_MS = 60_000;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const RESET_SUFFIX_PATTERN = /:reset-\d+$/u;
const READ_ONLY_XACPX_METHODS = new Set(["task.get", "task.list", "task.watch", "agent.list", "peer.list", "peer.get", "peer.watch"]);

export function isReadOnlyXacpxRpc(method: string | undefined): boolean {
    return method !== undefined && READ_ONLY_XACPX_METHODS.has(method);
}

export function stableXacpxCoordinatorSession(session: string): string {
    return session.replace(RESET_SUFFIX_PATTERN, "");
}

export function isSameXacpxCoordinatorSession(a: string, b: string): boolean {
    return stableXacpxCoordinatorSession(a) === stableXacpxCoordinatorSession(b);
}

function sessionId(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? stableXacpxCoordinatorSession(trimmed) : null;
}

function requestId(value: unknown): string | null {
    return typeof value === "string" ? value.trim() || null : null;
}

/**
Extract the peer request identifier carried by peer-delegation RPCs whose wire
contract does not repeat `coordinatorSession` (`peer.watch`, `peer.confirm`,
`peer.cancel`), as well as peer RPCs that carry both.
*/
export function orchestrationPeerRequestId(method: string | undefined, parameters: unknown): string | null {
    if (!isRecord(parameters)) return null;
    switch (method) {
        case "peer.approve":
        case "peer.watch":
        case "peer.confirm":
        case "peer.cancel":
        case "peer.get": {
            return requestId(parameters.requestId);
        }
        default: {
            return null;
        }
    }
}

/**
The ingress and worker must resolve the same coordinator from each RPC.
*/
export function orchestrationCoordinatorSession(method: string | undefined, parameters: unknown): string | null {
    if (!isRecord(parameters)) return null;
    switch (method) {
        case "delegate.request": {
            return sessionId(parameters.sourceHandle);
        }
        case "task.list": {
            const filter = isRecord(parameters.filter) ? parameters.filter : parameters;
            return sessionId(filter.coordinatorSession);
        }
        case XACPX_WORKSPACE_RETIRE_METHOD:
        case XACPX_COORDINATOR_BIND_GOAL_METHOD:
        case "coordinator.close":
        case "coordinator.unregister_external": {
            return sessionId(parameters.coordinatorSession ?? parameters.sourceHandle);
        }
        case "task.cancel": {
            return sessionId(parameters.coordinatorSession) ?? sessionId(parameters.sourceHandle);
        }
        case "coordinator.register_external":
        case "group.new":
        case "task.get":
        case "task.watch":
        case "task.approve":
        case "agent.list":
        case "agent.send":
        case "peer.delegate":
        case "peer.approve":
        case "peer.list":
        case "peer.get": {
            return sessionId(parameters.coordinatorSession);
        }
        default: {
            return null;
        }
    }
}
