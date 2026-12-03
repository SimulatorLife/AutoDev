import { EXTERNAL_WORKSPACE_ADMISSION_CONTROL_PATH, type ExternalWorkspaceAdmissionMutation } from "@simulatorlife/autodev-core";
import type { NextRequest, NextResponse } from "next/server.js";

import { postControlApi, readControlApiConfig } from "../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "../../../../src/lib/server/form-mutation.ts";
import { redirectTo } from "../../../../src/lib/server/mutation-rejection.ts";

const EXPECTED_REVISION_PATTERN = /^[a-f0-9]{64}$/u;
const CONVERSATION_KEY_PATTERN = /^[0-9a-f]{24}$/u;
const ROLE_PATTERN = /^[a-z0-9-]+$/u;

function redirectExternal(result: string): NextResponse {
    return redirectTo("/mcps?external=" + result);
}

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: NextRequest): Promise<NextResponse> {
    if (!isSameOriginMutation(request)) return redirectExternal("failed");
    const form = await readStrictUrlEncodedFormBody(request, 32_768);
    if (
        !form ||
        form.getAll("action").length !== 1 ||
        form.getAll("expectedRevision").length !== 1 ||
        form.getAll("conversationKey").length !== 1 ||
        form.getAll("role").length !== 1
    ) {
        return redirectExternal("failed");
    }
    const action = form.get("action");
    const expectedRevision = form.get("expectedRevision") ?? "";
    const conversationKey = (form.get("conversationKey") ?? "").trim().toLowerCase();
    const role = (form.get("role") ?? "").trim().toLowerCase();
    if (!EXPECTED_REVISION_PATTERN.test(expectedRevision) || !CONVERSATION_KEY_PATTERN.test(conversationKey) || !ROLE_PATTERN.test(role)) {
        return redirectExternal("failed");
    }

    let mutation: ExternalWorkspaceAdmissionMutation;
    if (action === "revoke") {
        if (form.size !== 4) return redirectExternal("failed");
        mutation = { action: "revoke", expectedRevision, conversationKey, role };
    } else if (action === "admit") {
        const workspace = (form.get("workspace") ?? "").trim();
        const rebindValues = form.getAll("rebind");
        const allowedSize = rebindValues.length === 0 ? 5 : 6;
        if (!workspace || form.getAll("workspace").length !== 1 || rebindValues.length > 1 || form.size !== allowedSize) {
            return redirectExternal("failed");
        }
        const isRebind = rebindValues[0] === "1" || rebindValues[0] === "on";
        mutation = {
            action: "admit",
            expectedRevision,
            conversationKey,
            role,
            workspace,
            ...(isRebind && { rebind: true })
        };
    } else {
        return redirectExternal("failed");
    }

    const config = readControlApiConfig();
    if (!config) return redirectExternal("failed");
    const result = await postControlApi(EXTERNAL_WORKSPACE_ADMISSION_CONTROL_PATH, mutation, config, { timeoutMs: 30_000 });
    return redirectExternal(result.kind === "ok" ? "ok" : "failed");
}
