/**
Local observation ingress routes for skill-read telemetry and native session lifecycle events.
Local enrollment credentials authorize observations only, never execution.
*/

import type { IncomingMessage, ServerResponse } from "node:http";

import { CHATGPT_OBSERVED_PROVIDER, isCodexNativeSessionClient } from "@simulatorlife/autodev-core";
import { readNativeCodexRootEvidence } from "@simulatorlife/autodev-data/diagnostics";
import { agentActivity, nativeTurnHeartbeat } from "@simulatorlife/autodev-runtime/agents";
import { isLoopbackAddress } from "@simulatorlife/autodev-runtime/router/auth";
import { recordRouterEvent } from "@simulatorlife/autodev-runtime/router/events";
import type { LiveFeedRecorder } from "@simulatorlife/autodev-runtime/router/live-feed";
import { getDefaultUsageTracker, safePrivacyWorkspace } from "@simulatorlife/autodev-runtime/router/usage";

import { resolveExternalWorkspaceGrant } from "../mcp/external-workspace-state.ts";
import { readCodexQuotaCredential } from "../providers/codex-auth.ts";
import { isExactBearerHeader, readExactAuthorizationHeader } from "../shared/bearer-credential.ts";
import { createChatgptConversationRoleStore } from "../shared/chatgpt-conversation-roles.ts";
import { readLocalAdmission } from "../shared/local-admission.ts";
import {
    NATIVE_SESSION_EVENT_LIMIT,
    NATIVE_SESSION_EVENTS_PATH,
    nativeCodexHookObservationSchema,
    nativeSessionIdentity,
    type NativeSessionObservation,
    nativeSessionObservationSchema
} from "../shared/native-session-observation.ts";
import {
    SKILL_READ_EVENT_LIMIT,
    SKILL_READ_EVENTS_PATH,
    SKILL_READ_SOURCE,
    type SkillReadObservation,
    skillReadObservationSchema
} from "../shared/skill-read-observation.ts";
import { workspaceTelemetryKey } from "../telemetry/otel-resource-context.ts";
import { errorBody, sendJson } from "./proxy.ts";
import { didRecordSkillReadTelemetry } from "./telemetry.ts";

export interface ObservationRouteDependencies {
    readonly codexHome: string;
    readonly readRequestBody: (request: IncomingMessage, response: ServerResponse, maxBytes: number) => Promise<string>;
    readonly recordLiveFeedEvent: (event: Parameters<LiveFeedRecorder["record"]>[0]) => void;
}

function sendRouterAuthFailure(response: ServerResponse): void {
    sendJson(
        response,
        401,
        errorBody("Router authentication is required.", "router_authentication_error", {
            code: "router_authentication_error",
            retryable: false
        }),
        { "www-authenticate": "Bearer" }
    );
}

/**
Whether a loopback request carries the local enrollment credential, which
authorizes observations only, not execution.
*/
function isLocalObservationAuthorized(request: IncomingMessage, codexHome: string): boolean {
    if (!isLoopbackAddress(request.socket.remoteAddress)) return false;
    const authorization = readExactAuthorizationHeader(request, { headerPolicy: "raw-headers-only" });
    if (authorization === null) return false;
    const admission = readLocalAdmission(codexHome);
    return admission !== null && isExactBearerHeader(authorization, admission.key);
}

async function handleSkillReadObservation(
    request: IncomingMessage,
    response: ServerResponse,
    dependencies: ObservationRouteDependencies
): Promise<void> {
    if (!isLocalObservationAuthorized(request, dependencies.codexHome)) {
        sendRouterAuthFailure(response);
        return;
    }
    let observed: SkillReadObservation;
    try {
        if (request.headers["content-encoding"]) throw new Error("Encoded observations are not supported");
        const rawBody = await dependencies.readRequestBody(request, response, SKILL_READ_EVENT_LIMIT);
        observed = skillReadObservationSchema.parse(JSON.parse(rawBody));
    } catch {
        sendJson(response, 400, errorBody("Invalid skill read observation", "invalid_request_error"));
        return;
    }
    const accepted = getDefaultUsageTracker().recordSkillRead(observed);
    if (accepted) {
        didRecordSkillReadTelemetry({
            skill: observed.skill,
            outcome: observed.outcome,
            sessionId: observed.sessionId,
            role: observed.role,
            workspace: observed.workspace && safePrivacyWorkspace(observed.workspace)
        });
        dependencies.recordLiveFeedEvent({
            category: "skills",
            type: observed.outcome === "error" ? "skill_read_failed" : "skill_used",
            summary: `${observed.outcome === "error" ? "skill_read_failed" : "skill_used"}: ${observed.skill}`,
            timestamp: null,
            requestId: null,
            provider: observed.provider,
            model: observed.model,
            role: observed.role,
            workspace: observed.workspace,
            phase: null,
            outcome: null,
            status: null,
            failureClass: null,
            durationMs: null,
            name: observed.skill,
            server: null,
            source: SKILL_READ_SOURCE,
            tool: null,
            skill: observed.skill,
            hook: null,
            handlerType: null
        });
    }
    sendJson(response, 200, { accepted });
}

/**
The managed session a ChatGPT conversation is executing for, or null for a
conversation the user opened. A managed conversation reaches the gateway like
any other, and only its confirmed role binding tells them apart.
*/
function managedSubjectOf(observed: NativeSessionObservation, codexHome: string): string | null {
    if (observed.client !== "chatgpt") return null;
    try {
        return createChatgptConversationRoleStore(codexHome).bindingFor(observed.sessionId)?.delegation?.workerSession ?? null;
    } catch {
        // Unreadable bindings are missing evidence; the conversation still counts once.
        return null;
    }
}

interface ResolvedNativeObservation {
    readonly observed: NativeSessionObservation;
    /**
    The verified private rollout behind a Codex observation.
    */
    readonly rolloutPath?: string;
}

function resolveNativeObservation(raw: unknown, codexHome: string): ResolvedNativeObservation | null {
    const hook = nativeCodexHookObservationSchema.safeParse(raw);
    if (hook.success) {
        const { sessionId, transcriptPath, observedAt, event, turnId, workspace } = hook.data;
        // Only the Router's own quota account can establish the managed provider lane.
        const credential = readCodexQuotaCredential();
        const root = readNativeCodexRootEvidence({
            nativeRoot: codexHome,
            nativeThreadId: sessionId,
            rolloutPath: transcriptPath,
            expectedAccountId: credential?.accountId ?? null
        });
        if (root === null) return null;
        const observed = nativeSessionObservationSchema.parse({
            client: root.clientSurface,
            sessionId,
            event,
            observedAt,
            ...(turnId !== undefined && { turnId }),
            workspace,
            provider: root.provider,
            model: null
        });
        return { observed, rolloutPath: transcriptPath };
    }
    const existing = nativeSessionObservationSchema.safeParse(raw);
    // A local observation credential must not authorize a caller-asserted Codex provider or surface.
    return existing.success && !isCodexNativeSessionClient(existing.data.client) ? { observed: existing.data } : null;
}

async function handleNativeSessionObservation(
    request: IncomingMessage,
    response: ServerResponse,
    dependencies: ObservationRouteDependencies
): Promise<void> {
    if (!isLocalObservationAuthorized(request, dependencies.codexHome)) {
        sendRouterAuthFailure(response);
        return;
    }
    try {
        if (request.headers["content-encoding"]) {
            throw new Error("Encoded lifecycle payloads are not supported");
        }
        const rawBody = await dependencies.readRequestBody(request, response, NATIVE_SESSION_EVENT_LIMIT);
        const resolved = resolveNativeObservation(JSON.parse(rawBody) as unknown, dependencies.codexHome);
        if (resolved === null) throw new Error("Unverified native session observation");
        const { observed, rolloutPath } = resolved;
        if (observed.workspaceBinding) {
            // The local observation credential alone cannot turn delayed
            // telemetry from a retired binding into the session's current project.
            const admission = readLocalAdmission(dependencies.codexHome);
            const current =
                admission &&
                resolveExternalWorkspaceGrant(dependencies.codexHome, admission.secret, {
                    conversationKey: observed.sessionId,
                    role: observed.workspaceBinding.role
                });
            if (
                !current ||
                current.claims.session !== observed.workspaceBinding.session ||
                workspaceTelemetryKey(current.claims.workspace) !== observed.workspace
            ) {
                sendJson(response, 409, errorBody("Native workspace binding observation is no longer current", "invalid_request_error"));
                return;
            }
        }
        const sessionId = nativeSessionIdentity(observed)!;
        const activity = agentActivity.observeNativeSession(observed, managedSubjectOf(observed, dependencies.codexHome));
        if (!activity) {
            sendJson(response, 409, errorBody("Native session observation unavailable", "invalid_request_error"));
            return;
        }
        if (rolloutPath !== undefined) {
            if (observed.event === "prompt") nativeTurnHeartbeat.follow(sessionId, rolloutPath);
            else nativeTurnHeartbeat.release(sessionId);
        }
        recordRouterEvent({
            phase: "native_session",
            thread: sessionId,
            clientSurface: observed.client,
            origin: "native_session",
            ...(isCodexNativeSessionClient(observed.client) && { role: "orchestrator" }),
            provider: observed.client === "chatgpt" ? CHATGPT_OBSERVED_PROVIDER : observed.provider,
            model: observed.model,
            workspace: observed.workspace,
            ...(observed.workspaceBinding && { workspaceBindingObserved: true as const }),
            ...(observed.turnBoundary && { turnBoundary: observed.turnBoundary }),
            ...(observed.operationCategory && { operationCategory: observed.operationCategory }),
            outcome: observed.event
        });
        sendJson(response, 200, { accepted: true });
    } catch {
        sendJson(response, 400, errorBody("Invalid native session observation", "invalid_request_error"));
    }
}

export async function didHandleObservationRoute(
    pathname: string,
    request: IncomingMessage,
    response: ServerResponse,
    dependencies: ObservationRouteDependencies
): Promise<boolean> {
    if (request.method !== "POST") return false;
    if (pathname === NATIVE_SESSION_EVENTS_PATH) {
        await handleNativeSessionObservation(request, response, dependencies);
        return true;
    }
    if (pathname === SKILL_READ_EVENTS_PATH) {
        await handleSkillReadObservation(request, response, dependencies);
        return true;
    }
    return false;
}
