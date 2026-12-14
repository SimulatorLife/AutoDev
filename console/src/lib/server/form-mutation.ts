/**
Same-origin and bounded form parsing shared by server-side mutation routes.
*/

import type { NextRequest, NextResponse } from "next/server.js";

import { type ControlRefusalReason, withControlRefusal } from "../control-failure.ts";
import { type ControlApiConfig, type ControlApiResult, readControlApiConfig } from "./control-api.ts";
import { logMutationRejection, mutationFailure, redirectTo, runtimeRejection } from "./mutation-rejection.ts";

const CONTENT_LENGTH_PATTERN = /^\d+$/u;
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const FORM_CHARSET = new TextDecoder().encoding;

export const CONTROL_TARGET_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
export const DEFAULT_CONTROL_FORM_MAX_BYTES = 4096;

export type ControlFormParseResult<Payload> =
    { readonly ok: true; readonly payload: Payload } | { readonly ok: false; readonly refusal?: ControlRefusalReason | undefined };

export interface ControlFormMutationSpec<Parameters_, Payload, ResultData> {
    readonly route: string;
    readonly defaultReturnTo: string;
    readonly isReturnPath: (path: string | null) => path is string;
    readonly maxBodyBytes?: number | undefined;
    readonly resolveTarget: (parameters: Parameters_) => string | null;
    readonly parseForm: (form: URLSearchParams, parameters: Parameters_) => ControlFormParseResult<Payload>;
    readonly execute: (payload: Payload, config: ControlApiConfig) => Promise<ControlApiResult<ResultData>>;
    readonly onSuccess?: ((data: ResultData, returnTo: string) => NextResponse) | undefined;
    readonly refusalFor?: ((result: Exclude<ControlApiResult<ResultData>, { readonly kind: "ok" }>) => ControlRefusalReason | undefined) | undefined;
}

/**
Handle a same-origin, URL-encoded Console mutation form submission against the
authenticated Control API and redirect back with a bounded outcome notice.
*/
export async function handleControlFormMutation<Parameters_, Payload, ResultData>(
    request: NextRequest,
    rawParameters: Parameters_ | Promise<Parameters_>,
    spec: ControlFormMutationSpec<Parameters_, Payload, ResultData>
): Promise<NextResponse> {
    const failed = mutationFailure(spec.route, spec.defaultReturnTo);
    if (!isSameOriginMutation(request)) return failed({ cause: "cross_origin" });

    const parameters = await rawParameters;
    const resource = spec.resolveTarget(parameters);
    if (resource === null) return failed({ cause: "invalid_target" });

    const form = await readStrictUrlEncodedFormBody(request, spec.maxBodyBytes ?? DEFAULT_CONTROL_FORM_MAX_BYTES);
    if (!form) return failed({ cause: "invalid_body" });

    const returnTo = form.get("returnTo");
    if (!spec.isReturnPath(returnTo)) return failed({ cause: "invalid_return_path" });

    const parsed = spec.parseForm(form, parameters);
    if (!parsed.ok) {
        if (parsed.refusal !== undefined) {
            logMutationRejection({ route: spec.route, cause: "invalid_fields", resource });
            return redirectTo(withControlRefusal(returnTo, parsed.refusal));
        }
        return failed({ cause: "invalid_fields", resource }, returnTo);
    }

    const config = readControlApiConfig();
    if (!config) return failed({ cause: "control_api_unconfigured", resource }, returnTo);

    const result = await spec.execute(parsed.payload, config);
    if (result.kind === "ok") {
        return spec.onSuccess ? spec.onSuccess(result.data, returnTo) : redirectTo(returnTo);
    }

    const refusal = spec.refusalFor?.(result);
    if (refusal !== undefined) {
        logMutationRejection({ route: spec.route, ...runtimeRejection(result), resource });
        return redirectTo(withControlRefusal(returnTo, refusal));
    }
    return failed({ ...runtimeRejection(result), resource }, returnTo);
}

/**
Whether this request carries a URL-encoded form body (`application/x-www-form-urlencoded`
with optional RFC 9110 OWS and optional quoted or unquoted `charset=utf-8`).

Non-UTF-8 charsets and unrecognized parameters remain rejected so the UTF-8
decoder below never misinterprets another encoding.
*/
function isUrlEncodedFormRequest(request: Request): boolean {
    const raw = request.headers.get("content-type");
    if (!raw) return false;
    const [rawMediaType = "", ...rawParameters] = raw.split(";");
    if (rawMediaType.trim().toLowerCase() !== FORM_CONTENT_TYPE) return false;
    for (const rawParameter of rawParameters) {
        const parameter = rawParameter.trim();
        if (parameter === "") continue;
        const separator = parameter.indexOf("=");
        if (separator <= 0) return false;
        const name = parameter.slice(0, separator).trim().toLowerCase();
        if (name !== "charset") return false;
        const rawValue = parameter.slice(separator + 1).trim();
        const value = rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"') ? rawValue.slice(1, -1) : rawValue;
        if (value.toLowerCase() !== FORM_CHARSET) return false;
    }
    return true;
}

/**
A toggle's enabled field, when it names one.

The value is three-valued on purpose: "true" and "false" are the two
answers a form can give, and anything else -- a missing field, a truncated
one, an unexpected value -- is not an answer at all. The caller refuses
such a submission rather than guessing which way the toggle was meant to
point.
*/
export function parseEnabled(raw: string | null): boolean | null {
    if (raw === "true") return true;
    if (raw === "false") return false;
    return null;
}

export function isSameOriginMutation(request: Request): boolean {
    const origin = request.headers.get("origin");
    const host = request.headers.get("host");
    if (!origin || !host) return false;
    try {
        const parsedOrigin = new URL(origin);
        return (
            parsedOrigin.origin === origin &&
            parsedOrigin.host.toLowerCase() === host.toLowerCase() &&
            request.headers.get("sec-fetch-site") === "same-origin"
        );
    } catch {
        return false;
    }
}

export async function readStrictUrlEncodedFormBody(request: Request, maxBytes: number): Promise<URLSearchParams | null> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !isUrlEncodedFormRequest(request)) {
        return null;
    }

    const contentLength = request.headers.get("content-length");
    if (contentLength !== null) {
        if (!CONTENT_LENGTH_PATTERN.test(contentLength)) return null;
        const declaredLength = Number(contentLength);
        if (!Number.isSafeInteger(declaredLength) || declaredLength > maxBytes) {
            return null;
        }
    }

    const reader = request.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = [];
    let byteLength = 0;
    try {
        while (true) {
            // Read sequentially so the stream cap also bounds memory.
            // eslint-disable-next-line no-await-in-loop -- Sequential reads enforce the streamed byte cap.
            const result = await reader.read();
            if (result.done) break;
            byteLength += result.value.byteLength;
            if (byteLength > maxBytes) {
                // eslint-disable-next-line no-await-in-loop -- Cancel the same bounded stream before releasing its reader.
                await reader.cancel();
                return null;
            }
            chunks.push(result.value);
        }
    } catch {
        return null;
    } finally {
        reader.releaseLock();
    }

    if (byteLength === 0) return null;
    const bytes = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    try {
        return new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
        return null;
    }
}
