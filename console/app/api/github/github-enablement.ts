/**
Shared same-origin enablement mutation pipeline for GitHub workflow and
AutoDev-managed job routes.

Both routes accept a strict four-field URL-encoded form, forward the typed
PATCH request to Runtime with a single-use server credential, log structured
Console-side rejections without echoing form inputs, and redirect back to
`/github` with bounded outcome parameters.
*/

import type { NextRequest, NextResponse } from "next/server.js";

import {
    GITHUB_LIST_PATH,
    type GithubMutationOutcome,
    isGithubReturnPath,
    withGithubMutationOutcome
} from "../../../src/features/github/github-list-url.ts";
import { type ControlApiConfig, type ControlApiResult, readControlApiConfig } from "../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, parseEnabled, readStrictUrlEncodedFormBody } from "../../../src/lib/server/form-mutation.ts";
import { logMutationRejection, type MutationRejection, redirectTo, runtimeRejection } from "../../../src/lib/server/mutation-rejection.ts";

const MAX_FORM_BODY_BYTES = 4096;

export interface GithubEnablementMutationSpec<Guard extends Record<string, unknown>, ResultData> {
    readonly route: string;
    readonly kind: "workflow" | "job";
    readonly resourcePrefix: string;
    readonly targetField: string;
    readonly targetPattern: RegExp;
    readonly parseGuard: (form: URLSearchParams) => Guard | null;
    readonly execute: (
        targetId: string,
        payload: Guard & { readonly enabled: boolean },
        config: ControlApiConfig
    ) => Promise<ControlApiResult<ResultData>>;
}

function outcomeForFailure(result: Exclude<ControlApiResult<unknown>, { readonly kind: "ok" }>): GithubMutationOutcome {
    if (result.kind === "unauthorized") return "forbidden";
    if (result.kind === "unreachable") return "unavailable";
    if (result.kind !== "http-error") return "failed";
    if (result.status === 409) return "conflict";
    if (result.status === 503) return "unavailable";
    return "failed";
}

function rejectAndRedirect(
    spec: Pick<GithubEnablementMutationSpec<Record<string, unknown>, unknown>, "route" | "kind" | "resourcePrefix">,
    cause: Exclude<MutationRejection["cause"], "runtime_rejected" | "runtime_unreachable">,
    outcome: GithubMutationOutcome,
    target: string,
    returnTo: string = GITHUB_LIST_PATH
): NextResponse {
    logMutationRejection({ route: spec.route, cause, resource: `${spec.resourcePrefix}/${target}` });
    return redirectTo(withGithubMutationOutcome(returnTo, { outcome, kind: spec.kind, target }));
}

/**
Validate a same-origin GitHub enablement form, execute the compare-and-swap
Control API write, and redirect to `/github` with bounded outcome feedback.
*/
export async function handleGithubEnablementMutation<Guard extends Record<string, unknown>, ResultData>(
    request: NextRequest,
    targetId: string,
    spec: GithubEnablementMutationSpec<Guard, ResultData>
): Promise<NextResponse> {
    const safeTarget = spec.targetPattern.test(targetId) ? targetId : spec.kind;
    if (!isSameOriginMutation(request)) {
        return rejectAndRedirect(spec, "cross_origin", "forbidden", safeTarget);
    }
    if (!spec.targetPattern.test(targetId)) {
        return rejectAndRedirect(spec, "invalid_target", "failed", safeTarget);
    }

    const form = await readStrictUrlEncodedFormBody(request, MAX_FORM_BODY_BYTES);
    if (!form) {
        return rejectAndRedirect(spec, "invalid_body", "failed", targetId);
    }

    const returnTo = form.get("returnTo");
    const safeReturnTo = isGithubReturnPath(returnTo) ? returnTo : GITHUB_LIST_PATH;
    const enabled = parseEnabled(form.get("enabled"));
    const guard = spec.parseGuard(form);
    if (enabled === null || guard === null || form.get(spec.targetField) !== targetId || form.size !== 4) {
        return rejectAndRedirect(spec, "invalid_fields", "failed", targetId, safeReturnTo);
    }

    const config = readControlApiConfig();
    if (!config) {
        return rejectAndRedirect(spec, "control_api_unconfigured", "unavailable", targetId, safeReturnTo);
    }

    const result = await spec.execute(targetId, { enabled, ...guard }, config);
    if (result.kind === "ok") {
        return redirectTo(withGithubMutationOutcome(safeReturnTo, { outcome: "updated", kind: spec.kind, target: targetId }));
    }

    logMutationRejection({
        route: spec.route,
        ...runtimeRejection(result),
        resource: `${spec.resourcePrefix}/${targetId}`
    });
    return redirectTo(withGithubMutationOutcome(safeReturnTo, { outcome: outcomeForFailure(result), kind: spec.kind, target: targetId }));
}
