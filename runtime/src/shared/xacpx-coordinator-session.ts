import { isRecord } from "@simulatorlife/autodev-core";

import { PROVIDER_CONTROL_CATALOG_RPC_METHOD } from "./provider-catalog-rpc.ts";
import { PROVIDER_LIMITS_UPDATE_RPC_METHOD } from "./provider-routing-contract.ts";
import { PROVIDER_ROUTING_VIEW_RPC_METHOD, RUNTIME_STATUS_RPC_METHOD } from "./router-view-rpc.ts";

/**
Private gateway-to-Router retirement RPC; older workers must reject it.
*/
export const XACPX_WORKSPACE_RETIRE_METHOD = "coordinator.retire_workspace";

const RESET_SUFFIX_PATTERN = /:reset-\d+$/u;
const READ_ONLY_XACPX_METHODS = new Set([
    "task.get",
    "task.list",
    "task.watch",
    "agent.list",
    "agent.message.get",
    "provider.list",
    "provider.eligibility",
    "provider.model-catalog",
    PROVIDER_CONTROL_CATALOG_RPC_METHOD,
    PROVIDER_ROUTING_VIEW_RPC_METHOD,
    RUNTIME_STATUS_RPC_METHOD,
    "peer.list",
    "peer.get",
    "peer.watch"
]);

/**
Methods that start work no owner holds yet. Everything else observes, settles
or ends work a coordinator already owns.
*/
const WORK_STARTING_XACPX_METHODS = new Set(["delegate.request", "peer.delegate", "agent.send", "group.new"]);

export function isWorkStartingXacpxRpc(method: string | undefined): boolean {
    return method !== undefined && WORK_STARTING_XACPX_METHODS.has(method);
}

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
Methods whose coordinator session is carried in the `coordinatorSession` field.
*/
const COORDINATOR_SESSION_METHODS = new Set([
    "coordinator.register_external",
    "group.new",
    "task.get",
    "provider.list",
    "provider.eligibility",
    "provider.model-catalog",
    PROVIDER_CONTROL_CATALOG_RPC_METHOD,
    PROVIDER_ROUTING_VIEW_RPC_METHOD,
    RUNTIME_STATUS_RPC_METHOD,
    "provider.update",
    PROVIDER_LIMITS_UPDATE_RPC_METHOD,
    "task.watch",
    "task.approve",
    "agent.list",
    "agent.message.get",
    "agent.send",
    "peer.delegate",
    "peer.approve",
    "peer.list",
    "peer.get"
]);

/**
Methods whose coordinator session is carried in the `coordinatorSession` field
or, when that is absent, in the `sourceHandle` field.
*/
const COORDINATOR_SESSION_OR_SOURCE_HANDLE_METHODS = new Set([XACPX_WORKSPACE_RETIRE_METHOD, "coordinator.close", "coordinator.unregister_external"]);

/**
The ingress and worker must resolve the same coordinator from each RPC.
*/
export function orchestrationCoordinatorSession(method: string | undefined, parameters: unknown): string | null {
    if (method === undefined || !isRecord(parameters)) return null;
    if (COORDINATOR_SESSION_METHODS.has(method)) {
        return sessionId(parameters.coordinatorSession);
    }
    if (COORDINATOR_SESSION_OR_SOURCE_HANDLE_METHODS.has(method)) {
        return sessionId(parameters.coordinatorSession ?? parameters.sourceHandle);
    }
    switch (method) {
        case "delegate.request": {
            return sessionId(parameters.sourceHandle);
        }
        case "task.list": {
            const filter = isRecord(parameters.filter) ? parameters.filter : parameters;
            return sessionId(filter.coordinatorSession);
        }
        case "task.cancel": {
            return sessionId(parameters.coordinatorSession) ?? sessionId(parameters.sourceHandle);
        }
        default: {
            return null;
        }
    }
}
