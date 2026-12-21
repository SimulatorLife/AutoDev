import type { NextRequest, NextResponse } from "next/server.js";

import { type ControlRefusalReason, withControlFailure, withControlRefusal } from "../control-failure.ts";
import { isWorkspaceId, isWorkspacesReturnPath, WORKSPACES_PATH } from "../routes.ts";
import { controlApiFailureStatus, doesAcceptJson, sendNoStoreJson } from "./api-response.ts";
import type { ControlApiResult } from "./control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "./form-mutation.ts";
import { redirectTo } from "./mutation-rejection.ts";

const MAX_WORKSPACE_PLAYTESTING_MUTATION_BODY_BYTES = 4096;

/**
The refusal an operator is told about, given what the Runtime's workspace
Playtesting grant operations answered.

Mapped onto the Console's shared refusal vocabulary rather than a new one:
`conflicted` already says "this changed since you read it; reload and
decide again", which is exactly the revision-conflict case the grant
approval boundary depends on, and `forbidden` already says "you are not
permitted to do this", which covers both a non-operator credential and a
disabled workspace refusing to accept a new approval -- the workspace is
not, right now, something this action is permitted against.
*/
function workspacePlaytestingRefusalFor(result: Exclude<ControlApiResult<unknown>, { readonly kind: "ok" }>): ControlRefusalReason {
    if (result.kind === "unreachable") return "unavailable";
    const code = "code" in result ? result.code : "";
    switch (code) {
        case "autodev_workspace_playtesting_grant_revision_conflict": {
            return "conflicted";
        }
        case "autodev_control_api_forbidden":
        case "autodev_workspace_playtesting_grant_disabled": {
            return "forbidden";
        }
        case "autodev_workspace_not_found": {
            return "not_found";
        }
        case "autodev_workspace_playtesting_grant_invalid_body": {
            return "request_invalid";
        }
        case "autodev_workspace_playtesting_grant_store_unavailable":
        case "autodev_workspace_catalog_unavailable": {
            return "unavailable";
        }
        default: {
            return "runtime_refused";
        }
    }
}

/**
Validate the shared same-origin, workspace, bounded-body and return-path
boundary for approval and revocation. Their field-specific parsing remains
separate because approval accepts repeated `inputKinds`, while revocation
rejects repeated fields.
*/
export async function readWorkspacePlaytestingMutationRequest(
    request: NextRequest,
    rawParameters: Promise<{ readonly owner: string; readonly repository: string }>
): Promise<
    | { readonly kind: "ready"; readonly workspaceId: string; readonly form: URLSearchParams; readonly returnTo: string }
    | { readonly kind: "refused"; readonly response: NextResponse }
> {
    if (!isSameOriginMutation(request)) {
        return {
            kind: "refused",
            response: workspacePlaytestFailureResponse(request, WORKSPACES_PATH, "forbidden", 403)
        };
    }
    const { owner, repository } = await rawParameters;
    const workspaceId = `${owner}/${repository}`;
    if (!isWorkspaceId(workspaceId)) return { kind: "refused", response: workspacePlaytestFailureResponse(request) };
    const form = await readStrictUrlEncodedFormBody(request, MAX_WORKSPACE_PLAYTESTING_MUTATION_BODY_BYTES);
    if (!form) return { kind: "refused", response: workspacePlaytestFailureResponse(request) };
    const returnTo = form.get("returnTo");
    if (!isWorkspacesReturnPath(returnTo)) return { kind: "refused", response: workspacePlaytestFailureResponse(request) };
    return { kind: "ready", workspaceId, form, returnTo };
}

/**
Deliver a bounded pre-flight failure for workspace playtesting form routes.
*/
export function workspacePlaytestFailureResponse(
    request: Pick<NextRequest, "headers">,
    returnTo: string = WORKSPACES_PATH,
    refusal: ControlRefusalReason = "request_invalid",
    status = 400
): NextResponse {
    if (doesAcceptJson(request)) return sendNoStoreJson({ kind: "refused", refusal }, status);
    return redirectTo(withControlFailure(returnTo));
}

/**
Deliver the response for a Playtesting grant mutation,
re-reading the current grant on conflict or forbidden JSON submissions.
*/
export async function respondToPlaytestingGrantMutation<ResultData, CurrentData>(options: {
    readonly request: Pick<NextRequest, "headers">;
    readonly returnTo: string;
    readonly result: ControlApiResult<ResultData>;
    readonly fetchCurrent: () => Promise<ControlApiResult<CurrentData>>;
}): Promise<NextResponse> {
    const { request, returnTo, result, fetchCurrent } = options;
    if (result.kind === "ok") {
        return doesAcceptJson(request) ? sendNoStoreJson({ kind: "ok", data: result.data }) : redirectTo(returnTo);
    }
    const refusal = workspacePlaytestingRefusalFor(result);
    if (!doesAcceptJson(request)) {
        return redirectTo(withControlRefusal(returnTo, refusal));
    }
    let currentValue: CurrentData | undefined;
    if (refusal === "conflicted" || refusal === "forbidden") {
        const current = await fetchCurrent();
        if (current.kind === "ok") currentValue = current.data;
    }
    return sendNoStoreJson(
        {
            kind: "refused",
            refusal,
            ...(currentValue !== undefined && { current: currentValue })
        },
        controlApiFailureStatus(result)
    );
}
