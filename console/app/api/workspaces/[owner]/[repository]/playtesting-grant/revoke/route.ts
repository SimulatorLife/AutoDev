/**
Server-only revocation route for a workspace's Playtesting grant.
*/
import type { NextRequest, NextResponse } from "next/server.js";

import {
    fetchWorkspacePlaytestingGrant,
    postWorkspacePlaytestingGrantRevocation,
    readControlApiConfig
} from "../../../../../../../src/lib/server/control-api.ts";
import {
    readWorkspacePlaytestingMutationRequest,
    respondToPlaytestingGrantMutation,
    workspacePlaytestFailureResponse
} from "../../../../../../../src/lib/server/workspace-playtesting-refusal.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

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
    const prepared = await readWorkspacePlaytestingMutationRequest(request, context.params);
    if (prepared.kind === "refused") return prepared.response;
    const { workspaceId, form, returnTo } = prepared;
    if (new Set(form.keys()).values().some((key) => !FORM_KEYS.has(key) || form.getAll(key).length !== 1)) {
        return workspacePlaytestFailureResponse(request);
    }
    if (form.get("workspaceId") !== workspaceId) return workspacePlaytestFailureResponse(request);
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
