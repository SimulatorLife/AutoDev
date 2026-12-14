/**
Server-only Console Agent enablement mutation route. The browser submits a
bounded same-origin form; only this server route holds the Control API
credential and forwards the revision-checked Incur operation to Runtime.
*/

import type { NextRequest, NextResponse } from "next/server.js";

import { AGENTS_PATH, isAgentsReturnPath } from "../../../../src/lib/routes.ts";
import { updateAgentEnablement } from "../../../../src/lib/server/control-api.ts";
import { CONTROL_TARGET_SEGMENT_PATTERN, handleControlFormMutation, parseEnabled } from "../../../../src/lib/server/form-mutation.ts";

const ROUTE = "/api/agents/[role]";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function parseRevision(raw: string | null): string | null {
    return raw !== null && raw.length > 0 && raw.length <= 256 ? raw : null;
}

export function POST(request: NextRequest, context: { params: Promise<{ role: string }> }): Promise<NextResponse> {
    return handleControlFormMutation(request, context.params, {
        route: ROUTE,
        defaultReturnTo: AGENTS_PATH,
        isReturnPath: isAgentsReturnPath,
        resolveTarget: ({ role }) => (CONTROL_TARGET_SEGMENT_PATTERN.test(role) ? `agents/${role}` : null),
        parseForm: (form, { role }) => {
            const enabled = parseEnabled(form.get("enabled"));
            const expectedRevision = parseRevision(form.get("expectedRevision"));
            if (enabled === null || expectedRevision === null || form.get("role") !== role || form.size !== 4) {
                return { ok: false };
            }
            return { ok: true, payload: { role, enabled, expectedRevision } };
        },
        execute: updateAgentEnablement,
        // A stale revision is a conflict, and the operator's next move is different
        // from every other refusal: the enablement changed after this page was
        // read, so the answer is to reload and decide again rather than to send the
        // same write again. The generic notice would not say that, and would leave
        // the first operator retrying an identical request.
        refusalFor: (result) => (result.kind === "http-error" && result.status === 409 ? "conflicted" : undefined)
    });
}
