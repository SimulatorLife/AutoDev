/**
Server-only Console provider re-check route.

Receives the bounded form submission from the refresh control on a provider
row's Unavailable Status badge, validates its same-origin browser context,
and asks Runtime to re-check the provider (its live probe and model listing)
with the server-side Control API credential. The browser never receives that
credential and never reaches Runtime directly.

Only POST is exported. The response redirects back to the Providers page the
control was rendered on, where the refreshed Status is authoritative; a
request Runtime did not answer adds the could-not-be-confirmed notice. A
check that ran and found the provider still unavailable is not a failed
request: the redirected page shows that verdict.
*/

import type { NextRequest, NextResponse } from "next/server.js";

import { isProvidersReturnPath, providersPath } from "../../../../../src/lib/routes.ts";
import { refreshProvider } from "../../../../../src/lib/server/control-api.ts";
import { CONTROL_TARGET_SEGMENT_PATTERN, handleControlFormMutation } from "../../../../../src/lib/server/form-mutation.ts";

const ROUTE = "/api/providers/[provider]/check";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function POST(request: NextRequest, context: { params: Promise<{ provider: string }> }): Promise<NextResponse> {
    return handleControlFormMutation(request, context.params, {
        route: ROUTE,
        defaultReturnTo: providersPath(),
        isReturnPath: isProvidersReturnPath,
        resolveTarget: ({ provider }) => (CONTROL_TARGET_SEGMENT_PATTERN.test(provider) ? `providers/${provider}/check` : null),
        parseForm: (form, { provider }) =>
            form.get("provider") === provider && form.size === 2 ? { ok: true, payload: { provider } } : { ok: false },
        execute: refreshProvider
    });
}
