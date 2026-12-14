import { type NextRequest, NextResponse } from "next/server.js";

import { controlApiFailureCode, type ControlApiResult } from "./control-api.ts";

/**
Whether the caller requested an in-place JSON response instead of a redirect.
*/
export function doesAcceptJson(request: Pick<NextRequest, "headers">): boolean {
    return request.headers.get("accept")?.includes("application/json") === true;
}

/**
Send an uncached JSON response with the Console API's `no-store` header.
*/
export function sendNoStoreJson(body: unknown, status = 200): NextResponse {
    return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

/**
Map a failed Control API result to its HTTP status code for Console JSON replies.
*/
export function controlApiFailureStatus(result: Exclude<ControlApiResult<unknown>, { readonly kind: "ok" }>): number {
    if (result.kind === "http-error" || result.kind === "unauthorized") return result.status;
    return result.kind === "unreachable" ? 503 : 502;
}

/**
The Console API's uncached JSON error envelope.
*/
export function jsonErrorResponse(status: number, code: string, message: string): NextResponse {
    return sendNoStoreJson({ kind: "error", code, message }, status);
}

/**
Project a typed Control API read without caching or losing failure status.
*/
export function controlApiReadResponse<T>(result: ControlApiResult<T>): NextResponse {
    if (result.kind !== "ok") {
        return jsonErrorResponse(controlApiFailureStatus(result), controlApiFailureCode(result), result.message);
    }
    return sendNoStoreJson({ kind: "ok", data: result.data }, 200);
}
