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
import { readControlApiConfig, updateProviderHost } from "../../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "../../../../../src/lib/server/form-mutation.ts";
import { mutationFailure, redirectTo, runtimeRejection } from "../../../../../src/lib/server/mutation-rejection.ts";

const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const HOST_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const DEFAULT_HOST = "default";
const MAX_FORM_BODY_BYTES = 2048;

const ROUTE = "/api/providers/[provider]/host";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: NextRequest, context: { params: Promise<{ provider: string }> }): Promise<NextResponse> {
    const failed = mutationFailure(ROUTE, providersPath());
    if (!isSameOriginMutation(request)) return failed({ cause: "cross_origin" });

    const { provider } = await context.params;
    if (!PROVIDER_ID_PATTERN.test(provider)) return failed({ cause: "invalid_target" });
    const resource = `providers/${provider}/host`;

    const form = await readStrictUrlEncodedFormBody(request, MAX_FORM_BODY_BYTES);
    if (!form) return failed({ cause: "invalid_body" });

    const returnTo = form.get("returnTo");
    if (!isProvidersReturnPath(returnTo)) return failed({ cause: "invalid_return_path" });
    const host = form.get("host");
    if (host === null || !HOST_ID_PATTERN.test(host) || form.get("provider") !== provider) {
        return failed({ cause: "invalid_fields", resource }, returnTo);
    }

    const config = readControlApiConfig();
    if (!config) return failed({ cause: "control_api_unconfigured", resource }, returnTo);

    const result = await updateProviderHost({ provider, host: host === DEFAULT_HOST ? null : host }, config);
    if (result.kind === "ok") return redirectTo(returnTo);
    return failed({ ...runtimeRejection(result), resource }, returnTo);
}
