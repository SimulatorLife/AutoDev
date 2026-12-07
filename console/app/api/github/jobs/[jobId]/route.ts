/**
Server-only Console AutoDev-managed job enablement mutation route.
The browser submits a bounded same-origin form; only this server route holds
the Control API credential and forwards the revision-checked PATCH to Runtime.
*/

import { CONTROL_API_REVISION_PATTERN } from "@simulatorlife/autodev-core";
import type { NextRequest, NextResponse } from "next/server.js";

import {
    GITHUB_LIST_PATH,
    type GithubMutationOutcome,
    isGithubReturnPath,
    withGithubMutationOutcome
} from "../../../../../src/features/github/github-list-url.ts";
import { patchGithubManagedJobEnablement, readControlApiConfig } from "../../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, parseEnabled, readStrictUrlEncodedFormBody } from "../../../../../src/lib/server/form-mutation.ts";
import { logMutationRejection, redirectTo, runtimeRejection } from "../../../../../src/lib/server/mutation-rejection.ts";

const JOB_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/u;
const MAX_FORM_BODY_BYTES = 4096;
const ROUTE = "/api/github/jobs/[jobId]";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function outcomeForFailure(result: Awaited<ReturnType<typeof patchGithubManagedJobEnablement>>): GithubMutationOutcome {
    if (result.kind === "unauthorized") return "forbidden";
    if (result.kind === "unreachable") return "unavailable";
    if (result.kind !== "http-error") return "failed";
    if (result.status === 409) return "conflict";
    if (result.status === 503) return "unavailable";
    return "failed";
}

export async function POST(request: NextRequest, context: { params: Promise<{ jobId: string }> }): Promise<NextResponse> {
    const { jobId } = await context.params;
    const safeTarget = JOB_ID_PATTERN.test(jobId) ? jobId : "job";
    if (!isSameOriginMutation(request)) {
        logMutationRejection({ route: ROUTE, cause: "cross_origin", resource: `github/jobs/${safeTarget}` });
        return redirectTo(withGithubMutationOutcome(GITHUB_LIST_PATH, { outcome: "forbidden", kind: "job", target: safeTarget }));
    }
    if (!JOB_ID_PATTERN.test(jobId)) {
        logMutationRejection({ route: ROUTE, cause: "invalid_target", resource: `github/jobs/${safeTarget}` });
        return redirectTo(withGithubMutationOutcome(GITHUB_LIST_PATH, { outcome: "failed", kind: "job", target: safeTarget }));
    }

    const form = await readStrictUrlEncodedFormBody(request, MAX_FORM_BODY_BYTES);
    if (!form) {
        logMutationRejection({ route: ROUTE, cause: "invalid_body", resource: `github/jobs/${jobId}` });
        return redirectTo(withGithubMutationOutcome(GITHUB_LIST_PATH, { outcome: "failed", kind: "job", target: jobId }));
    }

    const returnTo = form.get("returnTo");
    const safeReturnTo = isGithubReturnPath(returnTo) ? returnTo : GITHUB_LIST_PATH;
    const enabled = parseEnabled(form.get("enabled"));
    const expectedRevision = form.get("expectedRevision");
    if (
        enabled === null ||
        expectedRevision === null ||
        !CONTROL_API_REVISION_PATTERN.test(expectedRevision) ||
        form.get("jobId") !== jobId ||
        form.size !== 4
    ) {
        logMutationRejection({ route: ROUTE, cause: "invalid_fields", resource: `github/jobs/${jobId}` });
        return redirectTo(withGithubMutationOutcome(safeReturnTo, { outcome: "failed", kind: "job", target: jobId }));
    }

    const config = readControlApiConfig();
    if (!config) {
        logMutationRejection({ route: ROUTE, cause: "control_api_unconfigured", resource: `github/jobs/${jobId}` });
        return redirectTo(withGithubMutationOutcome(safeReturnTo, { outcome: "unavailable", kind: "job", target: jobId }));
    }

    const result = await patchGithubManagedJobEnablement(jobId, { enabled, expectedRevision }, config);
    if (result.kind === "ok") {
        return redirectTo(withGithubMutationOutcome(safeReturnTo, { outcome: "updated", kind: "job", target: jobId }));
    }

    logMutationRejection({
        route: ROUTE,
        ...runtimeRejection(result),
        resource: `github/jobs/${jobId}`
    });
    return redirectTo(withGithubMutationOutcome(safeReturnTo, { outcome: outcomeForFailure(result), kind: "job", target: jobId }));
}
