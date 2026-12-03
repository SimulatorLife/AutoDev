import { CHATGPT_GOALS_CONTROL_PATH, type ChatgptGoalOperatorMutation } from "@simulatorlife/autodev-core";
import type { NextRequest, NextResponse } from "next/server.js";

import { postControlApi, readControlApiConfig } from "../../../../src/lib/server/control-api.ts";
import { isSameOriginMutation, readStrictUrlEncodedFormBody } from "../../../../src/lib/server/form-mutation.ts";
import { redirectTo } from "../../../../src/lib/server/mutation-rejection.ts";

const SIMPLE_GOAL_ACTIONS = new Set(["pause", "resume", "cancel", "clear"]);
const RECORD_KEY_PATTERN = /^[0-9a-f]{64}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function redirectGoal(result: string): NextResponse {
    return redirectTo("/mcps?goal=" + result);
}

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: NextRequest): Promise<NextResponse> {
    if (!isSameOriginMutation(request)) return redirectGoal("failed");
    const form = await readStrictUrlEncodedFormBody(request, 32_768);
    if (!form || form.getAll("action").length !== 1 || form.getAll("recordKey").length !== 1 || form.getAll("expectedRevision").length !== 1) {
        return redirectGoal("failed");
    }
    const action = form.get("action");
    const recordKey = (form.get("recordKey") ?? "").trim().toLowerCase();
    const expectedRevision = Number(form.get("expectedRevision"));
    if (!RECORD_KEY_PATTERN.test(recordKey) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        return redirectGoal("failed");
    }

    let mutation: ChatgptGoalOperatorMutation;
    if (action && SIMPLE_GOAL_ACTIONS.has(action)) {
        const reason = form.get("reason")?.trim();
        if (action === "clear") {
            if (!reason || reason.length > 300 || form.size !== 4 || form.getAll("reason").length !== 1) return redirectGoal("failed");
        } else if (form.size !== 3) {
            return redirectGoal("failed");
        }
        mutation = {
            action: action as "pause" | "resume" | "cancel" | "clear",
            recordKey,
            expectedRevision,
            ...(reason && { reason })
        };
    } else if (action === "reconcile_ambiguous") {
        const dispatchId = (form.get("dispatchId") ?? "").trim();
        const outcome = form.get("outcome");
        if (
            form.size !== 5 ||
            form.getAll("dispatchId").length !== 1 ||
            form.getAll("outcome").length !== 1 ||
            !UUID_PATTERN.test(dispatchId) ||
            (outcome !== "acknowledged" && outcome !== "cancelled")
        ) {
            return redirectGoal("failed");
        }
        mutation = {
            action: "reconcile_ambiguous",
            recordKey,
            expectedRevision,
            dispatchId,
            outcome
        };
    } else {
        return redirectGoal("failed");
    }

    const config = readControlApiConfig();
    if (!config) return redirectGoal("failed");
    const result = await postControlApi(CHATGPT_GOALS_CONTROL_PATH, mutation, config, { timeoutMs: 30_000 });
    return redirectGoal(result.kind === "ok" ? "ok" : "failed");
}
