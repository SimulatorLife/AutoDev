import {
    externalWorkspaceAdmissionInputSchema,
    externalWorkspaceRevocationInputSchema,
    type ExternalWorkspaceAdmissionMutation
} from "@simulatorlife/autodev-core";
import type { NextRequest, NextResponse } from "next/server.js";

import { changeExternalWorkspaceAdmission, readControlApiConfig } from "../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "../../../../src/lib/server/form-mutation.ts";
import { redirectTo } from "../../../../src/lib/server/mutation-rejection.ts";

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

    let mutation: ExternalWorkspaceAdmissionMutation;
    if (action === "revoke") {
        if (form.size !== 4) return redirectExternal("failed");
        const parsed = externalWorkspaceRevocationInputSchema.safeParse({
            expectedRevision,
            conversationKey,
            role
        });
        if (!parsed.success) return redirectExternal("failed");
        mutation = { action: "revoke", ...parsed.data };
    } else if (action === "admit") {
        const workspace = (form.get("workspace") ?? "").trim();
        const rebindValues = form.getAll("rebind");
        const allowedSize = rebindValues.length === 0 ? 5 : 6;
        if (form.getAll("workspace").length !== 1 || rebindValues.length > 1 || form.size !== allowedSize) {
            return redirectExternal("failed");
        }
        const isRebind = rebindValues[0] === "1" || rebindValues[0] === "on";
        const parsed = externalWorkspaceAdmissionInputSchema.safeParse({
            expectedRevision,
            conversationKey,
            role,
            workspace,
            ...(isRebind && { rebind: true })
        });
        if (!parsed.success) return redirectExternal("failed");
        mutation = { action: "admit", ...parsed.data };
    } else {
        return redirectExternal("failed");
    }

    const config = readControlApiConfig();
    if (!config) return redirectExternal("failed");
    const result = await changeExternalWorkspaceAdmission(mutation, config, { timeoutMs: 30_000 });
    return redirectExternal(result.kind === "ok" ? "ok" : "failed");
}
