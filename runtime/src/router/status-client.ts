import { resolveServiceHost, resolveServicePort, serviceEndpointUrl } from "@simulatorlife/autodev-core";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";

import { readBoundedJsonResponse } from "../shared/bounded-response.ts";
import { parseRouterRuntimeStatus, type RouterRuntimeStatus } from "./status.ts";

const ROUTER_STATUS_MAX_BYTES = 512 * 1024;
const ROUTER_STATUS_TIMEOUT_MS = 5000;

// The worker that owns the current Router publishes its raw status source
// once at startup and withdraws it on retirement. In-process reads never
// depend on the worker's ephemeral HTTP bind port.
type RouterStatusSource = () => unknown;
const routerStatusState: { source: RouterStatusSource | null } = { source: null };

export function setRouterStatusSource(source: RouterStatusSource | null): void {
    routerStatusState.source = source;
}

export function getRouterStatusSource(): RouterStatusSource | null {
    return routerStatusState.source;
}

export async function fetchRouterStatus(environment: NodeJS.ProcessEnv = process.env): Promise<RouterRuntimeStatus> {
    const source = getRouterStatusSource();
    if (source !== null) {
        try {
            return parseRouterRuntimeStatus(source());
        } catch (error) {
            throw new Error(`Invalid in-process router status response: ${errorMessage(error)}`, { cause: error });
        }
    }
    const rawPort = environment.CODEX_MODEL_ROUTER_PORT;
    if (rawPort === "0") throw new Error("Router status is unavailable: no in-process source for this dynamically bound worker.");
    const host = resolveServiceHost(environment.CODEX_MODEL_ROUTER_HOST, "127.0.0.1", "CODEX_MODEL_ROUTER_HOST");
    const port = resolveServicePort(rawPort, {
        kind: "client-address",
        name: "CODEX_MODEL_ROUTER_PORT",
        fallback: 4100
    });
    const endpoint = serviceEndpointUrl(host, port, "/status");

    const requestSignal = AbortSignal.timeout(ROUTER_STATUS_TIMEOUT_MS);
    let response: Response;
    try {
        response = await fetch(endpoint, { signal: requestSignal });
    } catch (error) {
        const detail = errorMessage(error);
        throw new Error(`Unable to reach router status endpoint ${endpoint}: ${detail}`, { cause: error });
    }

    const bodyRead = await readBoundedJsonResponse(response, {
        maxBytes: ROUTER_STATUS_MAX_BYTES,
        signal: requestSignal,
        label: "Router status response"
    });
    if (bodyRead.kind !== "ok") {
        throw new Error(`Invalid router status response from ${endpoint}: ${bodyRead.message}`);
    }

    let body: RouterRuntimeStatus;
    try {
        body = parseRouterRuntimeStatus(bodyRead.data);
    } catch (error) {
        const detail = errorMessage(error);
        throw new Error(`Invalid router status response from ${endpoint}: ${detail}`, { cause: error });
    }

    if (!response.ok) {
        const error = body.error;
        const message =
            error && typeof error === "object" && "message" in error
                ? String(error.message)
                : `Router status request failed with HTTP ${response.status}`;
        throw new Error(message);
    }

    return body;
}
