/*
HTTP endpoints for ACP / `xacpx` session orchestration on the AutoDev Router.

Routes:
- `GET  /v1/acp/sessions`
- `POST /v1/acp/sessions`
- `POST /v1/acp/sessions/:sessionId/prompt`
- `POST /v1/acp/sessions/:sessionId/cancel`
- `DELETE /v1/acp/sessions/:sessionId`
*/

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import path from "node:path";

import type { Span } from "@opentelemetry/api";
import { isRecord, type ProviderRoutingIntent, providerRoutingIntentSchema } from "@simulatorlife/autodev-core";
import { recordRouterEvent } from "@simulatorlife/autodev-runtime/router/events";
import { errorMessage } from "@simulatorlife/autodev-runtime/shared/error-message";
import {
    type PlanSessionRequest,
    XacpxSessionManager,
    type XacpxTurnEvent,
    type XacpxTurnEventSink
} from "@simulatorlife/autodev-runtime/xacpx/manager";
import { z } from "zod";

import { requestClientSurface, requestClientVersion } from "../router/client-surface.ts";
import { ROUTER_INSTANCE_ID } from "../router/proxy.ts";
import {
    endAttemptSpan,
    endLogicalRequestSpan,
    observeRouterWorkspaceGitCommits,
    recordAttemptFirstOutput,
    recordContextCompaction,
    recordProviderToolActivity,
    startAttemptSpan,
    startLogicalRequestSpan
} from "../router/telemetry.ts";
import { ACP_CREATE_NOT_ADMITTED, ACP_CREATE_OUTCOME_HEADER, ACP_SESSION_ID_HEADER, ACP_SETTLEMENT_HEADER } from "../shared/acp-http-affinity.ts";
import { authorizeControlApiRequest } from "../shared/control-api-authorization.ts";
import { readHttpRequestBody } from "../shared/http-request-body.ts";
import { workspaceTelemetryKey } from "../telemetry/otel-resource-context.ts";
import { AcpPinLedgerPublisher, acpPinsFile } from "./pin-ledger.ts";

const MAX_BODY_BYTES = 1_048_576;
const METHOD_NOT_ALLOWED_ERROR = "Method not allowed";
const ACP_SESSION_PROMPT_ROUTE = /^\/v1\/acp\/sessions\/([^/]+)\/prompt$/u;
const ACP_SESSION_CANCEL_ROUTE = /^\/v1\/acp\/sessions\/([^/]+)\/cancel$/u;
const ACP_SESSION_ITEM_ROUTE = /^\/v1\/acp\/sessions\/([^/]+)$/u;

// The exact root route is a new-session owner intent, not a delegated RPC.
// No caller-supplied parent, role override, or unrecognized input can be
// smuggled into this more explicit contract.
const rootRoutingIntentRequestSchema = z
    .strictObject({
        role: z.literal("orchestrator"),
        cwd: z.string().trim().min(1),
        promptOrTask: z.string().min(1).optional(),
        prompt: z.string().min(1).optional(),
        systemPrompt: z.string().optional(),
        repository: z.string().trim().min(1).optional(),
        rootRoutingIntent: providerRoutingIntentSchema
    })
    .refine((body) => (body.promptOrTask !== undefined) !== (body.prompt !== undefined));

function readRootRoutingIntent(
    request: IncomingMessage,
    response: ServerResponse,
    body: Record<string, unknown>
): ProviderRoutingIntent | false | null {
    if (Object.hasOwn(body, "routingConstraint")) {
        writeJson(response, 400, { error: "Delegated routing constraints are accepted only through XACPX child creation." });
        return false;
    }
    if (!Object.hasOwn(body, "rootRoutingIntent")) return null;
    const actor = authorizeControlApiRequest(request);
    if (!actor.authorized) {
        writeJson(response, actor.status, { error: actor.message, code: actor.code });
        return false;
    }
    if (actor.role !== "operator") {
        writeJson(response, 403, { error: "Root routing intent requires an authorized AutoDev operator." });
        return false;
    }
    const parsed = rootRoutingIntentRequestSchema.safeParse(body);
    if (!parsed.success) {
        writeJson(response, 400, {
            error: "Invalid root routing intent: supply a new root orchestrator request with an exact provider and optional model."
        });
        return false;
    }
    return parsed.data.rootRoutingIntent;
}

function writeJson(response: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
    const encoded = Buffer.from(JSON.stringify(body));
    response.writeHead(status, {
        "content-type": "application/json",
        "content-length": encoded.length,
        connection: "close",
        ...extraHeaders
    });
    response.end(encoded);
}

async function readJsonObject(request: IncomingMessage, response: ServerResponse): Promise<Record<string, unknown>> {
    const body = await readHttpRequestBody(request, response, { maxBytes: MAX_BODY_BYTES });
    const raw = body.toString("utf8").trim();
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
        throw new Error("Request body must be a JSON object.");
    }
    return parsed;
}

function optionalTrimmedField(body: Record<string, unknown>, key: string): string | undefined {
    const raw = body[key];
    return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

const settlements = { latest: 0 };

/**
Number an answer about a session, once what it reports has settled.
*/
function numberSettlement(response: ServerResponse): void {
    settlements.latest++;
    response.setHeader(ACP_SETTLEMENT_HEADER, String(settlements.latest));
}

async function handleSessionsCollection(request: IncomingMessage, response: ServerResponse, manager: XacpxSessionManager): Promise<void> {
    if (request.method === "GET") {
        writeJson(response, 200, { sessions: manager.listPinnedSessions() });
        return;
    }
    if (request.method !== "POST") {
        writeJson(response, 405, { error: METHOD_NOT_ALLOWED_ERROR });
        return;
    }
    const rawSessionId = request.headers[ACP_SESSION_ID_HEADER];
    const sessionId = (Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId)?.trim();
    // The receipt says this request created nothing. It is withdrawn once an
    // attempt holds or may hold capacity, before a provider is reached. It says
    // nothing about a session that another request made.
    if (sessionId) {
        response.setHeader(ACP_SESSION_ID_HEADER, sessionId);
        response.setHeader(ACP_CREATE_OUTCOME_HEADER, ACP_CREATE_NOT_ADMITTED);
    }
    try {
        const body = await readJsonObject(request, response);
        if (Object.hasOwn(body, "sessionId")) {
            writeJson(response, 400, {
                error: "Use the x-autodev-session-id header for a caller-assigned ACP session ID."
            });
            return;
        }
        const rootRoutingIntent = readRootRoutingIntent(request, response, body);
        if (rootRoutingIntent === false) return;
        if (rootRoutingIntent && sessionId && manager.getPinnedSession(sessionId)) {
            writeJson(response, 409, { error: "Root routing intent applies only to new root admissions; use the existing session's prompt route." });
            return;
        }
        const role = optionalTrimmedField(body, "role") ?? "";
        const cwd = optionalTrimmedField(body, "cwd") ?? "";
        const promptOrTask = typeof body.promptOrTask === "string" ? body.promptOrTask : typeof body.prompt === "string" ? body.prompt : "";
        if (!role || !cwd || !promptOrTask) {
            writeJson(response, 400, {
                error: "Fields `role`, `cwd`, and `promptOrTask` are required."
            });
            return;
        }
        const repository = optionalTrimmedField(body, "repository");
        const parentSessionId = optionalTrimmedField(body, "parentSessionId");
        // The client names itself, and the build it runs, in the request it
        // opens the session with.
        const clientSurface = requestClientSurface(request);

        const planRequest: PlanSessionRequest = {
            sessionId: sessionId || randomUUID(),
            role,
            cwd,
            systemPrompt: typeof body.systemPrompt === "string" ? body.systemPrompt : "",
            promptOrTask,
            clientSurface,
            clientVersion: requestClientVersion(request, clientSurface),
            ...(repository && { repository }),
            ...(parentSessionId && { parentSessionId }),
            ...(rootRoutingIntent && { rootRoutingIntent })
        };
        const result = await manager.executeTurn(planRequest, undefined, undefined, undefined, () => {
            response.removeHeader(ACP_CREATE_OUTCOME_HEADER);
            response.removeHeader(ACP_SESSION_ID_HEADER);
        });
        numberSettlement(response);
        writeJson(response, 200, result, {
            [ACP_SESSION_ID_HEADER]: result.session.sessionId
        });
    } catch (error) {
        numberSettlement(response);
        writeJson(response, 400, { error: errorMessage(error) });
    }
}

async function handleSessionPromptRoute(
    request: IncomingMessage,
    response: ServerResponse,
    sessionId: string,
    manager: XacpxSessionManager
): Promise<void> {
    if (request.method !== "POST") {
        writeJson(response, 405, { error: METHOD_NOT_ALLOWED_ERROR });
        return;
    }
    try {
        const body = await readJsonObject(request, response);
        const prompt = typeof body.prompt === "string" ? body.prompt : "";
        if (!prompt) {
            writeJson(response, 400, { error: "Field `prompt` is required." });
            return;
        }
        const result = await manager.promptSession(sessionId, prompt);
        writeJson(response, 200, result);
    } catch (error) {
        writeJson(response, 400, { error: errorMessage(error) });
    }
}

interface OpenTurnSpans {
    readonly logical: Span;
    readonly attempt: Span;
    readonly workspaceKey: string | null;
}

const openTurnSpans = new Map<string, OpenTurnSpans>();

/**
Open one logical request and its single provider attempt for a turn. A
pinned session serves a turn on exactly one provider/model, so the turn is
one logical request with one physical attempt.

The requested model is the model the routing policy allocated to the
session, and the producer knows it: the session is pinned to it, and the
attempt asks the provider for exactly that model. Leaving it off the
logical request left the model dimension empty everywhere it is read -- the
model filter offered no values and the requested-model breakdown counted
nothing -- while the same model was published on the attempt. The served
model stays a separate fact: it is what the provider reports back, and it is
not inferred from the request.
*/
function startTurnSpans(event: Extract<XacpxTurnEvent, { readonly type: "turn_started" }>, workspaceKey: string | null): void {
    const context = {
        role: event.role,
        workspace: workspaceKey ? { key: workspaceKey } : null,
        sessionId: event.sessionId
    };
    const logical = startLogicalRequestSpan({
        ...context,
        requestId: null,
        providerRole: event.role === "orchestrator" ? "orchestrator" : "subagent",
        subject: "turn",
        requestedModel: event.model
    });
    const attempt = startAttemptSpan({
        ...context,
        provider: event.provider,
        model: event.model,
        // The attempt asks the provider for exactly the model the session was
        // pinned to, so the requested model is the same fact on both spans.
        // It is published on the attempt as well because the dashboard's
        // "Requested model" filter is a span-scope filter: it has to be on
        // the attempt span to filter the attempt widgets.
        requestedModel: event.model,
        reasoningEffort: event.reasoningEffort,
        selection: "pinned",
        attemptNumber: 1,
        parent: logical
    });
    openTurnSpans.set(event.turnId, { logical, attempt, workspaceKey });
}

function endTurnSpans(event: Extract<XacpxTurnEvent, { readonly type: "turn_completed" | "turn_failed" }>): void {
    const open = openTurnSpans.get(event.turnId);
    if (!open) return;
    openTurnSpans.delete(event.turnId);
    if (event.type === "turn_completed") {
        endAttemptSpan(open.attempt, {
            status: "ok",
            finishReason: event.stopReason,
            usage: event.usage,
            phases: event.phases,
            // The served model is what the provider confirmed for the
            // session, which is not always the id the Router allocated. It
            // stays absent when the provider confirmed none.
            ...(event.servedModel !== null && { responseModel: event.servedModel })
        });
        endLogicalRequestSpan(open.logical, {
            status: "ok",
            provider: event.provider
        });
        return;
    }
    // The failure's own text stays out of telemetry; its kind is enough. An
    // executor that never started is a launch failure, kept apart from a
    // turn that failed while doing its work.
    const errorType = event.cancelled ? "cancelled" : event.started ? "turn_failed" : "failed_before_start";
    endAttemptSpan(open.attempt, {
        status: "error",
        errorType,
        usage: event.usage,
        phases: event.phases,
        ...(event.servedModel !== null && { responseModel: event.servedModel })
    });
    endLogicalRequestSpan(open.logical, {
        status: "error",
        errorMessage: errorType,
        provider: event.provider
    });
}

/**
Publish one context compaction the agent reported during a turn.

A compaction is the agent's own work on its own context, so it gets a span of
its own: counted as a routed request it would inflate the very total it
happened inside of. The span hangs under the turn's provider attempt, so the
compaction is where in the turn it happened.
*/
function publishCompactionSpan(event: Extract<XacpxTurnEvent, { readonly type: "turn_compaction" }>, workspaceKey: string | null): void {
    const open = openTurnSpans.get(event.turnId);
    recordContextCompaction({
        provider: event.provider,
        requestedModel: event.model,
        role: event.role,
        workspace: workspaceKey ? { key: workspaceKey } : null,
        sessionId: event.sessionId,
        compactionId: event.compaction.compactionId,
        status: event.compaction.status,
        startedAtMs: event.compaction.startedAtMs,
        endedAtMs: event.compaction.endedAtMs,
        summaryChars: event.compaction.summaryChars,
        parent: open?.attempt ?? null
    });
}

function recordTurnRouterEvent(
    event: Extract<XacpxTurnEvent, { readonly type: "turn_started" | "turn_completed" | "turn_failed" }>,
    workspaceKey: string | null
): void {
    const origin = event.parentSessionId ? "subagent" : event.role === "orchestrator" ? "orchestrator" : "direct";
    const shared = {
        requestId: event.turnId,
        thread: event.sessionId,
        activitySubject: event.sessionId,
        ...(event.clientSurface !== undefined && {
            clientSurface: event.clientSurface
        }),
        ...(event.clientVersion !== undefined && {
            clientVersion: event.clientVersion
        }),
        role: event.role,
        origin,
        provider: event.provider,
        model: event.model,
        workspace: { ...(workspaceKey && { key: workspaceKey }), cwd: event.cwd },
        ...(event.allocation !== undefined && { allocation: event.allocation })
    };
    if (event.type === "turn_started") {
        recordRouterEvent({
            ...shared,
            phase: "selected",
            selection: "pinned"
        });
        return;
    }
    if (event.type === "turn_completed") {
        recordRouterEvent({
            ...shared,
            phase: "result",
            outcome: "success",
            status: 200
        });
        return;
    }
    recordRouterEvent({
        ...shared,
        phase: "result",
        outcome: event.cancelled ? "client_aborted" : "failure",
        status: event.cancelled ? null : (event.status ?? null),
        failureClass: event.cancelled ? null : (event.failureClass ?? "cleanup_failure")
    });
}

/**
Every agent turn now runs here rather than through the Router's routed
`/responses` path, so this is where the Runtime observes it: one logical
request with one provider attempt per turn, router health/usage events, and
the turn's start and end as commit boundaries. Each observation uses the
registered workspace ID or repository remote when available, with a bounded
directory label only when neither source identifies it; a commit's actor is
read back from the commit, never from the session.
*/
export const XACPX_TURN_OBSERVATION: XacpxTurnEventSink = {
    emit(event) {
        const openTurn = openTurnSpans.get(event.turnId);
        if (event.type === "turn_tool_activity") {
            if (openTurn) recordProviderToolActivity(openTurn.attempt, event.activity);
            return;
        }
        if (event.type === "turn_first_output") {
            if (openTurn) recordAttemptFirstOutput(openTurn.attempt, event.elapsedMs);
            return;
        }
        const workspaceKey = openTurn ? openTurn.workspaceKey : workspaceTelemetryKey(event.cwd);
        if (event.type !== "turn_compaction") recordTurnRouterEvent(event, workspaceKey);
        if (event.type === "turn_started") startTurnSpans(event, workspaceKey);
        else if (event.type === "turn_compaction") publishCompactionSpan(event, workspaceKey);
        else endTurnSpans(event);
        void observeRouterWorkspaceGitCommits({
            workspaceKey,
            workspacePath: event.cwd,
            routerInstanceId: ROUTER_INSTANCE_ID
        });
    }
};

export const SHARED_XACPX_SESSION_MANAGER = new XacpxSessionManager({
    eventSink: XACPX_TURN_OBSERVATION,
    pinLedger: new AcpPinLedgerPublisher(() => {
        const codexHome = process.env.CODEX_HOME?.trim() || path.join(process.env.HOME?.trim() || homedir(), ".codex");
        return acpPinsFile(codexHome);
    })
});

export async function didHandleAcpRoute(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    manager: XacpxSessionManager = SHARED_XACPX_SESSION_MANAGER
): Promise<boolean> {
    if (pathname === "/v1/acp/sessions") {
        await handleSessionsCollection(request, response, manager);
        return true;
    }

    const promptMatch = ACP_SESSION_PROMPT_ROUTE.exec(pathname);
    if (promptMatch) {
        const sessionId = decodeURIComponent(promptMatch[1] ?? "");
        await handleSessionPromptRoute(request, response, sessionId, manager);
        return true;
    }

    const cancelMatch = ACP_SESSION_CANCEL_ROUTE.exec(pathname);
    if (cancelMatch) {
        if (request.method !== "POST") {
            writeJson(response, 405, { error: METHOD_NOT_ALLOWED_ERROR });
            return true;
        }
        const sessionId = decodeURIComponent(cancelMatch[1] ?? "");
        const cancelled = await manager.cancelSession(sessionId);
        writeJson(response, cancelled ? 200 : 404, { sessionId, cancelled });
        return true;
    }

    const sessionMatch = ACP_SESSION_ITEM_ROUTE.exec(pathname);
    if (!sessionMatch) return false;

    const sessionId = decodeURIComponent(sessionMatch[1] ?? "");
    if (request.method === "GET") {
        const session = manager.getPinnedSession(sessionId);
        if (!session) {
            writeJson(response, 404, { error: `Unknown session '${sessionId}'.` });
            return true;
        }
        writeJson(response, 200, { session });
        return true;
    }
    if (request.method === "DELETE") {
        const closed = await manager.closeSession(sessionId);
        numberSettlement(response);
        writeJson(
            response,
            closed ? 200 : 404,
            { sessionId, closed },
            {
                [ACP_SESSION_ID_HEADER]: sessionId,
                "x-autodev-session-ended": "1"
            }
        );
        return true;
    }
    writeJson(response, 405, { error: METHOD_NOT_ALLOWED_ERROR });
    return true;
}
