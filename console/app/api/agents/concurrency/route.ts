/**
Server-only Console orchestrator concurrency limit mutation route.

Receives the bounded form submission from the concurrency stepper, Unlimited
control, or reset button, validates its same-origin browser context, and
forwards a typed PATCH through the generated Runtime operation client using the server-side Control API credential.

Only POST is exported. The response redirects back to the Agents page or
Agent detail page the control was rendered on; any error or conflict attaches
a refusal/failure query parameter.
*/

import type { ControlApiConcurrencyUpdateOptions } from "@simulatorlife/autodev-core";
import type { NextRequest, NextResponse } from "next/server.js";

import { type ControlRefusalReason, withControlRefusal } from "../../../../src/lib/control-failure.ts";
import { AGENTS_PATH, isAgentsReturnPath } from "../../../../src/lib/routes.ts";
import { updateRuntimeConcurrency } from "../../../../src/lib/server/control-api.ts";
import { handleControlFormMutation } from "../../../../src/lib/server/form-mutation.ts";
import { redirectTo } from "../../../../src/lib/server/mutation-rejection.ts";

const CONCURRENCY_LIMIT_PATTERN = /^\d{1,3}$/u;
const REVISION_PATTERN = /^[1-9]\d{0,15}$/u;
const MAX_CONCURRENCY_LIMIT = 999;
const CONCURRENCY_REFUSAL_BY_STATUS: Readonly<Record<number, ControlRefusalReason>> = {
    409: "conflicted",
    403: "forbidden"
};

const ROUTE = "/api/agents/concurrency";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function parseRevision(raw: string | null): { readonly valid: true; readonly revision?: number } | { readonly valid: false } {
    if (raw === null || raw === "") {
        return { valid: true };
    }
    if (!REVISION_PATTERN.test(raw)) {
        return { valid: false };
    }
    return { valid: true, revision: Number(raw) };
}

function resolvePayload(form: URLSearchParams, revision: number | undefined): ControlApiConcurrencyUpdateOptions | null {
    const revisionEntry = revision === undefined ? {} : { revision };
    if (form.get("resetToConfigFile") === "true") {
        return { resetToConfigFile: true, ...revisionEntry };
    }
    const setLimit = form.get("setLimit") ?? form.get("limit");
    if (setLimit === "unlimited" || form.get("setUnlimited") === "true") {
        return { maxConcurrentThreadsPerSession: null, ...revisionEntry };
    }
    if (setLimit !== null && CONCURRENCY_LIMIT_PATTERN.test(setLimit)) {
        const limitNumber = Number(setLimit);
        if (limitNumber >= 0 && limitNumber <= MAX_CONCURRENCY_LIMIT) {
            return { maxConcurrentThreadsPerSession: limitNumber, ...revisionEntry };
        }
    }
    return null;
}

export function POST(request: NextRequest): Promise<NextResponse> {
    return handleControlFormMutation(
        request,
        {},
        {
            route: ROUTE,
            defaultReturnTo: AGENTS_PATH,
            isReturnPath: isAgentsReturnPath,
            resolveTarget: () => "agents/concurrency",
            parseForm: (form) => {
                const parsedRevision = parseRevision(form.get("revision"));
                if (!parsedRevision.valid) return { ok: false };
                const requestPayload = resolvePayload(form, parsedRevision.revision);
                return requestPayload ? { ok: true, payload: requestPayload } : { ok: false };
            },
            execute: updateRuntimeConcurrency,
            onSuccess: (data, returnTo) =>
                // The Runtime published its reconciliation view with the write, so the
                // route can say whether the limit it is enforcing is the one that was
                // asked for. A write that was accepted but not observed is neither a
                // refusal nor a failure, and saying so is what keeps the redirect from
                // claiming a limit the Runtime has not confirmed.
                redirectTo(data.reconciliation.status.convergence === "converged" ? returnTo : withControlRefusal(returnTo, "not_observed")),
            refusalFor: (result) => (result.kind === "http-error" ? CONCURRENCY_REFUSAL_BY_STATUS[result.status] : undefined)
        }
    );
}
