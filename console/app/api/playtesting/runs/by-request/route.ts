/**
Server-only recovery through the actor/workspace-scoped Playtesting operation.
*/
import { PLAYTEST_REQUEST_ID_PATTERN, PLAYTEST_WORKSPACE_ID_PATTERN } from "@simulatorlife/autodev-core";
import type { NextRequest, NextResponse } from "next/server.js";

import { controlApiReadResponse, jsonErrorResponse } from "../../../../../src/lib/server/api-response.ts";
import {
    lookupPlaytestingRequest,
    readControlApiConfig
} from "../../../../../src/lib/server/control-api.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: NextRequest): Promise<NextResponse> {
    const parameters = request.nextUrl.searchParams;
    const workspaceId = parameters.get("workspaceId")?.trim() ?? "";
    const requestId = parameters.get("requestId")?.trim() ?? "";
    if (
        [...parameters.keys()].some((key) => key !== "workspaceId" && key !== "requestId") ||
        parameters.getAll("workspaceId").length !== 1 ||
        parameters.getAll("requestId").length !== 1 ||
        !PLAYTEST_WORKSPACE_ID_PATTERN.test(workspaceId) ||
        !PLAYTEST_REQUEST_ID_PATTERN.test(requestId)
    ) {
        return jsonErrorResponse(
            400,
            "autodev_console_playtesting_invalid_request",
            "A canonical workspaceId and the original requestId are required."
        );
    }
    const config = readControlApiConfig();
    if (!config) {
        return jsonErrorResponse(503, "autodev_console_control_api_unavailable", "The server-side Control API credential is not configured.");
    }
    const input = { workspaceId, requestId } as Parameters<typeof lookupPlaytestingRequest>[0];
    const result = await lookupPlaytestingRequest(input, config);
    return controlApiReadResponse(result);
}
