import type { IncomingMessage, ServerResponse } from "node:http";

import { HttpRequestBodyError, readHttpRequestBody } from "../shared/http-request-body.ts";

export type ControlApiJsonObjectResult =
    | { readonly ok: true; readonly body: Record<string, unknown> }
    | {
          readonly ok: false;
          readonly status: 400 | 413 | 415;
          readonly code: string;
          readonly message: string;
      };

const MAX_CONTROL_BODY_BYTES = 65_536;

/**
Shared bounded JSON-object reader for Control API mutation routes.
*/
export async function readControlApiJsonObject(
    request: IncomingMessage,
    response: ServerResponse,
    maximumBytes = MAX_CONTROL_BODY_BYTES
): Promise<ControlApiJsonObjectResult> {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1) {
        throw new TypeError("Control API body bound must be a positive integer.");
    }
    const rawContentType = request.headers["content-type"];
    const contentType = Array.isArray(rawContentType) ? rawContentType[0] : rawContentType;
    const separator = contentType?.indexOf(";") ?? -1;
    const mediaType =
        typeof contentType === "string" ? (separator === -1 ? contentType : contentType.slice(0, separator)).trim().toLowerCase() : null;
    if (mediaType !== "application/json") {
        response.shouldKeepAlive = false;
        if (!response.headersSent) response.setHeader("connection", "close");
        return {
            ok: false,
            status: 415,
            code: "autodev_control_api_content_type",
            message: "Control API mutations require application/json."
        };
    }

    let body: Buffer;
    try {
        body = await readHttpRequestBody(request, response, { maxBytes: maximumBytes });
    } catch (error) {
        if (!(error instanceof HttpRequestBodyError) || error.reason !== "too_large") throw error;
        return {
            ok: false,
            status: 413,
            code: "autodev_control_api_payload_too_large",
            message: `Control API body exceeds ${maximumBytes} bytes.`
        };
    }

    try {
        const parsed: unknown = JSON.parse(body.toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new TypeError("JSON object required");
        return { ok: true, body: parsed as Record<string, unknown> };
    } catch {
        return {
            ok: false,
            status: 400,
            code: "autodev_control_api_bad_body",
            message: "Control API body must be a JSON object."
        };
    }
}
