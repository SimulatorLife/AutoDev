/**
Server-only Console GitHub workflow enablement mutation route.
The browser submits a bounded same-origin form; only this server route holds
the Control API credential and forwards the compare-and-swap PATCH to Runtime.
*/

import { githubWorkflowMutableStateSchema } from "@simulatorlife/autodev-core";
import type { NextRequest, NextResponse } from "next/server.js";

import { patchGithubWorkflowEnablement } from "../../../../../src/lib/server/control-api.ts";
import { handleGithubEnablementMutation } from "../../github-enablement.ts";

const WORKFLOW_ID_PATTERN = /^[a-zA-Z0-9._-]+\.ya?ml$/u;

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: NextRequest, context: { params: Promise<{ workflowId: string }> }): Promise<NextResponse> {
    const { workflowId } = await context.params;
    return handleGithubEnablementMutation(request, workflowId, {
        route: "/api/github/workflows/[workflowId]",
        kind: "workflow",
        resourcePrefix: "github/workflows",
        targetField: "workflowId",
        targetPattern: WORKFLOW_ID_PATTERN,
        parseGuard: (form) => {
            const expectedState = githubWorkflowMutableStateSchema.safeParse(form.get("expectedState"));
            return expectedState.success ? { expectedState: expectedState.data } : null;
        },
        execute: patchGithubWorkflowEnablement
    });
}
