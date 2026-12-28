/**
Server-only Console provider-role mutation route.

Receives the bounded form submission from a provider-role control on a
Providers page, validates its same-origin browser context, and forwards a
typed PATCH to Runtime using the server-side Control API credential. The
browser never receives that credential and never bypasses Runtime.

Only POST is exported. The response redirects back to the Providers page
the control was rendered on; any missing/invalid evidence or failed request
adds a could-not-be-confirmed notice instead of a success claim, because the
refreshed role value is authoritative.
*/

import { type ProviderRole, type ProviderRolePriority, providerRolePrioritySchema, providerRoleSchema } from "@simulatorlife/autodev-core";
import type { NextRequest, NextResponse } from "next/server.js";

import { isProvidersReturnPath, providersPath } from "../../../../../../src/lib/routes.ts";
import { updateProviderRouting } from "../../../../../../src/lib/server/control-api.ts";
import { CONTROL_TARGET_SEGMENT_PATTERN, handleControlFormMutation } from "../../../../../../src/lib/server/form-mutation.ts";
import { providerMutationRefusalFor } from "../../../../../../src/lib/server/provider-mutation-refusal.ts";

const ROUTE = "/api/providers/[provider]/roles/[role]";
const NUMERIC_PROVIDER_ROLE_PRIORITY_PATTERN = /^[123]$/u;

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function isProviderRole(value: string): value is ProviderRole {
    return providerRoleSchema.safeParse(value).success;
}

/**
Parse the submitted priority.

The Core schema decides what a priority is: the form carries the numeric
bands as digits, so those are read as numbers before the schema sees them,
and a value the schema accepts is forwarded unchanged. Anything else --
including the empty string, which means the model selector was submitted
without a priority, which is not a decision the operator made -- is rejected
rather than defaulted.
*/
function parsePriority(raw: string | null): ProviderRolePriority | null {
    if (raw === null) return null;
    const candidate = NUMERIC_PROVIDER_ROLE_PRIORITY_PATTERN.test(raw) ? Number(raw) : raw;
    const parsed = providerRolePrioritySchema.safeParse(candidate);
    return parsed.success ? parsed.data : null;
}

function parseModel(raw: string | null): string | null {
    return raw !== null && raw.length > 0 ? raw : null;
}

function parseReasoningEffort(raw: string | null): string | null {
    if (raw === null) return null;
    const trimmed = raw.trim();
    return trimmed !== "default" && trimmed.length > 0 ? trimmed : null;
}

export function POST(request: NextRequest, context: { params: Promise<{ provider: string; role: string }> }): Promise<NextResponse> {
    return handleControlFormMutation(request, context.params, {
        route: ROUTE,
        defaultReturnTo: providersPath(),
        isReturnPath: isProvidersReturnPath,
        resolveTarget: ({ provider, role }) =>
            CONTROL_TARGET_SEGMENT_PATTERN.test(provider) && isProviderRole(role) ? `providers/${provider}/roles/${role}` : null,
        parseForm: (form, { provider, role }) => {
            const priority = parsePriority(form.get("priority"));
            const model = parseModel(form.get("model"));
            const hasEffort = form.has("reasoningEffort");
            // Switching model to Auto (null) clears any previously selected model's
            // effort in the same form submission so the Runtime accepts the reset.
            const reasoningEffort = hasEffort ? (model === null ? null : parseReasoningEffort(form.get("reasoningEffort"))) : undefined;
            const validFieldCount = (form.size === 5 && !hasEffort) || (form.size === 6 && hasEffort);
            if (priority === null || !validFieldCount || form.get("provider") !== provider || form.get("role") !== role) {
                return { ok: false };
            }
            return {
                ok: true,
                payload: {
                    provider,
                    scope: role as ProviderRole,
                    priority,
                    model,
                    ...(reasoningEffort !== undefined && { reasoningEffort })
                }
            };
        },
        execute: updateProviderRouting,
        // The Runtime's code says why it declined. Carrying the reason keeps the
        // notice from claiming only "could not be confirmed" when the Runtime named
        // the refusal, which is what left the operator with no next move.
        refusalFor: providerMutationRefusalFor
    });
}
