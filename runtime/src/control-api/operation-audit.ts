import { SpanStatusCode } from "@opentelemetry/api";

import { auditEnvelopesToHistory } from "@simulatorlife/autodev-data";

import { ROUTER_INSTANCE_ID } from "../router/proxy.ts";
import { routerTelemetryTracer } from "../router/telemetry.ts";
import { writeErrorLine } from "../shared/output.ts";

export type ControlApiRole = "viewer" | "operator";

export interface ControlApiMutationRecord {
    readonly actor: string | null;
    readonly actorVerified: boolean;
    readonly role: ControlApiRole | null;
    readonly action: string;
    readonly resource: string;
    readonly outcome: "ok" | "denied" | "error";
    readonly changes: Record<string, unknown> | null;
    readonly reason?: string;
    readonly desiredGeneration?: string | null;
    readonly observedGeneration?: string | null;
    readonly restartRequired?: boolean;
}

function recordMutationTelemetry(record: ControlApiMutationRecord): void {
    const attributes: Record<string, string | boolean> = {
        "autodev.control.action": record.action,
        "autodev.control.resource": record.resource.slice(0, 200),
        "autodev.control.outcome": record.outcome,
        "autodev.control.actor_verified": record.actorVerified
    };
    if (record.role) attributes["autodev.control.actor_role"] = record.role;
    if (record.reason) attributes["error.type"] = record.reason;
    try {
        const span = routerTelemetryTracer().startSpan("autodev.control.mutation", { attributes });
        span.setStatus(
            record.outcome === "ok"
                ? { code: SpanStatusCode.OK }
                : {
                      code: SpanStatusCode.ERROR,
                      message: "control mutation did not succeed"
                  }
        );
        span.end();
    } catch {
        // Telemetry failure must never change the outcome of a control operation.
    }
}

const OPERATION_HISTORY_BUFFER = 32;
const auditHistory: Record<string, unknown>[] = [];

function recordAuditEnvelope(event: Record<string, unknown>): void {
    auditHistory.unshift(event);
    if (auditHistory.length > OPERATION_HISTORY_BUFFER) auditHistory.length = OPERATION_HISTORY_BUFFER;
}

export function auditMutation(record: ControlApiMutationRecord): void {
    const event: Record<string, unknown> = {
        schema: "autodev-control-api-audit-v1",
        timestamp: new Date().toISOString(),
        routerInstanceId: ROUTER_INSTANCE_ID,
        actor: record.actor,
        actorVerified: record.actorVerified,
        actorRole: record.role,
        action: record.action,
        resource: record.resource.slice(0, 200),
        outcome: record.outcome,
        changes: record.changes,
        desiredGeneration: record.desiredGeneration ?? null,
        observedGeneration: record.observedGeneration ?? null,
        restartRequired: record.restartRequired === true
    };
    if (record.reason) event.reason = record.reason;
    writeErrorLine(JSON.stringify(event));
    recordAuditEnvelope(event);
    recordMutationTelemetry(record);
}

/**
Returns the bounded, newest-first audit history filtered by a resource prefix.
*/
export function getOperationHistory(resourceFilter?: string | null): readonly Record<string, unknown>[] {
    if (!resourceFilter) return [...auditHistory];
    const filter = resourceFilter.trim();
    if (!filter) return [...auditHistory];
    return auditHistory.filter((entry) => typeof entry.resource === "string" && entry.resource.startsWith(filter));
}

export function resetOperationHistoryForTests(): void {
    auditHistory.length = 0;
}

export function latestAuditEvidence(envelopes: readonly Record<string, unknown>[]): {
    readonly timestamp: string;
    readonly desiredGeneration: string | null;
    readonly observedGeneration: string | null;
    readonly restartRequired: boolean;
    readonly reason: string | null;
} | null {
    for (const envelope of envelopes) {
        if (typeof envelope.timestamp === "string" && typeof envelope.outcome === "string" && envelope.outcome !== "denied") {
            return {
                timestamp: envelope.timestamp,
                desiredGeneration: typeof envelope.desiredGeneration === "string" ? envelope.desiredGeneration : null,
                observedGeneration: typeof envelope.observedGeneration === "string" ? envelope.observedGeneration : null,
                restartRequired: envelope.restartRequired === true,
                reason: typeof envelope.reason === "string" ? envelope.reason : null
            };
        }
    }
    return null;
}

/**
The latest accepted audit evidence for a resource, reduced to reconciliation
fields. A missing entry remains unobserved rather than receiving a fabricated
last-apply timestamp.
*/
export function findLatestAuditFor(resourceFilter: string): {
    readonly timestamp: string;
    readonly desiredGeneration: string | null;
    readonly observedGeneration: string | null;
    readonly restartRequired: boolean;
    readonly reason: string | null;
} | null {
    return latestAuditEvidence(getOperationHistory(resourceFilter));
}

export function historyForResource(resource: string) {
    return auditEnvelopesToHistory(getOperationHistory(resource));
}
