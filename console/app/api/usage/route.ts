/**
The browser adapter for the canonical Runtime Usage operation.

The authenticated Control API client supplies the service credential and actor.
Incur validates and executes the operation; this route only translates the
same-origin query string and preserves the Console's no-store response behavior.
*/
import { type NextRequest, NextResponse } from "next/server.js";

import { fetchUsageOperation, readControlApiConfig } from "../../../src/lib/server/control-api.ts";
import type { UsageOperationQuery, UsageOperationResponse } from "../../../src/features/usage/usage-contract.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

function response(body: UsageOperationResponse | { readonly error: string }, status = 200): NextResponse {
    return NextResponse.json(body, { status, headers: NO_STORE_HEADERS });
}

function queryFromSearchParameters(parameters: URLSearchParams): UsageOperationQuery {
    const values: Record<string, string | readonly string[]> = {};
    for (const key of new Set(parameters.keys())) {
        const entries = parameters.getAll(key);
        values[key] = entries.length === 1 ? (entries[0] ?? "") : entries;
    }
    // The generated type describes valid operation input. Runtime validation is
    // owned by Incur after this transport-only query serialization.
    return values as unknown as UsageOperationQuery;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
    const query = queryFromSearchParameters(request.nextUrl.searchParams);
    const config = readControlApiConfig();
    if (config === null) {
        return response({ error: "The AutoDev Control API service credential is not configured." }, 503);
    }

    const result = await fetchUsageOperation(query, config, { signal: request.signal });
    if (result.kind === "ok") return response(result.data);
    if (result.kind === "http-error" && result.status === 400) return response({ error: result.message }, 400);

    const status =
        result.kind === "unauthorized" || result.kind === "http-error"
            ? result.status
            : 502;
    return response({ error: result.message }, status);
}
