/**
Server-only Console AutoDev-managed job enablement mutation route.
The browser submits a bounded same-origin form; only this server route holds
the Control API credential and forwards the revision-checked PATCH to Runtime.
*/

import { CONTROL_API_REVISION_PATTERN } from "@simulatorlife/autodev-core";
import type { NextRequest, NextResponse } from "next/server.js";

import { patchGithubManagedJobEnablement } from "../../../../../src/lib/server/control-api.ts";
import { handleGithubEnablementMutation } from "../../github-enablement.ts";

const JOB_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/u;

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: NextRequest, context: { params: Promise<{ jobId: string }> }): Promise<NextResponse> {
    const { jobId } = await context.params;
    return handleGithubEnablementMutation(request, jobId, {
        route: "/api/github/jobs/[jobId]",
        kind: "job",
        resourcePrefix: "github/jobs",
        targetField: "jobId",
        targetPattern: JOB_ID_PATTERN,
        parseGuard: (form) => {
            const expectedRevision = form.get("expectedRevision");
            return expectedRevision !== null && CONTROL_API_REVISION_PATTERN.test(expectedRevision) ? { expectedRevision } : null;
        },
        execute: patchGithubManagedJobEnablement
    });
}
