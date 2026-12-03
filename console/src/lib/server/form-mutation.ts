/**
Same-origin and bounded form parsing shared by server-side mutation routes.
*/

const CONTENT_LENGTH_PATTERN = /^\d+$/u;
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const FORM_CONTENT_TYPES = new Set([FORM_CONTENT_TYPE, `${FORM_CONTENT_TYPE}; charset=utf-8`, `${FORM_CONTENT_TYPE};charset=utf-8`]);

/**
Whether this request carries a URL-encoded form body.

The list is the one the bounded parser accepts, and it is named here so a
route that has to tell a form from a JSON body asks the same question the
parser answers. A route that answered it differently would parse a body the
parser refuses, or refuse a body it parses.
*/
function isUrlEncodedFormRequest(request: Request): boolean {
    const contentType = (request.headers.get("content-type") ?? "").trim().toLowerCase();
    return FORM_CONTENT_TYPES.has(contentType);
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
