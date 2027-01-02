/**
Bounded HTTP response consumption for Console server and browser clients.

Enforces byte and read-deadline bounds at the stream level even when
`Content-Length` is missing or understated, rejects oversized declared lengths
before reading chunks, enforces fatal UTF-8 decoding, guarantees reader
cancellation and cleanup, and returns sanitized diagnostics that never include
raw response bodies or credentials.
*/

const CONTENT_LENGTH_PATTERN = /^\d+$/u;

export interface BoundedResponseReadOptions {
    readonly maxBytes: number;
    readonly timeoutMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly label?: string | undefined;
}

export type BoundedResponseBytesResult =
    | { readonly kind: "ok"; readonly bytes: Uint8Array }
    | { readonly kind: "oversized"; readonly maxBytes: number; readonly declaredBytes: number | null; readonly message: string }
    | { readonly kind: "timed-out"; readonly timeoutMs: number; readonly message: string }
    | { readonly kind: "aborted"; readonly message: string }
    | { readonly kind: "unavailable"; readonly message: string };

export type BoundedResponseTextResult =
    | { readonly kind: "ok"; readonly text: string }
    | { readonly kind: "invalid-utf8"; readonly message: string }
    | { readonly kind: "oversized"; readonly maxBytes: number; readonly declaredBytes: number | null; readonly message: string }
    | { readonly kind: "timed-out"; readonly timeoutMs: number; readonly message: string }
    | { readonly kind: "aborted"; readonly message: string }
    | { readonly kind: "unavailable"; readonly message: string };

export type BoundedJsonResponseResult =
    | { readonly kind: "ok"; readonly data: unknown }
    | { readonly kind: "malformed"; readonly message: string }
    | { readonly kind: "oversized"; readonly maxBytes: number; readonly declaredBytes: number | null; readonly message: string }
    | { readonly kind: "timed-out"; readonly timeoutMs: number; readonly message: string }
    | { readonly kind: "aborted"; readonly message: string }
    | { readonly kind: "unavailable"; readonly message: string };

type BoundedBodySource = Pick<Response, "headers" | "body">;

function parseDeclaredContentLength(response: BoundedBodySource): number | null {
    const raw = response.headers?.get("content-length") ?? null;
    if (raw === null) return null;
    const trimmed = raw.trim();
    if (!CONTENT_LENGTH_PATTERN.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function cancelBodyQuietly(body: ReadableStream<Uint8Array> | null | undefined): void {
    if (!body) return;
    void body.cancel().catch(() => undefined);
}

async function cancelReaderQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    try {
        await reader.cancel();
    } catch {
        // Stream already closed or errored.
    }
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
    const bytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return bytes;
}

function oversizedOutcome(label: string, maxBytes: number, declaredBytes: number | null): BoundedResponseBytesResult {
    return {
        kind: "oversized",
        maxBytes,
        declaredBytes,
        message: `${label} exceeded the ${maxBytes}-byte size bound.`
    };
}

interface StreamDrainState {
    readonly reader: ReadableStreamDefaultReader<Uint8Array>;
    readonly label: string;
    readonly maxBytes: number;
    readonly declaredBytes: number | null;
    readonly timeoutMs: number | null;
    readonly isTimedOut: () => boolean;
    readonly isAborted: () => boolean;
}

function interruptOutcome(state: StreamDrainState): BoundedResponseBytesResult | null {
    if (state.isTimedOut() && state.timeoutMs !== null) {
        return { kind: "timed-out", timeoutMs: state.timeoutMs, message: `${state.label} body read timed out after ${state.timeoutMs}ms.` };
    }
    if (state.isAborted()) {
        return { kind: "aborted", message: `${state.label} body read was aborted.` };
    }
    return null;
}

function readerChunks(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncIterable<Uint8Array> {
    return {
        [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
            return {
                next: () => reader.read() as Promise<IteratorResult<Uint8Array>>
            };
        }
    };
}

async function drainReaderChunks(state: StreamDrainState): Promise<BoundedResponseBytesResult> {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let isOversized = false;
    for await (const value of readerChunks(state.reader)) {
        const interrupted = interruptOutcome(state);
        if (interrupted !== null) return interrupted;
        totalBytes += value.byteLength;
        if (totalBytes > state.maxBytes) {
            isOversized = true;
            break;
        }
        chunks.push(value);
    }
    const interrupted = interruptOutcome(state);
    if (interrupted !== null) return interrupted;
    if (isOversized) {
        await cancelReaderQuietly(state.reader);
        return oversizedOutcome(state.label, state.maxBytes, state.declaredBytes);
    }
    return { kind: "ok", bytes: concatChunks(chunks, totalBytes) };
}

export async function readBoundedResponseBytes(
    response: BoundedBodySource,
    options: BoundedResponseReadOptions
): Promise<BoundedResponseBytesResult> {
    const label = options.label ?? "HTTP response";
    const maxBytes = options.maxBytes;
    const declaredBytes = parseDeclaredContentLength(response);

    if (declaredBytes !== null && declaredBytes > maxBytes) {
        cancelBodyQuietly(response.body);
        return oversizedOutcome(label, maxBytes, declaredBytes);
    }

    const isCallerAborted = (): boolean => options.signal?.aborted === true;
    if (isCallerAborted()) {
        cancelBodyQuietly(response.body);
        return { kind: "aborted", message: `${label} body read was aborted.` };
    }

    const body = response.body;
    if (body === null) return { kind: "ok", bytes: new Uint8Array(0) };
    if (body === undefined) return { kind: "unavailable", message: `${label} body could not be read.` };

    const reader = body.getReader();
    let didTimeout = false;
    let didAbort = false;
    const timeoutMs = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : null;

    const onAbort = (): void => {
        didAbort = true;
        void cancelReaderQuietly(reader);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer =
        timeoutMs === null
            ? null
            : setTimeout(() => {
                  didTimeout = true;
                  void cancelReaderQuietly(reader);
              }, timeoutMs);

    const state: StreamDrainState = {
        reader,
        label,
        maxBytes,
        declaredBytes,
        timeoutMs,
        isTimedOut: () => didTimeout,
        isAborted: () => didAbort || isCallerAborted()
    };

    try {
        return await drainReaderChunks(state);
    } catch {
        return interruptOutcome(state) ?? { kind: "unavailable", message: `${label} body could not be read.` };
    } finally {
        if (timer !== null) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        try {
            reader.releaseLock();
        } catch {
            // Lock already released on stream cancellation or error.
        }
    }
}

export async function readBoundedResponseText(response: BoundedBodySource, options: BoundedResponseReadOptions): Promise<BoundedResponseTextResult> {
    const label = options.label ?? "HTTP response";
    const bytesResult = await readBoundedResponseBytes(response, options);
    if (bytesResult.kind !== "ok") return bytesResult;
    try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytesResult.bytes);
        return { kind: "ok", text };
    } catch {
        return { kind: "invalid-utf8", message: `${label} contained invalid UTF-8.` };
    }
}

export async function readBoundedJsonResponse(response: BoundedBodySource, options: BoundedResponseReadOptions): Promise<BoundedJsonResponseResult> {
    const label = options.label ?? "HTTP response";
    const textResult = await readBoundedResponseText(response, options);
    if (textResult.kind === "invalid-utf8") {
        return { kind: "malformed", message: textResult.message };
    }
    if (textResult.kind !== "ok") return textResult;
    try {
        return { kind: "ok", data: JSON.parse(textResult.text) as unknown };
    } catch {
        return { kind: "malformed", message: `${label} did not contain valid JSON.` };
    }
}
