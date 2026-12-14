/**
Server-only Console route that chooses the agent CLI a model-API provider's
turns run in.

Receives the provider detail page's host form, validates its same-origin
browser context, and forwards a typed PATCH to Runtime using the server-side
Control API credential. The browser never receives that credential and never
bypasses Runtime. The submitted `host` is a registered host id, or `default`
to return the provider to its protocol's default host; Runtime is the
authority on which hosts are registered for the provider's protocol.

Only POST is exported. The response redirects back to the Providers page the
control was rendered on; any missing/invalid evidence or failed request adds
a could-not-be-confirmed notice instead of a success claim, because the
refreshed provider state is authoritative.
*/

import type { NextRequest, NextResponse } from "next/server.js";

import { isProvidersReturnPath, providersPath } from "../../../../../src/lib/routes.ts";
import { updateProviderHost } from "../../../../../src/lib/server/control-api.ts";
import { CONTROL_TARGET_SEGMENT_PATTERN, handleControlFormMutation } from "../../../../../src/lib/server/form-mutation.ts";

const HOST_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const DEFAULT_HOST = "default";
const MAX_FORM_BODY_BYTES = 2048;

const ROUTE = "/api/providers/[provider]/host";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function POST(request: NextRequest, context: { params: Promise<{ provider: string }> }): Promise<NextResponse> {
    return handleControlFormMutation(request, context.params, {
        route: ROUTE,
        defaultReturnTo: providersPath(),
        isReturnPath: isProvidersReturnPath,
        maxBodyBytes: MAX_FORM_BODY_BYTES,
        resolveTarget: ({ provider }) => (CONTROL_TARGET_SEGMENT_PATTERN.test(provider) ? `providers/${provider}/host` : null),
        parseForm: (form, { provider }) => {
            const host = form.get("host");
            if (host === null || !HOST_ID_PATTERN.test(host) || form.get("provider") !== provider) {
                return { ok: false };
            }
            return { ok: true, payload: { provider, host: host === DEFAULT_HOST ? null : host } };
        },
        execute: updateProviderHost
    });
}
