import type { NextRequest, NextResponse } from "next/server.js";

import { type ControlRefusalReason, withControlFailure, withControlRefusal } from "../control-failure.ts";
import { WORKSPACES_PATH } from "../routes.ts";
import { controlApiFailureStatus, doesAcceptJson, sendNoStoreJson } from "./api-response.ts";
import type { ControlApiResult } from "./control-api.ts";
import { redirectTo } from "./mutation-rejection.ts";

/**
The refusal an operator is told about, given what the Runtime's workspace
playtesting-approval route answered.

Mapped onto the Console's shared refusal vocabulary rather than a new one:
`conflicted` already says "this changed since you read it; reload and
decide again", which is exactly the revision-conflict case the checkout
approval boundary depends on, and `forbidden` already says "you are not
permitted to do this", which covers both a non-operator credential and a
disabled workspace refusing to accept a new approval -- the workspace is
not, right now, something this action is permitted against.
*/
export function workspacePlaytestingRefusalFor(result: Exclude<ControlApiResult<unknown>, { readonly kind: "ok" }>): ControlRefusalReason {
    if (result.kind === "unreachable") return "unavailable";
    const code = "code" in result ? result.code : "";
    switch (code) {
        case "autodev_workspace_playtesting_conflict":
        case "autodev_workspace_visual_target_revision_conflict": {
            return "conflicted";
        }
        case "autodev_workspace_playtesting_forbidden":
        case "autodev_workspace_playtesting_disabled":
        case "autodev_workspace_visual_target_forbidden":
        case "autodev_workspace_visual_target_disabled": {
            return "forbidden";
        }
        case "autodev_workspace_not_found": {
            return "not_found";
        }
        case "autodev_workspace_visual_target_invalid_body":
        case "autodev_workspace_visual_target_invalid_query":
        case "autodev_workspace_visual_target_invalid_revision": {
            return "request_invalid";
        }
        case "autodev_workspace_playtesting_invalid_body":
        case "autodev_workspace_playtesting_invalid_approval":
        case "autodev_workspace_playtesting_invalid_revocation":
        case "autodev_workspace_playtesting_invalid_query": {
            return "request_invalid";
        }
        case "autodev_workspace_playtesting_store_unavailable":
        case "autodev_workspace_visual_target_store_unavailable":
        case "autodev_workspace_catalog_unavailable": {
            return "unavailable";
        }
        default: {
            return "runtime_refused";
        }
    }
}

/**
Deliver a bounded pre-flight failure for workspace playtesting form routes.
*/
export function workspacePlaytestFailureResponse(
    request: Pick<NextRequest, "headers">,
    returnTo: string = WORKSPACES_PATH,
    refusal: ControlRefusalReason = "request_invalid",
    status = 400,
    redirectMode: "failure" | "refusal" = "failure"
): NextResponse {
    if (doesAcceptJson(request)) return sendNoStoreJson({ kind: "refused", refusal }, status);
    return redirectTo(redirectMode === "refusal" ? withControlRefusal(returnTo, refusal) : withControlFailure(returnTo));
}

/**
Deliver the response for a workspace playtesting approval or visual-target mutation,
re-reading the current server snapshot on conflict or forbidden JSON submissions.
*/
export async function respondToWorkspacePlaytestMutation<ResultData, CurrentData>(options: {
    readonly request: Pick<NextRequest, "headers">;
    readonly returnTo: string;
    readonly result: ControlApiResult<ResultData>;
    readonly currentKey: "currentApproval" | "currentTargets";
    readonly fetchCurrent: () => Promise<ControlApiResult<CurrentData>>;
    readonly redirectMode?: "failure" | "refusal";
}): Promise<NextResponse> {
    const { request, returnTo, result, currentKey, fetchCurrent, redirectMode = "refusal" } = options;
    if (result.kind === "ok") {
        return doesAcceptJson(request) ? sendNoStoreJson({ kind: "ok", data: result.data }) : redirectTo(returnTo);
    }
    const refusal = workspacePlaytestingRefusalFor(result);
    if (!doesAcceptJson(request)) {
        return redirectTo(redirectMode === "failure" ? withControlFailure(returnTo) : withControlRefusal(returnTo, refusal));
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
            ...(currentValue !== undefined && { [currentKey]: currentValue })
        },
        controlApiFailureStatus(result)
    );
}
