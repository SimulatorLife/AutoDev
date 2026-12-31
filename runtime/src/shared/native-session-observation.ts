/**
Content-free native host lifecycle observations. This contract does not
authorize a model request, tool, workspace or role.
*/
import { createHash } from "node:crypto";
import path from "node:path";

import {
    isAntigravitySessionClient,
    isChatgptConversationDigest,
    isCodexNativeSessionClient,
    isCodexNativeThreadId,
    NATIVE_SESSION_CLIENTS,
    NATIVE_SESSION_EVENTS,
    type NativeInvocationMarker,
    nativeInvocationMarkerSchema,
    type NativeOperationCategory,
    nativeOperationCategorySchema,
    safeAutoDevelopmentSessionId
} from "@simulatorlife/autodev-core";
import { z } from "zod";

import { resolveObservedProjectId } from "./observed-project-identity.ts";

export const NATIVE_SESSION_EVENTS_PATH = "/v1/agent-events/native-session";
export const NATIVE_SESSION_EVENT_LIMIT = 4096;

// Digest an authenticated ChatGPT platform identity, never a browser UUID.
export function chatgptConversationDigest(identity: string): string {
    return createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 24);
}

/**
A bounded label a hook may report: a model, role or provider name.
*/
export const OBSERVED_LABEL = /^[A-Za-z0-9_.:/-]{1,128}$/u;

/**
A bounded project or workspace key a source may report.
*/
export const OBSERVED_WORKSPACE = /^[A-Za-z0-9_. -]{1,128}$/u;

/**
A label the hook observed, or null when it is absent or not a bounded label.
*/
export function observedLabel(value: string | null): string | null {
    return value !== null && OBSERVED_LABEL.test(value) ? value : null;
}

/**
The physical project key of an absolute working directory, or null when its
project identity cannot be established safely.
*/
export function observedProjectId(cwd: string | null): string | null {
    if (cwd === null || !path.isAbsolute(cwd)) return null;
    const projectId = resolveObservedProjectId(cwd);
    return projectId !== null && OBSERVED_WORKSPACE.test(projectId) ? projectId : null;
}

const observedWorkspaceBindingSchema = z.strictObject({
    role: z.string().regex(/^[a-z0-9-]{1,64}$/u),
    session: z.string().refine((id) => safeAutoDevelopmentSessionId(id) === id)
});
export type ObservedWorkspaceBinding = z.infer<typeof observedWorkspaceBindingSchema>;

interface ClientObservationCombination {
    readonly client: (typeof NATIVE_SESSION_CLIENTS)[number];
    readonly sessionId: string;
    readonly event: (typeof NATIVE_SESSION_EVENTS)[number];
    readonly model: string | null;
    readonly provider: string | null;
    readonly workspaceBinding?: ObservedWorkspaceBinding | undefined;
    readonly turnBoundary?: NativeInvocationMarker | undefined;
    readonly operationCategory?: NativeOperationCategory | undefined;
    readonly hasHostAgent?: true | undefined;
    readonly observedAt?: number | undefined;
    readonly turnId?: string | undefined;
}

function isValidAntigravityObservation(event: ClientObservationCombination): boolean {
    if (event.workspaceBinding !== undefined) return false;
    if (event.event === "start" || event.event === "end") {
        return event.turnBoundary === undefined && event.operationCategory === undefined;
    }
    if (event.event === "prompt") {
        return event.operationCategory === undefined && (event.turnBoundary === undefined || event.turnBoundary === "invocation_start");
    }
    if (event.event === "stop") {
        return event.operationCategory === undefined && (event.turnBoundary === undefined || event.turnBoundary === "invocation_end");
    }
    return event.turnBoundary === undefined && event.operationCategory !== undefined;
}

const observedAtSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const codexThreadIdSchema = z.string().refine(isCodexNativeThreadId);
const codexTurnIdSchema = z.string().refine((id) => safeAutoDevelopmentSessionId(id) === id);

function isCodexLifecycleBoundary(event: { readonly event: string; readonly turnId?: string | undefined }): boolean {
    if (event.event === "prompt" || event.event === "stop")
        return typeof event.turnId === "string" && safeAutoDevelopmentSessionId(event.turnId) === event.turnId;
    return (event.event === "start" || event.event === "end") && event.turnId === undefined;
}

/**
Unverified hook receipt: the Router resolves client and provider from the actual private rollout.
*/
export const nativeCodexHookObservationSchema = z
    .strictObject({
        kind: z.literal("codex_root_hook"),
        sessionId: codexThreadIdSchema,
        event: z.enum(["start", "prompt", "stop", "end"]),
        transcriptPath: z.string().max(2048).refine(path.isAbsolute),
        observedAt: observedAtSchema,
        turnId: codexTurnIdSchema.optional(),
        workspace: z.string().regex(OBSERVED_WORKSPACE).nullable()
    })
    .refine(isCodexLifecycleBoundary);
export type NativeCodexHookObservation = z.infer<typeof nativeCodexHookObservationSchema>;

function isValidCodexObservation(event: ClientObservationCombination): boolean {
    return (
        isCodexLifecycleBoundary(event) &&
        event.observedAt !== undefined &&
        event.workspaceBinding === undefined &&
        event.turnBoundary === undefined &&
        event.operationCategory === undefined &&
        event.model === null &&
        (event.provider === "codex" || event.provider === null)
    );
}

function isValidClientObservationCombination(event: ClientObservationCombination): boolean {
    // Only a host's own hook reports an agent; Codex roots and the gateway's
    // ChatGPT observations are never one.
    if (event.hasHostAgent && (event.client === "chatgpt" || isCodexNativeSessionClient(event.client))) return false;
    if (isCodexNativeSessionClient(event.client)) return isValidCodexObservation(event);
    if (event.observedAt !== undefined || event.turnId !== undefined) return false;
    if (event.client === "chatgpt") {
        return (
            isChatgptConversationDigest(event.sessionId) &&
            (event.event === "tool_start" || event.event === "tool_stop") &&
            event.model === null &&
            event.provider === null &&
            event.turnBoundary === undefined &&
            event.operationCategory === undefined
        );
    }
    if (isAntigravitySessionClient(event.client)) {
        return isValidAntigravityObservation(event);
    }
    return (
        event.event !== "tool_start" &&
        event.event !== "tool_stop" &&
        event.workspaceBinding === undefined &&
        event.turnBoundary === undefined &&
        event.operationCategory === undefined
    );
}

export const nativeSessionObservationSchema = z
    .object({
        client: z.enum(NATIVE_SESSION_CLIENTS),
        sessionId: z.string().refine((id) => safeAutoDevelopmentSessionId(id) === id),
        event: z.enum(NATIVE_SESSION_EVENTS),
        model: z.string().regex(OBSERVED_LABEL).nullable(),
        /**
    The provider the host's own record says served the session, or null when
    it records none. Never inferred from the client or the model.
    */
        provider: z.string().regex(OBSERVED_LABEL).nullable(),
        workspace: z.string().regex(OBSERVED_WORKSPACE).nullable(),
        // Trusted gateway observation only, never forwarded into tool metadata or logs.
        workspaceBinding: observedWorkspaceBindingSchema.optional(),
        // Bounded content-free Antigravity invocation boundary and tool category metadata.
        turnBoundary: nativeInvocationMarkerSchema.optional(),
        operationCategory: nativeOperationCategorySchema.optional(),
        // The host ran this event for an agent it names, not for the user's own session.
        hasHostAgent: z.literal(true).optional(),
        observedAt: observedAtSchema.optional(),
        turnId: codexTurnIdSchema.optional()
    })
    .strict()
    .refine((event) => nativeSessionIdentity(event) !== null)
    .refine(isValidClientObservationCombination);

export type NativeSessionObservation = z.infer<typeof nativeSessionObservationSchema>;

/**
The AutoDev role of a session the user opened in a host: the role its
workspace binding was admitted under, or else Orchestrator. An event of an
agent the host names says nothing about the session's role. This labels a
session in reports; it grants no tool, workspace or model.
*/
export function nativeSessionRole(event: Pick<NativeSessionObservation, "workspaceBinding" | "hasHostAgent">): string | null {
    return event.workspaceBinding?.role ?? (event.hasHostAgent ? null : "orchestrator");
}

/**
Distinguish independent host-native identities from Runtime session IDs.
*/
export function nativeSessionIdentity(event: { readonly client: string; readonly sessionId: string }): string | null {
    if (isCodexNativeSessionClient(event.client)) return isCodexNativeThreadId(event.sessionId) ? event.sessionId : null;
    return safeAutoDevelopmentSessionId(`native:${event.client}:${event.sessionId}`);
}
