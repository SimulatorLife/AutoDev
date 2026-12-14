/**
Server-only Console provider enablement mutation route.

Receives the bounded form submission from a provider row's Disabled toggle,
validates its same-origin browser context, and forwards a typed PATCH to
Runtime using the server-side Control API credential. The browser never
receives that credential and never bypasses Runtime.

Only POST is exported. The response redirects back to the Providers page the
control was rendered on; any missing/invalid evidence or failed request adds
a could-not-be-confirmed notice instead of a success claim, because the
refreshed provider state is authoritative.
*/

import type { NextRequest, NextResponse } from "next/server.js";

import { isProvidersReturnPath, providersPath } from "../../../../src/lib/routes.ts";
import { updateProviderRouting } from "../../../../src/lib/server/control-api.ts";
import { CONTROL_TARGET_SEGMENT_PATTERN, handleControlFormMutation, parseEnabled } from "../../../../src/lib/server/form-mutation.ts";

const ROUTE = "/api/providers/[provider]";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function POST(request: NextRequest, context: { params: Promise<{ provider: string }> }): Promise<NextResponse> {
    return handleControlFormMutation(request, context.params, {
        route: ROUTE,
        defaultReturnTo: providersPath(),
        isReturnPath: isProvidersReturnPath,
        resolveTarget: ({ provider }) => (CONTROL_TARGET_SEGMENT_PATTERN.test(provider) ? `providers/${provider}` : null),
        parseForm: (form, { provider }) => {
            const disabled = parseEnabled(form.get("disabled"));
            if (disabled === null || form.get("provider") !== provider || form.size !== 3) {
                return { ok: false };
            }
            return { ok: true, payload: { provider, enabled: !disabled } };
        },
        execute: updateProviderRouting
    });
}
