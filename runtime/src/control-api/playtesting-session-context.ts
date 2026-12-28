/**
Authenticated Playtesting session context carried across the local Control API boundary.
*/
import { createHash } from "node:crypto";

import type { ControlApiActor } from "@simulatorlife/autodev-core";
import { z } from "zod";

import { type PlaytestMcpSession, PlaytestSessionContextError } from "../playtesting/run-control.ts";
import { PLAYTEST_CONTROL_VIEWER_ROLE, PLAYTESTING_SESSION_ROLES } from "../playtesting/session-roles.ts";

export const PLAYTEST_PROCESS_SESSION_HEADER = "x-autodev-playtest-session";

const WORKSPACE_ID_PATTERN = /^[^/\\\s]+\/[^/\\\s]+$/u;
const BASE64URL_HEADER_PATTERN = /^[A-Za-z0-9_-]+$/u;
const processSessionSchema = z.strictObject({
    workspaceId: z.string().regex(WORKSPACE_ID_PATTERN),
    role: z.enum(PLAYTESTING_SESSION_ROLES),
    actor: z.string().regex(/^[A-Za-z0-9@._:-]{1,256}$/u),
    taskId: z
        .string()
        .regex(/^[A-Za-z0-9@._:-]{1,256}$/u)
        .optional(),
    runId: z
        .string()
        .regex(/^[A-Za-z0-9@._:-]{1,256}$/u)
        .optional()
});

/**
The session of an actor who called without one. Only a request authenticated
as an operator's own, and not relayed by the scoped service credential an
agent session runs under, carries the operator's authority to launch.
*/
function directActorSession(actor: Pick<ControlApiActor, "actor" | "role" | "playtestingService">, workspaceId: string): PlaytestMcpSession {
    const identity = createHash("sha256").update(actor.actor).digest("hex");
    return {
        workspaceId,
        role: actor.role === "operator" ? "operator" : PLAYTEST_CONTROL_VIEWER_ROLE,
        actor: "control-api:" + identity,
        ...(actor.role === "operator" && actor.playtestingService !== true && { operatorAuthenticated: true as const })
    };
}

export function resolvePlaytestingSessionContext(input: {
    readonly rawHeader: string | readonly string[] | null | undefined;
    readonly actor: Pick<ControlApiActor, "actor" | "role" | "playtestingService">;
    readonly workspaceId?: string;
    readonly requiresSessionHeader: boolean;
    readonly trustedSessionRole?: string;
}): PlaytestMcpSession {
    const { rawHeader, actor, workspaceId, requiresSessionHeader, trustedSessionRole } = input;
    if (rawHeader === undefined || rawHeader === null) {
        if (requiresSessionHeader) {
            throw new PlaytestSessionContextError(
                401,
                "autodev_control_playtesting_session_required",
                "The scoped Playtesting credential requires its bound Runtime session."
            );
        }
        if (!workspaceId) {
            throw new PlaytestSessionContextError(
                400,
                "autodev_control_playtesting_invalid_request",
                "A valid workspaceId is required for this Playtesting operation."
            );
        }
        return directActorSession(actor, workspaceId);
    }
    if (typeof rawHeader !== "string" || rawHeader.length === 0 || rawHeader.length > 2048 || !BASE64URL_HEADER_PATTERN.test(rawHeader)) {
        throw new PlaytestSessionContextError(
            400,
            "autodev_control_playtesting_invalid_session",
            "The trusted playtest session context is malformed."
        );
    }
    let parsedJson: unknown;
    try {
        const bytes = Buffer.from(rawHeader, "base64url");
        if (bytes.toString("base64url") !== rawHeader) throw new TypeError("non-canonical session");
        parsedJson = JSON.parse(bytes.toString("utf8"));
    } catch {
        throw new PlaytestSessionContextError(
            400,
            "autodev_control_playtesting_invalid_session",
            "The trusted playtest session context is malformed."
        );
    }
    const parsed = processSessionSchema.safeParse(parsedJson);
    if (!parsed.success) {
        throw new PlaytestSessionContextError(400, "autodev_control_playtesting_invalid_session", "The trusted playtest session context is invalid.");
    }
    const session = parsed.data;
    if (requiresSessionHeader && session.role !== trustedSessionRole) {
        throw new PlaytestSessionContextError(
            403,
            "autodev_control_playtesting_forbidden",
            "The Runtime session role does not match the scoped Playtesting credential."
        );
    }
    if (actor.role === "viewer" && session.actor !== actor.actor) {
        throw new PlaytestSessionContextError(
            403,
            "autodev_control_playtesting_forbidden",
            "The trusted playtest session actor does not match the authenticated Control API actor."
        );
    }
    const authorizedWorkspaceId = workspaceId ?? session.workspaceId;
    if (
        (session.workspaceId !== authorizedWorkspaceId &&
            session.role !== "root" &&
            session.role !== "orchestrator" &&
            session.role !== "operator") ||
        (actor.role === "viewer" && session.role !== PLAYTEST_CONTROL_VIEWER_ROLE)
    ) {
        throw new PlaytestSessionContextError(
            403,
            "autodev_control_playtesting_forbidden",
            "The trusted playtest session is not authorized for this workspace."
        );
    }
    return {
        workspaceId: session.workspaceId,
        role: session.role,
        actor: session.actor,
        ...(session.taskId !== undefined && { taskId: session.taskId }),
        ...(session.runId !== undefined && { runId: session.runId })
    };
}
