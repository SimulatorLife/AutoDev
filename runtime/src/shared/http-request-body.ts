import type { IncomingMessage, ServerResponse } from "node:http";

export const DEFAULT_HTTP_REQUEST_BODY_TIMEOUT_MS = 30_000;

export type HttpRequestBodyFailureReason = "too_large" | "deadline_exceeded" | "client_disconnected" | "stream_failed";

export class HttpRequestBodyError extends Error {
    readonly reason: HttpRequestBodyFailureReason;

    constructor(reason: HttpRequestBodyFailureReason, cause?: unknown) {
        super(
            reason === "too_large"
                ? "Request body exceeds its byte limit."
                : reason === "deadline_exceeded"
                  ? "Request body was not received before its deadline."
                  : reason === "client_disconnected"
                    ? "Client disconnected before the request body was complete."
                    : "Request body could not be read.",
            cause === undefined ? undefined : { cause }
        );
        this.name = "HttpRequestBodyError";
        this.reason = reason;
    }
}

const ignoreRequestError = (): void => undefined;

export interface HttpRequestBodyOptions {
    readonly maxBytes: number;
    readonly timeoutMs?: number;
}

/**
Collect one HTTP request body with a finite byte limit and absolute deadline.

On failure, discard any remaining request bytes and close the HTTP connection
after the caller writes its protocol-specific error response.
*/
export function readHttpRequestBody(request: IncomingMessage, response: ServerResponse, options: HttpRequestBodyOptions): Promise<Buffer> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_REQUEST_BODY_TIMEOUT_MS;
    if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) {
        throw new TypeError("HTTP request body byte limit must be a non-negative safe integer.");
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
        throw new TypeError("HTTP request body timeout must be a positive safe integer.");
    }
    if (request.aborted || (request.destroyed && !request.complete)) {
        return Promise.reject(new HttpRequestBodyError("client_disconnected"));
    }

    return new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        let isSettled = false;
        const deadline = setTimeout(() => fail("deadline_exceeded"), timeoutMs);

        const cleanup = (): void => {
            clearTimeout(deadline);
            request.off("data", onData);
            request.off("end", onEnd);
            request.off("aborted", onAborted);
            request.off("error", onError);
            response.off("close", onResponseClose);
        };

        const closeConnectionAfterResponse = (): void => {
            if (!response.headersSent) response.setHeader("connection", "close");
        };

        const discardRemainingBody = (): void => {
            if (request.destroyed) return;
            request.on("error", ignoreRequestError);
            request.once("close", () => request.off("error", ignoreRequestError));
            request.resume();
        };

        function fail(reason: HttpRequestBodyFailureReason, cause?: unknown): void {
            if (isSettled) return;
            isSettled = true;
            chunks.length = 0;
            cleanup();
            closeConnectionAfterResponse();
            discardRemainingBody();
            reject(new HttpRequestBodyError(reason, cause));
        }

        const onData = (chunk: Buffer | Uint8Array | string): void => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (buffer.length > options.maxBytes - bytes) {
                fail("too_large");
                return;
            }
            chunks.push(buffer);
            bytes += buffer.length;
        };

        const onEnd = (): void => {
            if (isSettled) return;
            isSettled = true;
            cleanup();
            resolve(Buffer.concat(chunks, bytes));
        };

        const onAborted = (): void => fail("client_disconnected");
        const onError = (error: Error): void => fail(request.aborted ? "client_disconnected" : "stream_failed", error);
        const onResponseClose = (): void => {
            if (!response.writableFinished) fail("client_disconnected");
        };

        request.on("data", onData);
        request.once("end", onEnd);
        request.once("aborted", onAborted);
        request.once("error", onError);
        response.once("close", onResponseClose);
    });
}
