import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";

import { parseRouterRuntimeStatus, type RouterRuntimeStatus } from "./status.ts";

export async function fetchRouterStatus(environment: NodeJS.ProcessEnv = process.env): Promise<RouterRuntimeStatus> {
    const host = environment.CODEX_MODEL_ROUTER_HOST ?? "127.0.0.1";
    const port = environment.CODEX_MODEL_ROUTER_PORT ?? "4100";
    const endpoint = `http://${host}:${port}/status`;

    let response: Response;
    try {
        response = await fetch(endpoint);
    } catch (error) {
        const detail = errorMessage(error);
        throw new Error(`Unable to reach router status endpoint ${endpoint}: ${detail}`, { cause: error });
    }

    let body: RouterRuntimeStatus;
    try {
        body = parseRouterRuntimeStatus(await response.json());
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
