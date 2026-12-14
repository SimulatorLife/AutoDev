/**
Same-origin, confirmation-bound entry point for resetting provider overrides.
The browser sends no Runtime credential or configuration body; this route
validates the form and invokes one typed Control API operation server-side.
*/

import type { NextRequest, NextResponse } from "next/server.js";

import { isProvidersReturnPath, providersPath } from "../../../../src/lib/routes.ts";
import { resetProviderSettings } from "../../../../src/lib/server/control-api.ts";
import { handleControlFormMutation } from "../../../../src/lib/server/form-mutation.ts";

const ROUTE = "/api/providers/reset";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function POST(request: NextRequest): Promise<NextResponse> {
    return handleControlFormMutation(
        request,
        {},
        {
            route: ROUTE,
            defaultReturnTo: providersPath(),
            isReturnPath: isProvidersReturnPath,
            resolveTarget: () => "providers/reset",
            parseForm: (form) => {
                if (form.get("confirm") !== "true") {
                    return { ok: false, refusal: "confirmation_missing" };
                }
                if (form.size !== 2) return { ok: false };
                return { ok: true, payload: undefined };
            },
            execute: (_, config) => resetProviderSettings(config)
        }
    );
}
