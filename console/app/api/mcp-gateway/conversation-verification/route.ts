import { type NextRequest, NextResponse } from "next/server.js";

import { readBoundedJsonResponse } from "../../../../src/lib/bounded-response.ts";
import { beginChatgptConversationVerification, readControlApiConfig } from "../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation } from "../../../../src/lib/server/form-mutation.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function jsonError(status: number, code: string, message: string): NextResponse {
    return NextResponse.json({ error: { code, message } }, { status, headers: { "cache-control": "no-store" } });
}

export async function POST(request: NextRequest): Promise<NextResponse> {
    if (!isSameOriginMutation(request)) {
        return jsonError(403, "autodev_console_origin_rejected", "Cross-origin requests are not permitted.");
    }
    const bodyRead = await readBoundedJsonResponse(request, {
        maxBytes: 4096,
        timeoutMs: 5000,
        signal: request.signal,
        label: "Verification request"
    });
    if (bodyRead.kind !== "ok")
        return jsonError(bodyRead.kind === "oversized" ? 413 : 400, "autodev_console_invalid_body", "Expected a bounded JSON request body.");
    const body = bodyRead.data;
    const conversationId =
        typeof body === "object" && body !== null && "conversationId" in body && typeof body.conversationId === "string" ? body.conversationId : null;
    if (conversationId === null) {
        return jsonError(400, "autodev_console_invalid_body", "A ChatGPT conversation ID is required.");
    }
    const submit = typeof body === "object" && body !== null && "submit" in body ? body.submit : false;
    if (typeof submit !== "boolean") return jsonError(400, "autodev_console_invalid_body", "Browser submission must be explicitly true or false.");
    const config = readControlApiConfig();
    if (!config) {
        return jsonError(503, "autodev_control_api_not_configured", "The Control API credential is not configured.");
    }
    const result = await beginChatgptConversationVerification(conversationId, config, { submit });
    if (result.kind !== "ok") {
        const status = result.kind === "unauthorized" ? 502 : 503;
        const code = result.kind === "unreachable" ? "autodev_control_api_unreachable" : result.code;
        return jsonError(status, code, result.message);
    }
    if (result.data.mode !== (submit ? "explicit_tab" : "manual")) {
        return jsonError(502, "autodev_control_api_invalid_verification_mode", "The Control API returned an unexpected browser submission result.");
    }
    return NextResponse.json(result.data, { status: 200, headers: { "cache-control": "no-store" } });
}
