/**
Server-only revocation route for a workspace's Playtesting grant.
*/
import type { NextRequest, NextResponse } from "next/server.js";

import { isWorkspaceId, isWorkspacesReturnPath, WORKSPACES_PATH } from "../../../../../../../src/lib/routes.ts";
import {
    fetchWorkspacePlaytestingGrant,
    postWorkspacePlaytestingGrantRevocation,
    readControlApiConfig
} from "../../../../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "../../../../../../../src/lib/server/form-mutation.ts";
import {
    respondToPlaytestingGrantMutation,
    workspacePlaytestFailureResponse
} from "../../../../../../../src/lib/server/workspace-playtesting-refusal.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 4096;
const REVISION_PATTERN = /^[1-9]\d*$/u;
const FORM_KEYS: ReadonlySet<string> = new Set(["returnTo", "workspaceId", "expectedRevision", "grantId", "reason"]);

export async function POST(
    request: NextRequest,
    context: {
        readonly params: Promise<{
            readonly owner: string;
            readonly repository: string;
        }>;
    }
): Promise<NextResponse> {
    if (!isSameOriginMutation(request)) {
        return workspacePlaytestFailureResponse(request, WORKSPACES_PATH, "forbidden", 403);
    }
    const { owner, repository } = await context.params;
    const workspaceId = `${owner}/${repository}`;
    if (!isWorkspaceId(workspaceId)) return workspacePlaytestFailureResponse(request);
    const form = await readStrictUrlEncodedFormBody(request, MAX_BODY_BYTES);
    if (!form || new Set(form.keys()).values().some((key) => !FORM_KEYS.has(key) || form.getAll(key).length !== 1)) {
        return workspacePlaytestFailureResponse(request);
    }
    const returnTo = form.get("returnTo");
    if (!isWorkspacesReturnPath(returnTo) || form.get("workspaceId") !== workspaceId) {
        return workspacePlaytestFailureResponse(request);
    }
    const expectedRevision = form.get("expectedRevision") ?? "";
    const grantId = form.get("grantId")?.trim() ?? "";
    const reason = form.get("reason")?.trim() ?? "";
    if (!REVISION_PATTERN.test(expectedRevision) || grantId.length === 0 || grantId.length > 128 || reason.length === 0 || reason.length > 1024) {
        return workspacePlaytestFailureResponse(request, returnTo);
    }
    const config = readControlApiConfig();
    if (!config) return workspacePlaytestFailureResponse(request, returnTo, "unavailable", 503);
    const result = await postWorkspacePlaytestingGrantRevocation(
        workspaceId,
        { expectedRevision: Number(expectedRevision), grantId, reason },
        config
    );
    return respondToPlaytestingGrantMutation({
        request,
        returnTo,
        result,
        fetchCurrent: () => fetchWorkspacePlaytestingGrant(workspaceId, config)
    });
}
