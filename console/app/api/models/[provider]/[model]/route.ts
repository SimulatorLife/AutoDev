/**
Server-only Console model enablement route.

Receives the bounded form submission from a model toggle on a Providers
page, validates its same-origin browser context, and forwards a typed PATCH
to Runtime using the server-side Control API credential.

Only POST is exported. The response redirects back to the Providers page
the toggle was rendered on, adding a could-not-be-confirmed notice when the
submission is invalid or Runtime rejects it.
*/

import type { NextRequest, NextResponse } from "next/server.js";

import { isProvidersReturnPath, providersPath } from "../../../../../src/lib/routes.ts";
import { updateModelEnablement } from "../../../../../src/lib/server/control-api.ts";
import { CONTROL_TARGET_SEGMENT_PATTERN, handleControlFormMutation, parseEnabled } from "../../../../../src/lib/server/form-mutation.ts";

const ROUTE = "/api/models/[provider]/[model]";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function POST(request: NextRequest, context: { params: Promise<{ provider: string; model: string }> }): Promise<NextResponse> {
    return handleControlFormMutation(request, context.params, {
        route: ROUTE,
        defaultReturnTo: providersPath("models"),
        isReturnPath: isProvidersReturnPath,
        resolveTarget: ({ provider, model }) =>
            CONTROL_TARGET_SEGMENT_PATTERN.test(provider) && CONTROL_TARGET_SEGMENT_PATTERN.test(model) ? `models/${provider}/${model}` : null,
        parseForm: (form, { provider, model }) => {
            const enabled = parseEnabled(form.get("enabled"));
            if (enabled === null || form.get("provider") !== provider || form.get("model") !== model || form.size !== 4) {
                return { ok: false };
            }
            return { ok: true, payload: { provider, model, enabled } };
        },
        execute: updateModelEnablement
    });
}
