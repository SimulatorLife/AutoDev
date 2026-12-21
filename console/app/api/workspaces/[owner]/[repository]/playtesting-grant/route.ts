/**
Server-only approval route for a workspace's one Playtesting grant.
*/
import { WORKSPACE_PLAYTESTING_LIMITS, workspacePlaytestingGrantApproveInputSchema } from "@simulatorlife/autodev-core";
import type { NextRequest, NextResponse } from "next/server.js";

import { isWorkspaceId, isWorkspacesReturnPath, WORKSPACES_PATH } from "../../../../../../src/lib/routes.ts";
import {
    fetchWorkspacePlaytestingGrant,
    postWorkspacePlaytestingGrant,
    readControlApiConfig,
    type WorkspacePlaytestingGrantApproveSubmission
} from "../../../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "../../../../../../src/lib/server/form-mutation.ts";
import {
    respondToPlaytestingGrantMutation,
    workspacePlaytestFailureResponse
} from "../../../../../../src/lib/server/workspace-playtesting-refusal.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 4096;
const INTEGER_PATTERN = /^\d+$/u;
const INPUT_KINDS_FIELD = "inputKinds";
const FORM_KEYS: ReadonlySet<string> = new Set([
    "returnTo",
    "workspaceId",
    "expectedRevision",
    INPUT_KINDS_FIELD,
    "allowRegistryInstall",
    "allowRunningUrl",
    "evidenceRetentionDays",
    "issueReporting",
    ...WORKSPACE_PLAYTESTING_LIMITS
]);

function integerField(form: URLSearchParams, name: string): number | null {
    const value = form.get(name);
    return value !== null && INTEGER_PATTERN.test(value) ? Number(value) : null;
}

function booleanField(form: URLSearchParams, name: string): boolean | null {
    const value = form.get(name);
    if (value === "true") return true;
    return value === "false" ? false : null;
}

/**
The grant terms the form states, or null when any one is missing or refused by
the grant's own schema. Nothing is defaulted here: an operator approves what
the form showed.
*/
function parseSubmission(form: URLSearchParams, workspaceId: string): WorkspacePlaytestingGrantApproveSubmission | null {
    const names = new Set(form.keys());
    if (
        names.values().some((name) => !FORM_KEYS.has(name) || (name !== INPUT_KINDS_FIELD && form.getAll(name).length !== 1)) ||
        form.get("workspaceId") !== workspaceId
    ) {
        return null;
    }
    const parsed = workspacePlaytestingGrantApproveInputSchema.safeParse({
        workspaceId,
        expectedRevision: form.get("expectedRevision") === "" ? null : (integerField(form, "expectedRevision") ?? undefined),
        limits: Object.fromEntries(WORKSPACE_PLAYTESTING_LIMITS.map((limit) => [limit, integerField(form, limit)])),
        inputKinds: form.getAll(INPUT_KINDS_FIELD),
        allowRegistryInstall: booleanField(form, "allowRegistryInstall"),
        allowRunningUrl: booleanField(form, "allowRunningUrl"),
        evidenceRetentionDays: integerField(form, "evidenceRetentionDays"),
        issueReporting: form.get("issueReporting")
    });
    if (!parsed.success) return null;
    const { workspaceId: _workspaceId, inputKinds, ...terms } = parsed.data;
    return { ...terms, inputKinds: [...inputKinds] };
}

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
    const returnTo = form?.get("returnTo") ?? null;
    if (!form || !isWorkspacesReturnPath(returnTo)) return workspacePlaytestFailureResponse(request);
    const submission = parseSubmission(form, workspaceId);
    if (!submission) return workspacePlaytestFailureResponse(request, returnTo);
    const config = readControlApiConfig();
    if (!config) return workspacePlaytestFailureResponse(request, returnTo, "unavailable", 503);
    const result = await postWorkspacePlaytestingGrant(workspaceId, submission, config);
    return respondToPlaytestingGrantMutation({
        request,
        returnTo,
        result,
        fetchCurrent: () => fetchWorkspacePlaytestingGrant(workspaceId, config)
    });
}
