/**
Same-origin boundary for a Runtime-owned Playtesting comparison decision.
*/
import { PLAYTEST_WORKSPACE_ID_PATTERN } from "@simulatorlife/autodev-core";
import { type NextRequest, NextResponse } from "next/server.js";

import { jsonErrorResponse } from "../../../../../../src/lib/server/api-response.ts";
import {
    controlApiFailureCode,
    decidePlaytestingComparison,
    readControlApiConfig
} from "../../../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "../../../../../../src/lib/server/form-mutation.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 8192;

function failureStatus(result: Exclude<Awaited<ReturnType<typeof decidePlaytestingComparison>>, { kind: "ok" }>): number {
    if (result.kind === "http-error" || result.kind === "unauthorized") {
        return result.status;
    }
    return result.kind === "unreachable" ? 503 : 502;
}

export async function POST(request: NextRequest, context: { readonly params: Promise<{ readonly comparisonId: string }> }): Promise<NextResponse> {
    if (!isSameOriginMutation(request)) {
        return jsonErrorResponse(403, "autodev_console_playtesting_origin_refused", "Comparison decisions must come from the Console's same origin.");
    }
    const { comparisonId } = await context.params;
    const form = await readStrictUrlEncodedFormBody(request, MAX_BODY_BYTES);
    const requiredFields = ["workspaceId", "expectedVersion", "disposition", "reason"];
    if (
        !form ||
        [...form.keys()].some((key) => !requiredFields.includes(key)) ||
        requiredFields.some((key) => form.getAll(key).length !== 1)
    ) {
        return jsonErrorResponse(
            400,
            "autodev_console_playtesting_invalid_decision_request",
            "A comparison ID and one value for each typed decision field are required."
        );
    }
    const workspaceId = form.get("workspaceId")!.trim();
    const expectedVersion = Number(form.get("expectedVersion"));
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(workspaceId) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
        return jsonErrorResponse(
            400,
            "autodev_console_playtesting_invalid_decision_request",
            "The comparison decision revision is malformed."
        );
    }
    const input = {
        workspaceId,
        comparisonId,
        expectedVersion,
        disposition: form.get("disposition")!,
        reason: form.get("reason")!
    } as Parameters<typeof decidePlaytestingComparison>[0];
    const config = readControlApiConfig();
    if (!config) {
        return jsonErrorResponse(503, "autodev_console_control_api_unavailable", "The server-side Control API credential is not configured.");
    }
    const result = await decidePlaytestingComparison(input, config);
    if (result.kind !== "ok") {
        return jsonErrorResponse(failureStatus(result), controlApiFailureCode(result), result.message);
    }
    return NextResponse.json({ kind: "ok", data: result.data }, { headers: { "cache-control": "no-store" } });
}
