/**
Server-only Console GitHub workflow enablement mutation route.
The browser submits a bounded same-origin form; only this server route holds
the Control API credential and forwards the compare-and-swap PATCH to Runtime.
*/

import { githubWorkflowMutableStateSchema } from "@simulatorlife/autodev-core";
import type { NextRequest, NextResponse } from "next/server.js";

import {
    GITHUB_LIST_PATH,
    type GithubMutationOutcome,
    isGithubReturnPath,
    withGithubMutationOutcome
} from "../../../../../src/features/github/github-list-url.ts";
import { patchGithubWorkflowEnablement, readControlApiConfig } from "../../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, parseEnabled, readStrictUrlEncodedFormBody } from "../../../../../src/lib/server/form-mutation.ts";
import { logMutationRejection, redirectTo, runtimeRejection } from "../../../../../src/lib/server/mutation-rejection.ts";

const WORKFLOW_ID_PATTERN = /^[a-zA-Z0-9._-]+\.ya?ml$/u;
const MAX_FORM_BODY_BYTES = 4096;
const ROUTE = "/api/github/workflows/[workflowId]";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function outcomeForFailure(result: Awaited<ReturnType<typeof patchGithubWorkflowEnablement>>): GithubMutationOutcome {
    if (result.kind === "unauthorized") return "forbidden";
    if (result.kind === "unreachable") return "unavailable";
    if (result.kind !== "http-error") return "failed";
    if (result.status === 409) return "conflict";
    if (result.status === 503) return "unavailable";
    return "failed";
}

export async function POST(request: NextRequest, context: { params: Promise<{ workflowId: string }> }): Promise<NextResponse> {
    const { workflowId } = await context.params;
    const safeTarget = WORKFLOW_ID_PATTERN.test(workflowId) ? workflowId : "workflow";
    if (!isSameOriginMutation(request)) {
        logMutationRejection({ route: ROUTE, cause: "cross_origin", resource: `github/workflows/${safeTarget}` });
        return redirectTo(withGithubMutationOutcome(GITHUB_LIST_PATH, { outcome: "forbidden", kind: "workflow", target: safeTarget }));
    }
    if (!WORKFLOW_ID_PATTERN.test(workflowId)) {
        logMutationRejection({ route: ROUTE, cause: "invalid_target", resource: `github/workflows/${safeTarget}` });
        return redirectTo(withGithubMutationOutcome(GITHUB_LIST_PATH, { outcome: "failed", kind: "workflow", target: safeTarget }));
    }

    const form = await readStrictUrlEncodedFormBody(request, MAX_FORM_BODY_BYTES);
    if (!form) {
        logMutationRejection({ route: ROUTE, cause: "invalid_body", resource: `github/workflows/${workflowId}` });
        return redirectTo(withGithubMutationOutcome(GITHUB_LIST_PATH, { outcome: "failed", kind: "workflow", target: workflowId }));
    }

    const returnTo = form.get("returnTo");
    const safeReturnTo = isGithubReturnPath(returnTo) ? returnTo : GITHUB_LIST_PATH;
    const enabled = parseEnabled(form.get("enabled"));
    const expectedStateParsed = githubWorkflowMutableStateSchema.safeParse(form.get("expectedState"));
    if (enabled === null || !expectedStateParsed.success || form.get("workflowId") !== workflowId || form.size !== 4) {
        logMutationRejection({ route: ROUTE, cause: "invalid_fields", resource: `github/workflows/${workflowId}` });
        return redirectTo(withGithubMutationOutcome(safeReturnTo, { outcome: "failed", kind: "workflow", target: workflowId }));
    }

    const config = readControlApiConfig();
    if (!config) {
        logMutationRejection({ route: ROUTE, cause: "control_api_unconfigured", resource: `github/workflows/${workflowId}` });
        return redirectTo(withGithubMutationOutcome(safeReturnTo, { outcome: "unavailable", kind: "workflow", target: workflowId }));
    }

    const result = await patchGithubWorkflowEnablement(
        workflowId,
        { enabled, expectedState: expectedStateParsed.data },
        config
    );
    if (result.kind === "ok") {
        return redirectTo(withGithubMutationOutcome(safeReturnTo, { outcome: "updated", kind: "workflow", target: workflowId }));
    }

    logMutationRejection({
        route: ROUTE,
        ...runtimeRejection(result),
        resource: `github/workflows/${workflowId}`
    });
    return redirectTo(withGithubMutationOutcome(safeReturnTo, { outcome: outcomeForFailure(result), kind: "workflow", target: workflowId }));
}
