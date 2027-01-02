/**
Local observation ingress routes for skill-read telemetry and native session lifecycle events.
Local enrollment credentials authorize observations only, never execution.
*/

import type { IncomingMessage, ServerResponse } from "node:http";

import { CHATGPT_OBSERVED_PROVIDER, isCodexNativeSessionClient } from "@simulatorlife/autodev-core";
import { agentActivity } from "@simulatorlife/autodev-runtime/agents";
import { isLoopbackAddress } from "@simulatorlife/autodev-runtime/router/auth";
import { recordRouterEvent } from "@simulatorlife/autodev-runtime/router/events";
import type { LiveFeedRecorder } from "@simulatorlife/autodev-runtime/router/live-feed";
import { getDefaultUsageTracker, safePrivacyWorkspace } from "@simulatorlife/autodev-runtime/router/usage";

import { resolveExternalWorkspaceGrant } from "../mcp/external-workspace-state.ts";
import { isExactBearerHeader, readExactAuthorizationHeader } from "../shared/bearer-credential.ts";
import { createChatgptConversationRoleStore } from "../shared/chatgpt-conversation-roles.ts";
import { readLocalAdmission } from "../shared/local-admission.ts";
import {
    NATIVE_SESSION_EVENT_LIMIT,
    NATIVE_SESSION_EVENTS_PATH,
    type NativeCodexHookObservation,
    nativeCodexHookObservationSchema,
    nativeSessionIdentity,
    type NativeSessionObservation,
    nativeSessionObservationSchema,
    nativeSessionRole
} from "../shared/native-session-observation.ts";
import {
    SKILL_READ_EVENT_LIMIT,
    SKILL_READ_EVENTS_PATH,
    SKILL_READ_SOURCE,
    type SkillReadObservation,
    skillReadObservationSchema
} from "../shared/skill-read-observation.ts";
import { workspaceTelemetryKey } from "../telemetry/otel-resource-context.ts";
import { nativeCodexHeartbeat, type NativeCodexObservationResult, observeNativeCodexRoot } from "./native-codex-observation.ts";
import { errorBody, sendJson } from "./proxy.ts";
import { didRecordSkillReadTelemetry } from "./telemetry.ts";

export interface ObservationRouteDependencies {
    readonly codexHome: string;
    readonly readRequestBody: (request: IncomingMessage, response: ServerResponse, maxBytes: number) => Promise<string>;
    readonly recordLiveFeedEvent: (event: Parameters<LiveFeedRecorder["record"]>[0]) => void;
    readonly observeCodexRoot?: (hook: NativeCodexHookObservation) => Promise<NativeCodexObservationResult>;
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
The role of an observed session, and the managed session a ChatGPT conversation
is executing for (null for one the user opened). A managed conversation reaches
the gateway like any other, and only its confirmed role binding tells them apart.
*/
function assignmentOf(
    observed: NativeSessionObservation,
    codexHome: string
): { readonly role: string | null; readonly managedSubject: string | null } {
    if (observed.client !== "chatgpt") return { role: nativeSessionRole(observed), managedSubject: null };
    try {
        const binding = createChatgptConversationRoleStore(codexHome).bindingFor(observed.sessionId);
        return { role: binding?.role ?? nativeSessionRole(observed), managedSubject: binding?.delegation?.workerSession ?? null };
    } catch {
        // Unreadable bindings are missing evidence; the conversation still counts once.
        return { role: observed.workspaceBinding?.role ?? null, managedSubject: null };
    }
}

type NativeSessionResult =
    | NativeCodexObservationResult
    | { readonly outcome: "accepted"; readonly observed: NativeSessionObservation; readonly role: string | null }
    | { readonly outcome: "binding_changed" };

function observeOtherNativeSession(raw: unknown, codexHome: string): NativeSessionResult {
    const parsed = nativeSessionObservationSchema.safeParse(raw);
    // The local credential cannot assert a Codex provider or surface.
    if (!parsed.success || isCodexNativeSessionClient(parsed.data.client)) return { outcome: "invalid" };
    const observed = parsed.data;
    if (observed.workspaceBinding) {
        const admission = readLocalAdmission(codexHome);
        const current =
            admission &&
            resolveExternalWorkspaceGrant(codexHome, admission.secret, {
                conversationKey: observed.sessionId,
                role: observed.workspaceBinding.role
            });
        if (
            !current ||
            current.claims.session !== observed.workspaceBinding.session ||
            workspaceTelemetryKey(current.claims.workspace) !== observed.workspace
        )
            return { outcome: "binding_changed" };
    }
    const { role, managedSubject } = assignmentOf(observed, codexHome);
    return agentActivity.observeNativeSession(observed, managedSubject, role) ? { outcome: "accepted", observed, role } : { outcome: "rejected" };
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
        const raw: unknown = JSON.parse(rawBody);
        const codexHook = nativeCodexHookObservationSchema.safeParse(raw);
        const result = codexHook.success
            ? dependencies.observeCodexRoot
                ? await dependencies.observeCodexRoot(codexHook.data)
                : observeNativeCodexRoot(codexHook.data, dependencies.codexHome, { tracker: agentActivity, heartbeat: nativeCodexHeartbeat })
            : observeOtherNativeSession(raw, dependencies.codexHome);
        if (result.outcome === "invalid") throw new Error("Unverified native session observation");
        if (result.outcome === "rejected" || result.outcome === "binding_changed") {
            sendJson(
                response,
                409,
                errorBody(
                    result.outcome === "binding_changed"
                        ? "Native workspace binding observation is no longer current"
                        : "Native session observation unavailable",
                    "invalid_request_error"
                )
            );
            return;
        }
        const { observed } = result;
        const role = "role" in result ? result.role : nativeSessionRole(observed);
        const sessionId = nativeSessionIdentity(observed)!;
        recordRouterEvent({
            phase: "native_session",
            thread: sessionId,
            clientSurface: observed.client,
            origin: "native_session",
            ...(role && { role }),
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
