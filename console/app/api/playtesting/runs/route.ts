/**
Same-origin Playtesting batch boundary; the authenticated Runtime operation owns launch validation and execution.
*/
import { PLAYTESTS_MAX_ASSIGNMENT_MANIFEST_BYTES, PLAYTEST_WORKSPACE_ID_PATTERN } from "@simulatorlife/autodev-core";
import { type NextRequest, NextResponse } from "next/server.js";

import { controlApiReadResponse, jsonErrorResponse } from "../../../../src/lib/server/api-response.ts";
import {
    controlApiFailureCode,
    fetchPlaytestingActiveRuns,
    readControlApiConfig,
    startPlaytestingRun
} from "../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "../../../../src/lib/server/form-mutation.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_LAUNCH_JSON_BYTES = PLAYTESTS_MAX_ASSIGNMENT_MANIFEST_BYTES;
const ALLOWED_FIELDS = new Set(["launchRequest"]);

export async function GET(request: NextRequest): Promise<NextResponse> {
    const parameters = request.nextUrl.searchParams;
    const workspaceId = parameters.get("workspaceId")?.trim() ?? "";
    if (
        [...parameters.keys()].some((key) => key !== "workspaceId") ||
        parameters.getAll("workspaceId").length !== 1 ||
        !PLAYTEST_WORKSPACE_ID_PATTERN.test(workspaceId)
    ) {
        return jsonErrorResponse(400, "autodev_console_playtesting_invalid_request", "A canonical workspaceId is required to read active runs.");
    }
    const config = readControlApiConfig();
    if (!config) {
        return jsonErrorResponse(503, "autodev_console_control_api_unavailable", "The server-side Control API credential is not configured.");
    }
    const result = await fetchPlaytestingActiveRuns(workspaceId, config);
    return controlApiReadResponse(result);
}

function failureStatus(result: Exclude<Awaited<ReturnType<typeof startPlaytestingRun>>, { kind: "ok" }>): number {
    if (result.kind === "http-error" || result.kind === "unauthorized") {
        return result.status;
    }
    return result.kind === "unreachable" ? 503 : 502;
}

export async function POST(request: NextRequest): Promise<NextResponse> {
    if (!isSameOriginMutation(request)) {
        return jsonErrorResponse(403, "autodev_console_playtesting_origin_refused", "Batch requests must come from the Console's same origin.");
    }
    const form = await readStrictUrlEncodedFormBody(request, MAX_BODY_BYTES);
    const launchValues = form?.getAll("launchRequest") ?? [];
    const rawLaunchRequest = launchValues.length === 1 ? launchValues[0] : undefined;
    if (!form || [...form.keys()].some((key) => !ALLOWED_FIELDS.has(key)) || rawLaunchRequest === undefined) {
        return jsonErrorResponse(400, "autodev_console_playtesting_invalid_request", "One bounded JSON launchRequest is required.");
    }
    if (Buffer.byteLength(rawLaunchRequest, "utf8") > MAX_LAUNCH_JSON_BYTES) {
        return jsonErrorResponse(400, "autodev_console_playtesting_invalid_request", "The launchRequest exceeds the Console request size bound.");
    }

    let launchRequest: unknown;
    try {
        launchRequest = JSON.parse(rawLaunchRequest);
    } catch {
        return jsonErrorResponse(400, "autodev_console_playtesting_invalid_request", "The launchRequest must contain valid JSON.");
    }

    const config = readControlApiConfig();
    if (!config) {
        return jsonErrorResponse(503, "autodev_console_control_api_unavailable", "The server-side Control API credential is not configured.");
    }
    const input = { launchRequest } as Parameters<typeof startPlaytestingRun>[0];
    const result = await startPlaytestingRun(input, config);
    if (result.kind !== "ok") {
        return jsonErrorResponse(failureStatus(result), controlApiFailureCode(result), result.message);
    }
    return NextResponse.json({ kind: "ok", data: result.data }, { status: 202, headers: { "cache-control": "no-store" } });
}
