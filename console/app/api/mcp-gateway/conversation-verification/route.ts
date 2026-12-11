import { type NextRequest, NextResponse } from "next/server.js";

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
    let body: unknown;
    try {
        body = await request.json();
    } catch {
        return jsonError(400, "autodev_console_invalid_body", "Expected a JSON request body.");
    }
    const conversationId =
        typeof body === "object" && body !== null && "conversationId" in body && typeof body.conversationId === "string" ? body.conversationId : null;
    if (conversationId === null) {
        return jsonError(400, "autodev_console_invalid_body", "A ChatGPT conversation ID is required.");
    }
    const config = readControlApiConfig();
    if (!config) {
        return jsonError(503, "autodev_control_api_not_configured", "The Control API credential is not configured.");
    }
    const result = await beginChatgptConversationVerification(conversationId, config);
    if (result.kind !== "ok") {
        const status = result.kind === "unauthorized" ? 502 : 503;
        const code = result.kind === "unreachable" ? "autodev_control_api_unreachable" : result.code;
        return jsonError(status, code, result.message);
    }
    if (result.data.mode !== "manual") {
        return jsonError(502, "autodev_control_api_invalid_verification_mode", "The Control API returned an unexpected browser submission result.");
    }
    return NextResponse.json(result.data, { status: 200, headers: { "cache-control": "no-store" } });
}
