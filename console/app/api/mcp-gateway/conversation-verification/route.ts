import { parseChatgptConversationReference } from "@simulatorlife/autodev-core";
import { type NextRequest, NextResponse } from "next/server.js";

import { postChatgptConversationVerification, readControlApiConfig } from "../../../../src/lib/server/control-api.ts";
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
    const rawId =
        typeof body === "object" && body !== null && "conversationId" in body && typeof body.conversationId === "string" ? body.conversationId : "";
    const reference = parseChatgptConversationReference(rawId);
    if (reference?.kind !== "conversation" || reference.source !== "uuid") {
        return jsonError(400, "autodev_console_invalid_chatgpt_uuid", "A valid ChatGPT conversation UUID is required.");
    }
    const config = readControlApiConfig();
    if (!config) {
        return jsonError(503, "autodev_control_api_not_configured", "The Control API credential is not configured.");
    }
    const result = await postChatgptConversationVerification(reference.uuid, config);
    if (result.kind !== "ok") {
        const status = result.kind === "unauthorized" ? 502 : 503;
        const code = result.kind === "unreachable" ? "autodev_control_api_unreachable" : result.code;
        return jsonError(status, code, result.message);
    }
    const { verificationId, browserConversationId, expiresAt, prompt } = result.data;
    return NextResponse.json({ verificationId, browserConversationId, expiresAt, prompt }, { status: 200, headers: { "cache-control": "no-store" } });
}
