/**
Server-only Console agent-model mutation route.

Receives the bounded form submission from an agent-model control on a
provider's page, validates its same-origin browser context, and forwards a
typed PATCH to Runtime using the server-side Control API credential. An
empty `model` returns the role to its tier's model.

Only POST is exported. The response redirects back to the page the control
was rendered on, with a could-not-be-confirmed or refusal notice on failure.
*/

import type { NextRequest, NextResponse } from "next/server.js";

import { isProvidersReturnPath, providersPath } from "../../../../../../src/lib/routes.ts";
import { updateProviderRouting } from "../../../../../../src/lib/server/control-api.ts";
import { CONTROL_TARGET_SEGMENT_PATTERN, handleControlFormMutation } from "../../../../../../src/lib/server/form-mutation.ts";
import { providerMutationRefusalFor } from "../../../../../../src/lib/server/provider-mutation-refusal.ts";

const AGENT_ROLE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;

const ROUTE = "/api/providers/[provider]/agents/[role]";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function POST(request: NextRequest, context: { params: Promise<{ provider: string; role: string }> }): Promise<NextResponse> {
    return handleControlFormMutation(request, context.params, {
        route: ROUTE,
        defaultReturnTo: providersPath(),
        isReturnPath: isProvidersReturnPath,
        resolveTarget: ({ provider, role }) =>
            CONTROL_TARGET_SEGMENT_PATTERN.test(provider) && AGENT_ROLE_PATTERN.test(role) ? `providers/${provider}/agents/${role}` : null,
        parseForm: (form, { provider, role }) => {
            const rawModel = form.get("model");
            if (rawModel === null || form.size !== 4 || form.get("provider") !== provider || form.get("role") !== role) {
                return { ok: false };
            }
            return { ok: true, payload: { provider, agentRole: role, model: rawModel.length > 0 ? rawModel : null } };
        },
        execute: updateProviderRouting,
        refusalFor: providerMutationRefusalFor
    });
}
