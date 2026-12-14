/**
Server-only Console workspace playtesting-approval revocation route.

Receives the bounded form submission from a workspace's Revoke form,
validates its same-origin browser context, and forwards a typed POST to
Runtime's canonical Playtesting revocation operation using the
server-side Control API credential. Unlike approval, revocation is not
blocked by a disabled workspace -- an operator must be able to retire a
risky approval whether or not the workspace is currently enabled -- so this
route forwards the request and lets Runtime decide.

The approval id and expected revision ride as hidden fields set from the
approval the operator was looking at when they submitted, so a revocation
aimed at an approval that has since changed comes back a conflict rather
than silently retiring a different one.

Only POST is exported. In-place Console submissions receive a bounded JSON
result and, on revision conflict, the latest server-read approval state.
Native no-JavaScript form submissions use a redirect fallback; the Console
never claims a mutation succeeded before receiving the Runtime response.
*/

import type { NextRequest, NextResponse } from "next/server.js";

import { isWorkspaceId, isWorkspacesReturnPath, WORKSPACES_PATH } from "../../../../../../../src/lib/routes.ts";
import {
    fetchWorkspacePlaytestApproval,
    postWorkspacePlaytestRevocation,
    readControlApiConfig,
    type WorkspacePlaytestApprovalRevokeSubmission
} from "../../../../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "../../../../../../../src/lib/server/form-mutation.ts";
import {
    respondToWorkspacePlaytestMutation,
    workspacePlaytestFailureResponse
} from "../../../../../../../src/lib/server/workspace-playtesting-refusal.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_FORM_BODY_BYTES = 4096;
const REVISION_PATTERN = /^[1-9]\d*$/u;
const MAX_REASON_LENGTH = 1024;

export async function POST(
    request: NextRequest,
    context: {
        params: Promise<{ owner: string; repository: string }>;
    }
): Promise<NextResponse> {
    if (!isSameOriginMutation(request)) return workspacePlaytestFailureResponse(request, WORKSPACES_PATH, "forbidden", 403);

    const { owner, repository } = await context.params;
    const id = `${owner}/${repository}`;
    if (!isWorkspaceId(id)) return workspacePlaytestFailureResponse(request);

    const form = await readStrictUrlEncodedFormBody(request, MAX_FORM_BODY_BYTES);
    if (!form) return workspacePlaytestFailureResponse(request);

    const returnTo = form.get("returnTo");
    if (!isWorkspacesReturnPath(returnTo)) return workspacePlaytestFailureResponse(request);
    if (form.get("workspaceId") !== id) return workspacePlaytestFailureResponse(request, returnTo);

    const expectedRevisionRaw = form.get("expectedRevision");
    if (expectedRevisionRaw === null || !REVISION_PATTERN.test(expectedRevisionRaw)) {
        return workspacePlaytestFailureResponse(request, returnTo);
    }
    const expectedRevision = Number(expectedRevisionRaw);

    const approvalId = form.get("approvalId")?.trim() ?? "";
    if (approvalId === "" || approvalId.length > 256) return workspacePlaytestFailureResponse(request, returnTo);

    const reason = form.get("reason")?.trim() ?? "";
    if (reason === "" || reason.length > MAX_REASON_LENGTH) return workspacePlaytestFailureResponse(request, returnTo);

    const config = readControlApiConfig();
    if (!config) return workspacePlaytestFailureResponse(request, returnTo, "unavailable", 503);

    const submission: WorkspacePlaytestApprovalRevokeSubmission = { expectedRevision, approvalId, reason };
    const result = await postWorkspacePlaytestRevocation(id, submission, config);
    return respondToWorkspacePlaytestMutation({
        request,
        returnTo,
        result,
        currentKey: "currentApproval",
        fetchCurrent: () => fetchWorkspacePlaytestApproval(id, config)
    });
}
