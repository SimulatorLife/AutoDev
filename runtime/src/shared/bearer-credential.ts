/**
Exact HTTP Bearer credential parsing and constant-time comparison shared across
local server boundaries.

Each server boundary explicitly selects its Authorization header-reading policy
and retains its own actor, grant, capability, or role authorization checks.
*/
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

const BEARER_PREFIX = "Bearer ";

/**
How an HTTP server boundary reads the single `Authorization` header:
- `"raw-headers-only"`: require wire-level `rawHeaders` and reject missing or
  duplicate `Authorization` header lines.
- `"raw-headers-or-parsed"`: enforce wire-level `rawHeaders` uniqueness whenever
  `rawHeaders` is present (all real HTTP requests), and otherwise accept a single
  non-array `headers.authorization` string for in-process synthetic requests.
*/
export type BearerHeaderPolicy = "raw-headers-only" | "raw-headers-or-parsed";

export interface ExactBearerRequestOptions {
    readonly headerPolicy: BearerHeaderPolicy;
}

function isValidBearerToken(token: string): boolean {
    if (token.length === 0) return false;
    for (let index = 0; index < token.length; index += 1) {
        const code = token.charCodeAt(index);
        if (code < 0x21 || code > 0x7e) return false;
    }
    return true;
}

function isTimingSafeUtf8Equal(actual: string, expected: string): boolean {
    const actualBuffer = Buffer.from(actual, "utf8");
    const expectedBuffer = Buffer.from(expected, "utf8");
    return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function readSingleRawAuthorizationHeader(rawHeaders: readonly string[]): string | null {
    let matched: string | null = null;
    for (let index = 0; index < rawHeaders.length; index += 2) {
        if (rawHeaders[index]?.toLowerCase() !== "authorization") continue;
        if (matched !== null) return null;
        matched = rawHeaders[index + 1] ?? "";
    }
    return matched;
}

/**
Read a single verbatim `Authorization` header under the caller's header policy.
Returns `null` when missing, duplicated, or non-string.
*/
export function readExactAuthorizationHeader(request: IncomingMessage, options: ExactBearerRequestOptions): string | null {
    if (Array.isArray(request.rawHeaders)) {
        return readSingleRawAuthorizationHeader(request.rawHeaders);
    }
    if (options.headerPolicy === "raw-headers-only") return null;
    const parsed = request.headers.authorization;
    return typeof parsed === "string" ? parsed : null;
}

/**
Verify that a single verbatim `Authorization` header carries the exact expected
`Bearer <token>` credential using constant-time byte comparison.
*/
export function isExactBearerHeader(header: string | null | undefined, expectedToken: string): boolean {
    if (typeof header !== "string" || !isValidBearerToken(expectedToken) || !header.startsWith(BEARER_PREFIX)) return false;
    const presentedToken = header.slice(BEARER_PREFIX.length);
    if (!isValidBearerToken(presentedToken)) return false;
    return isTimingSafeUtf8Equal(presentedToken, expectedToken);
}

/**
Read the request's single `Authorization` header under the caller's explicit
policy and verify it against the exact expected `Bearer` token.
*/
export function isExactBearerRequest(request: IncomingMessage, expectedToken: string, options: ExactBearerRequestOptions): boolean {
    return isExactBearerHeader(readExactAuthorizationHeader(request, options), expectedToken);
}
