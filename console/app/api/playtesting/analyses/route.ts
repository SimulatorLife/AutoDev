import { type NextRequest, NextResponse } from "next/server.js";

import { controlApiReadResponse, jsonErrorResponse } from "../../../../src/lib/server/api-response.ts";
import {
    controlApiFailureCode,
    dispatchPlaytestingAnalysis,
    fetchPlaytestingAnalystRuns,
    type PlaytestingAnalysisDispatchInput,
    readControlApiConfig
} from "../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "../../../../src/lib/server/form-mutation.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 64 * 1024;
const ALLOWED_FIELDS = new Set(["workspaceId", "episodeIds", "requireFindings"]);

/**
Request analysis over an explicit selection of sessions. Runtime owns
eligibility, the critique cap and which sessions produced no packet; this
route only authorizes the operator's same-origin request and forwards it.
*/
export async function POST(request: NextRequest): Promise<NextResponse> {
    if (!isSameOriginMutation(request)) {
        return jsonErrorResponse(403, "autodev_console_playtesting_same_origin_required", "Playtesting analysis requires a same-origin request.");
    }
    const form = await readStrictUrlEncodedFormBody(request, MAX_BODY_BYTES);
    if (form === null || form.keys().some((key) => !ALLOWED_FIELDS.has(key))) {
        return jsonErrorResponse(400, "autodev_console_playtesting_invalid_request", "The playtesting analysis form is invalid.");
    }

    const workspaceIds = form.getAll("workspaceId");
    const selections = form.getAll("episodeIds");
    const findingsFlags = form.getAll("requireFindings");
    if (workspaceIds.length !== 1 || selections.length !== 1 || findingsFlags.length > 1) {
        return jsonErrorResponse(400, "autodev_console_playtesting_invalid_request", "The playtesting analysis form is invalid.");
    }
    let episodeIds: readonly string[];
    try {
        const parsed: unknown = JSON.parse(selections[0]!);
        if (!Array.isArray(parsed) || !parsed.every((id) => typeof id === "string")) {
            return jsonErrorResponse(400, "autodev_console_playtesting_invalid_request", "The session selection is malformed.");
        }
        episodeIds = parsed;
    } catch {
        return jsonErrorResponse(400, "autodev_console_playtesting_invalid_request", "The session selection is malformed.");
    }

    const rawRequireFindings = findingsFlags[0];
    if (rawRequireFindings !== undefined && rawRequireFindings !== "true" && rawRequireFindings !== "false") {
        return jsonErrorResponse(400, "autodev_console_playtesting_invalid_request", "The findings request flag is malformed.");
    }
    const operationInput: PlaytestingAnalysisDispatchInput = {
        workspaceId: workspaceIds[0]!,
        episodeIds: [...episodeIds],
        ...(rawRequireFindings !== undefined && { requireFindings: rawRequireFindings === "true" })
    };
    const config = readControlApiConfig();
    if (!config) {
        return jsonErrorResponse(503, "autodev_console_control_api_unavailable", "The server-side Control API credential is not configured.");
    }
    const result = await dispatchPlaytestingAnalysis(operationInput, config, { signal: request.signal });
    if (result.kind !== "ok") {
        return jsonErrorResponse(
            result.kind === "http-error" || result.kind === "unauthorized" ? result.status : result.kind === "unreachable" ? 503 : 502,
            controlApiFailureCode(result),
            result.message
        );
    }
    return NextResponse.json(
        { kind: "ok", data: result.data },
        {
            status: result.data.analysis === null ? 200 : 202,
            headers: { "cache-control": "no-store" }
        }
    );
}

/**
Workspace-scoped status for the Runtime-owned analyst task list.
*/
export async function GET(request: NextRequest): Promise<NextResponse> {
    const values = request.nextUrl.searchParams.getAll("workspaceId");
    const workspaceId = values[0] ?? "";
    if (values.length !== 1 || request.nextUrl.searchParams.keys().some((key) => key !== "workspaceId")) {
        return jsonErrorResponse(
            400,
            "autodev_console_playtesting_invalid_request",
            "A canonical workspaceId is required to read analyst review status."
        );
    }
    const config = readControlApiConfig();
    if (!config) {
        return jsonErrorResponse(503, "autodev_console_control_api_unavailable", "The server-side Control API credential is not configured.");
    }
    const result = await fetchPlaytestingAnalystRuns(workspaceId, config, { signal: request.signal });
    return controlApiReadResponse(result);
}
