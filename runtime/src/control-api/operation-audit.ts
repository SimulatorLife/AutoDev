import { SpanStatusCode } from "@opentelemetry/api";
import { buildReconciliationView } from "@simulatorlife/autodev-core";
import { auditEnvelopesToHistory } from "@simulatorlife/autodev-data";

import { ROUTER_INSTANCE_ID } from "../router/proxy.ts";
import { routerTelemetryTracer } from "../router/telemetry.ts";
import { writeErrorLine } from "../shared/output.ts";

export type ControlApiRole = "viewer" | "operator";

export interface ControlApiMutationRecord {
    readonly actor: string | null;
    readonly actorVerified: boolean;
    readonly role: ControlApiRole | null;
    readonly hostAdmin?: boolean;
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
    if (record.hostAdmin === true) attributes["autodev.control.actor_host_admin"] = true;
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
const auditRing: {
    entries: Array<Record<string, unknown> | undefined>;
    head: number;
    count: number;
} = {
    entries: [],
    head: 0,
    count: 0
};

function recordAuditEnvelope(event: Record<string, unknown>): void {
    if (auditRing.count < OPERATION_HISTORY_BUFFER) {
        let slot = auditRing.head + auditRing.count;
        if (slot >= OPERATION_HISTORY_BUFFER) slot -= OPERATION_HISTORY_BUFFER;
        auditRing.entries[slot] = event;
        auditRing.count += 1;
    } else {
        auditRing.entries[auditRing.head] = event;
        auditRing.head = auditRing.head + 1 < OPERATION_HISTORY_BUFFER ? auditRing.head + 1 : 0;
    }
}

export function auditMutation(record: ControlApiMutationRecord): void {
    const event: Record<string, unknown> = {
        schema: "autodev-control-api-audit-v1",
        timestamp: new Date().toISOString(),
        routerInstanceId: ROUTER_INSTANCE_ID,
        actor: record.actor,
        actorVerified: record.actorVerified,
        actorRole: record.role,
        hostAdmin: record.hostAdmin === true,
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
    if (auditRing.count === 0) return [];
    const trimmedFilter = resourceFilter?.trim() ?? "";
    const result: Record<string, unknown>[] = [];
    const firstCount = Math.min(auditRing.count, OPERATION_HISTORY_BUFFER - auditRing.head);
    const secondCount = auditRing.count - firstCount;
    for (let index = secondCount - 1; index >= 0; index -= 1) {
        const entry = auditRing.entries[index]!;
        if (!trimmedFilter || (typeof entry.resource === "string" && entry.resource.startsWith(trimmedFilter))) {
            result.push(entry);
        }
    }
    for (let index = auditRing.head + firstCount - 1; index >= auditRing.head; index -= 1) {
        const entry = auditRing.entries[index]!;
        if (!trimmedFilter || (typeof entry.resource === "string" && entry.resource.startsWith(trimmedFilter))) {
            result.push(entry);
        }
    }
    return result;
}

export function resetOperationHistoryForTests(): void {
    auditRing.entries.length = 0;
    auditRing.head = 0;
    auditRing.count = 0;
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

export interface OperatorMutationReconciliation {
    readonly desiredGeneration?: string | null;
    readonly observedGeneration?: string | null;
    readonly restartRequired?: boolean;
}

export interface OperatorMutationAuditOptions {
    readonly actor: string;
    readonly action: string;
    readonly resource: string;
    readonly outcome: ControlApiMutationRecord["outcome"];
    readonly changes?: Record<string, unknown> | null;
    readonly reason?: string;
    readonly reconciliation?: OperatorMutationReconciliation;
}

/**
Record one operator-initiated Control API mutation audit envelope.
*/
export function auditOperatorMutation(options: OperatorMutationAuditOptions): void {
    auditMutation({
        actor: options.actor,
        actorVerified: true,
        role: "operator",
        action: options.action,
        resource: options.resource,
        outcome: options.outcome,
        changes: options.changes ?? null,
        ...(options.reason !== undefined && { reason: options.reason }),
        ...options.reconciliation
    });
}

export interface AppliedMutationReconciliationAudit {
    readonly desiredGeneration: string | null;
    readonly observedGeneration: string | null;
    readonly restartRequired: false;
}

export interface AppliedMutationReconciliation {
    readonly audit: AppliedMutationReconciliationAudit;
    readonly view: ReturnType<typeof buildReconciliationView>;
}

/**
Build both the persisted audit generation fields and the Control API
reconciliation view for a freshly applied operator mutation.
*/
export function buildAppliedMutationReconciliation(
    resource: string,
    desiredGeneration: string | null,
    observedGeneration: string | null,
    history: ReturnType<typeof historyForResource> = historyForResource(resource)
): AppliedMutationReconciliation {
    const appliedAt = new Date().toISOString();
    const hasObservation = observedGeneration !== null;
    return {
        audit: {
            desiredGeneration,
            observedGeneration,
            restartRequired: false
        },
        view: buildReconciliationView({
            evidence: {
                desiredGeneration,
                observedGeneration,
                lastApplyAt: appliedAt,
                lastObservationAt: hasObservation ? appliedAt : null,
                lastError: null
            },
            history,
            hasObservation
        })
    };
}
