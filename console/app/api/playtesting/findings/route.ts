import { type NextRequest, NextResponse } from "next/server.js";

import { jsonErrorResponse } from "../../../../src/lib/server/api-response.ts";
import { controlApiFailureCode, createPlaytestingFinding, readControlApiConfig } from "../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "../../../../src/lib/server/form-mutation.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 4 * 1024;
const ALLOWED_FIELDS = new Set(["workspaceId", "episodeId"]);

/**
Create the finding a reproduction episode supports. Runtime derives the
finding from the episode's own record and refuses an episode that did not
reproduce its symptom; this route only authorizes the operator's same-origin
request and forwards the episode it names.
*/
export async function POST(request: NextRequest): Promise<NextResponse> {
    if (!isSameOriginMutation(request)) {
        return jsonErrorResponse(403, "autodev_console_playtesting_same_origin_required", "Creating a finding requires a same-origin request.");
    }
    const form = await readStrictUrlEncodedFormBody(request, MAX_BODY_BYTES);
    if (form === null || form.keys().some((key) => !ALLOWED_FIELDS.has(key))) {
        return jsonErrorResponse(400, "autodev_console_playtesting_invalid_request", "The finding form is invalid.");
    }
    const workspaceIds = form.getAll("workspaceId");
    const episodeIds = form.getAll("episodeId");
    if (workspaceIds.length !== 1 || episodeIds.length !== 1) {
        return jsonErrorResponse(400, "autodev_console_playtesting_invalid_request", "The finding form is invalid.");
    }
    const config = readControlApiConfig();
    if (!config) {
        return jsonErrorResponse(503, "autodev_console_control_api_unavailable", "The server-side Control API credential is not configured.");
    }
    const result = await createPlaytestingFinding({ workspaceId: workspaceIds[0]!, episodeId: episodeIds[0]! }, config, { signal: request.signal });
    if (result.kind !== "ok") {
        return jsonErrorResponse(
            result.kind === "http-error" || result.kind === "unauthorized" ? result.status : result.kind === "unreachable" ? 503 : 502,
            controlApiFailureCode(result),
            result.message
        );
    }
    return NextResponse.json({ kind: "ok", data: result.data }, { headers: { "cache-control": "no-store" } });
}
