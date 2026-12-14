/**
Server-only revocation route for a Workspaces-owned visual target.
*/
import type { NextRequest, NextResponse } from "next/server.js";

import { isWorkspaceId, isWorkspacesReturnPath, WORKSPACES_PATH } from "../../../../../../../../src/lib/routes.ts";
import {
    fetchWorkspaceVisualPlaytestTargets,
    postWorkspaceVisualPlaytestTargetRevocation,
    readControlApiConfig
} from "../../../../../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "../../../../../../../../src/lib/server/form-mutation.ts";
import {
    respondToWorkspacePlaytestMutation,
    workspacePlaytestFailureResponse
} from "../../../../../../../../src/lib/server/workspace-playtesting-refusal.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 4096;
const REVISION_PATTERN = /^[1-9]\d*$/u;
const TARGET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export async function POST(
    request: NextRequest,
    context: {
        readonly params: Promise<{
            readonly owner: string;
            readonly repository: string;
            readonly targetId: string;
        }>;
    }
): Promise<NextResponse> {
    if (!isSameOriginMutation(request)) {
        return workspacePlaytestFailureResponse(request, WORKSPACES_PATH, "forbidden", 403);
    }
    const { owner, repository, targetId } = await context.params;
    const workspaceId = `${owner}/${repository}`;
    if (!isWorkspaceId(workspaceId) || !TARGET_ID_PATTERN.test(targetId)) {
        return workspacePlaytestFailureResponse(request);
    }
    const form = await readStrictUrlEncodedFormBody(request, MAX_BODY_BYTES);
    if (
        !form ||
        form.keys().some((key) => !["returnTo", "workspaceId", "expectedRevision", "approvalId", "reason"].includes(key)) ||
        new Set(form.keys()).values().some((key) => form.getAll(key).length !== 1)
    ) {
        return workspacePlaytestFailureResponse(request);
    }
    const returnTo = form.get("returnTo");
    if (!isWorkspacesReturnPath(returnTo) || form.get("workspaceId") !== workspaceId) {
        return workspacePlaytestFailureResponse(request);
    }
    const revisionRaw = form.get("expectedRevision");
    const approvalId = form.get("approvalId")?.trim() ?? "";
    const reason = form.get("reason")?.trim() ?? "";
    if (
        revisionRaw === null ||
        !REVISION_PATTERN.test(revisionRaw) ||
        approvalId.length === 0 ||
        approvalId.length > 128 ||
        reason.length === 0 ||
        reason.length > 1024
    ) {
        return workspacePlaytestFailureResponse(request, returnTo);
    }
    const config = readControlApiConfig();
    if (!config) return workspacePlaytestFailureResponse(request, returnTo, "unavailable", 503);
    const result = await postWorkspaceVisualPlaytestTargetRevocation(
        workspaceId,
        {
            targetId,
            expectedRevision: Number(revisionRaw),
            approvalId,
            reason
        },
        config
    );
    return respondToWorkspacePlaytestMutation({
        request,
        returnTo,
        result,
        currentKey: "currentTargets",
        fetchCurrent: () => fetchWorkspaceVisualPlaytestTargets(workspaceId, config)
    });
}
