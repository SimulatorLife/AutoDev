/**
Server-only status read through the canonical Playtesting wait operation.
*/
import { PLAYTEST_RUN_ID_PATTERN, PLAYTEST_WORKSPACE_ID_PATTERN } from "@simulatorlife/autodev-core";
import { type NextRequest, NextResponse } from "next/server.js";

import { jsonErrorResponse } from "../../../../../src/lib/server/api-response.ts";
import { controlApiFailureCode, readControlApiConfig, waitForPlaytestingRun } from "../../../../../src/lib/server/control-api.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function failureStatus(result: Exclude<Awaited<ReturnType<typeof waitForPlaytestingRun>>, { kind: "ok" }>): number {
    if (result.kind === "http-error" || result.kind === "unauthorized") {
        return result.status;
    }
    return result.kind === "unreachable" ? 503 : 502;
}

export async function GET(request: NextRequest, context: { readonly params: Promise<{ readonly batchId: string }> }): Promise<NextResponse> {
    const { batchId } = await context.params;
    const parameters = request.nextUrl.searchParams;
    const workspaceId = parameters.get("workspaceId")?.trim() ?? "";
    if (
        !PLAYTEST_RUN_ID_PATTERN.test(batchId) ||
        parameters.keys().some((key) => key !== "workspaceId") ||
        parameters.getAll("workspaceId").length !== 1 ||
        !PLAYTEST_WORKSPACE_ID_PATTERN.test(workspaceId)
    ) {
        return jsonErrorResponse(
            400,
            "autodev_console_playtesting_invalid_status_query",
            "A valid batchId and single canonical workspaceId are required."
        );
    }
    const config = readControlApiConfig();
    if (!config) {
        return jsonErrorResponse(503, "autodev_console_control_api_unavailable", "The server-side Control API credential is not configured.");
    }
    const input = { workspaceId, batchId, waitMs: 0 } as Parameters<typeof waitForPlaytestingRun>[0];
    const result = await waitForPlaytestingRun(input, config);
    if (result.kind !== "ok") {
        return jsonErrorResponse(failureStatus(result), controlApiFailureCode(result), result.message);
    }
    return NextResponse.json({ kind: "ok", data: result.data }, { headers: { "cache-control": "no-store" } });
}
