import type { IncomingMessage, ServerResponse } from "node:http";
import { Writable } from "node:stream";

import { readControlApiJsonObject } from "./json-request-body.ts";
import { errorBody, sendJson } from "../router/proxy.ts";

export const CONTROL_API_OPERATIONS_PATH = "/control/operations";

type AutoDevelopmentOperationsFetch = (request: Request) => Response | Promise<Response>;

export interface AutoDevelopmentOperationActor {
    readonly actor: string;
    readonly role: "viewer" | "operator";
}

export interface AutoDevelopmentOperationAudit {
    readonly actor: AutoDevelopmentOperationActor;
    readonly operation: string;
    readonly outcome: "ok" | "denied" | "error";
}

export interface AutoDevelopmentOperationsRouteOptions {
    readonly fetch: AutoDevelopmentOperationsFetch;
    readonly audit?: (record: AutoDevelopmentOperationAudit) => void;
}

const CONTROL_VARY_HEADER = "Authorization, X-AutoDev-Actor";

function sendOperationError(response: ServerResponse, status: number, code: string, message: string): void {
    sendJson(response, status, errorBody(message, "autodev_control_api_error", { code }), {
        "cache-control": "no-store",
        vary: CONTROL_VARY_HEADER
    });
}

function operationFromPath(pathname: string): string {
    return pathname.slice(CONTROL_API_OPERATIONS_PATH.length).split("/").filter(Boolean).at(-1) ?? "index";
}

function hasRequestBody(request: IncomingMessage): boolean {
    return (
        request.headers["content-length"] !== undefined ||
        request.headers["transfer-encoding"] !== undefined ||
        request.headers["content-type"] !== undefined
    );
}

/**
Route an authenticated Control API request through Incur's generated HTTP
surface. The dispatcher has already authenticated the actor; this adapter
adds the Console's viewer/operator boundary, then delegates path parsing,
schema validation and execution to the canonical Incur definitions.
*/
export async function didHandleAutoDevelopmentOperationsRequest(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    actor: AutoDevelopmentOperationActor,
    options: AutoDevelopmentOperationsRouteOptions
): Promise<boolean> {
    if (pathname !== CONTROL_API_OPERATIONS_PATH && !pathname.startsWith(CONTROL_API_OPERATIONS_PATH + "/")) return false;

    const method = request.method ?? "GET";
    const operation = operationFromPath(pathname);
    const mutation = method !== "GET" && method !== "HEAD";

    if (mutation && actor.role !== "operator") {
        options.audit?.({ actor, operation, outcome: "denied" });
        sendOperationError(response, 403, "autodev_control_api_forbidden", "An operator role is required to run this operation.");
        return true;
    }

    let body: Record<string, unknown> | undefined;
    if (method !== "GET" && method !== "HEAD" && hasRequestBody(request)) {
        const parsed = await readControlApiJsonObject(request);
        if (!parsed.ok) {
            sendOperationError(response, parsed.status, parsed.code, parsed.message);
            return true;
        }
        body = parsed.body;
    }

    const abortController = new AbortController();
    const abortOnRequest = () => abortController.abort();
    const abortOnResponseClose = () => {
        if (!response.writableEnded) abortController.abort();
    };
    request.once("aborted", abortOnRequest);
    response.once("close", abortOnResponseClose);
    if (request.aborted) abortController.abort();

    try {
        const requestUrl = new URL(request.url ?? pathname, "http://127.0.0.1");
        const routePath = pathname.slice(CONTROL_API_OPERATIONS_PATH.length) || "/";
        const forwardedHeaders = new Headers();
        for (const name of ["accept", "mcp-protocol-version", "mcp-session-id", "last-event-id"]) {
            const value = request.headers[name];
            if (Array.isArray(value)) forwardedHeaders.set(name, value.join(", "));
            else if (typeof value === "string") forwardedHeaders.set(name, value);
        }
        if (body !== undefined) forwardedHeaders.set("content-type", "application/json");

        const forwardedRequest = new Request(new URL(routePath + requestUrl.search, "http://127.0.0.1"), {
            method,
            headers: forwardedHeaders,
            signal: abortController.signal,
            ...(body !== undefined && { body: JSON.stringify(body) })
        });
        const result = await options.fetch(forwardedRequest);
        if (abortController.signal.aborted) {
            if (mutation) options.audit?.({ actor, operation, outcome: "error" });
            if (!response.destroyed && !response.writableEnded) response.destroy();
            return true;
        }

        const headers = Object.fromEntries(result.headers.entries());
        headers["cache-control"] = "no-store";
        headers.vary = CONTROL_VARY_HEADER;
        response.writeHead(result.status, headers);
        if (result.body) {
            await result.body.pipeTo(Writable.toWeb(response), { signal: abortController.signal });
        } else {
            response.end();
        }
        if (mutation) {
            options.audit?.({ actor, operation, outcome: result.status < 400 ? "ok" : "error" });
        }
    } catch {
        if (mutation) options.audit?.({ actor, operation, outcome: "error" });
        if (abortController.signal.aborted || response.headersSent) {
            if (!response.destroyed && !response.writableEnded) response.destroy();
        } else {
            sendOperationError(response, 500, "autodev_control_api_operation_failed", "The AutoDev operation could not be completed.");
        }
    } finally {
        request.removeListener("aborted", abortOnRequest);
        response.removeListener("close", abortOnResponseClose);
    }
    return true;
}
