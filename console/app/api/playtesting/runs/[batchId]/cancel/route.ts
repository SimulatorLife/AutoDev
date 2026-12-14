/**
Same-origin cancellation boundary for an active Playtesting run.
*/
import { PLAYTEST_RUN_ID_PATTERN, PLAYTEST_WORKSPACE_ID_PATTERN } from "@simulatorlife/autodev-core";
import { type NextRequest, NextResponse } from "next/server.js";

import { jsonErrorResponse } from "../../../../../../src/lib/server/api-response.ts";
import { controlApiFailureCode, cancelPlaytestingRun, readControlApiConfig } from "../../../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "../../../../../../src/lib/server/form-mutation.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 1024;

function failureStatus(result: Exclude<Awaited<ReturnType<typeof cancelPlaytestingRun>>, { kind: "ok" }>): number {
    if (result.kind === "http-error" || result.kind === "unauthorized") {
        return result.status;
    }
    return result.kind === "unreachable" ? 503 : 502;
}

export async function POST(request: NextRequest, context: { readonly params: Promise<{ readonly batchId: string }> }): Promise<NextResponse> {
    if (!isSameOriginMutation(request)) {
        return jsonErrorResponse(
            403,
            "autodev_console_playtesting_origin_refused",
            "Cancellation requests must come from the Console's same origin."
        );
    }
    const { batchId } = await context.params;
    const form = await readStrictUrlEncodedFormBody(request, MAX_BODY_BYTES);
    if (
        !form ||
        !PLAYTEST_RUN_ID_PATTERN.test(batchId) ||
        [...form.keys()].some((key) => key !== "workspaceId") ||
        form.getAll("workspaceId").length !== 1
    ) {
        return jsonErrorResponse(400, "autodev_console_playtesting_invalid_cancel_request", "A valid batchId and single workspaceId are required.");
    }
    const workspaceId = form.get("workspaceId")!.trim();
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(workspaceId)) {
        return jsonErrorResponse(400, "autodev_console_playtesting_invalid_cancel_request", "A canonical workspaceId is required.");
    }
    const config = readControlApiConfig();
    if (!config) {
        return jsonErrorResponse(503, "autodev_console_control_api_unavailable", "The server-side Control API credential is not configured.");
    }
    const input = { workspaceId, batchId } as Parameters<typeof cancelPlaytestingRun>[0];
    const result = await cancelPlaytestingRun(input, config);
    if (result.kind !== "ok") {
        return jsonErrorResponse(failureStatus(result), controlApiFailureCode(result), result.message);
    }
    return NextResponse.json({ kind: "ok", data: result.data }, { status: 202, headers: { "cache-control": "no-store" } });
}
