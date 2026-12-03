import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { compareStrings } from "@simulatorlife/autodev-core";
import { AGENT_ACTIVITY_KINDS, AGENT_ACTIVITY_STATES, agentActivity } from "@simulatorlife/autodev-runtime/agents";
import { getDefaultConcurrencyManager } from "@simulatorlife/autodev-runtime/router/concurrency";
import { recordRouterEvent } from "@simulatorlife/autodev-runtime/router/events";
import { agentsStatus, resetRouterTelemetry } from "@simulatorlife/autodev-runtime/router/http";
import { loadRouterState } from "@simulatorlife/autodev-runtime/router/persistence";
import { getDefaultUsageTracker } from "@simulatorlife/autodev-runtime/router/usage";

type AgentActivityState = (typeof AGENT_ACTIVITY_STATES)[number];

const SUBAGENT_SLOT_KIND = "subagent_slot";

interface ContractOp {
    op: string;
    field?: string;
    expected?: unknown;
    key?: string;
    subject?: string;
    requestId?: string;
    kind?: string;
    provider?: string | null;
    model?: string | null;
    role?: string | null;
    origin?: string | null;
    workspace?: string | null;
    state?: AgentActivityState;
    sessionKey?: string;
    requestedModel?: string;
    sessionScope?: string;
    reason?: string;
}

interface ContractScenario {
    operations?: ContractOp[];
}

interface ContractFixture {
    schema: string;
    statusAgentsSchema: string;
    scenarios: Record<string, ContractScenario>;
}

const contract: ContractFixture = JSON.parse(readFileSync(new URL("fixtures/contracts/agent-reconciliation-contract.json", import.meta.url), "utf8"));

assert.equal(contract.schema, "autodev-agent-reconciliation-contract-v1", "agent reconciliation contract must match its schema tag");
assert.equal(contract.statusAgentsSchema, "autodev-agent-status-v1", "the projected status.agents schema tag is frozen");

const SCENARIOS = contract.scenarios;

function getPath(object: unknown, dotted: string): unknown {
    return dotted
        .split(".")
        .reduce<unknown>(
            (current, part) => (current !== null && typeof current === "object" ? (current as Record<string, unknown>)[part] : undefined),
            object
        );
}

function evalOps(name: string, operations: ContractOp[], context: { status: Record<string, unknown> }): void {
    for (const op of operations) {
        switch (op.op) {
            case "status_field": {
                const value = getPath(context.status, op.field!);
                assert.equal(value, op.expected, `${name}: ${op.field}`);
                break;
            }
            case "status_deep_equal": {
                const value = getPath(context.status, op.field!);
                assert.deepEqual(value, op.expected, `${name}: ${op.field}`);
                break;
            }
            case "status_no_key": {
                assert.equal(Object.hasOwn(context.status, op.key!), false, `${name}: ${op.key} must not appear on status.agents`);
                break;
            }
            case "status_shape": {
                const target = op.field ? getPath(context.status, op.field) : context.status;
                const keys = Object.keys((target as Record<string, unknown>) ?? {}).sort(compareStrings);
                assert.deepEqual(keys, [...(op.expected as string[])].sort(compareStrings), `${name}: shape${op.field ? ` of ${op.field}` : ""}`);
                break;
            }
            default: {
                throw new Error(`${name}: unknown op ${op.op}`);
            }
        }
    }
}

function runScenario(name: string, scenario: ContractScenario): void {
    let slotSequence = 0;
    getDefaultConcurrencyManager().resetConcurrencyTelemetry();
    agentActivity.reset();
    try {
        for (const op of scenario.operations ?? []) {
            switch (op.op) {
                case "beginAgent": {
                    agentActivity.beginRequest(op.subject!, {
                        requestId: op.requestId ?? op.subject,
                        kind: (op.kind ?? "session") as "session" | "bridge_subagent",
                        provider: op.provider ?? null,
                        model: op.model ?? null,
                        role: op.role ?? null,
                        origin: op.origin ?? null,
                        workspace: op.workspace ?? null
                    });
                    break;
                }
                case "applyLifecycle": {
                    agentActivity.applyLifecycleEvent(op.subject!, { state: op.state! });
                    break;
                }
                case "beginSlot": {
                    slotSequence += 1;
                    const subject = op.subject ?? `subagent_slot:${op.sessionKey}:${slotSequence}`;
                    agentActivity.beginRequest(subject, {
                        requestId: subject,
                        kind: SUBAGENT_SLOT_KIND as "session",
                        tag: op.sessionKey
                    });
                    break;
                }
                case "acquire": {
                    const denial = getDefaultConcurrencyManager().tryAcquireSubagentSlot(op.sessionKey!);
                    if (denial !== null && denial !== "max_concurrent_threads_per_session") {
                        throw new Error(`${name}: unexpected denial ${denial}`);
                    }
                    break;
                }
                case "release": {
                    getDefaultConcurrencyManager().releaseSubagentSlot(op.sessionKey!);
                    break;
                }
                case "recordDenial": {
                    getDefaultConcurrencyManager().recordConcurrencyDenial({
                        requestId: op.requestId,
                        role: op.role,
                        requestedModel: op.requestedModel,
                        sessionScope: op.sessionScope,
                        reason: op.reason ?? ""
                    });
                    break;
                }
                case "status_field":
                case "status_deep_equal":
                case "status_no_key":
                case "status_shape": {
                    const status = agentsStatus(Date.now());
                    evalOps(name, [op], { status });
                    break;
                }
                default: {
                    throw new Error(`${name}: unknown op ${op.op}`);
                }
            }
        }
        // Final trailing status assert against the schema and slot shape.
        const status = agentsStatus(Date.now());
        evalOps(
            name,
            [
                {
                    op: "status_field",
                    field: "schema",
                    expected: "autodev-agent-status-v1"
                }
            ],
            { status }
        );
        evalOps(
            name,
            [
                {
                    op: "status_field",
                    field: "reconciledWithConcurrency",
                    expected: true
                }
            ],
            { status }
        );
    } finally {
        getDefaultConcurrencyManager().resetConcurrencyTelemetry();
        agentActivity.reset();
    }
}

describe("agent reconciliation contract: constants and module surface", () => {
    test("status.agents schema tag is frozen", () => {
        assert.equal(contract.statusAgentsSchema, "autodev-agent-status-v1");
    });

    test("agentsStatus(at) exposes the frozen contract projection", () => {
        assert.equal(typeof agentsStatus, "function");
        const at = Date.now();
        const status = agentsStatus(at);
        assert.equal(status.schema, "autodev-agent-status-v1");
        assert.equal(typeof status.canonicalLiveCount, "number");
        assert.equal(typeof status.missingProvider, "number");
        assert.equal(typeof status.missingModel, "number");
        assert.equal(status.reconciledWithConcurrency, true);
        const slotVsAgent = status.slotVsAgent as Record<string, unknown>;
        assert.equal(slotVsAgent.agentLive, status.canonicalLiveCount);
    });

    test("agentsStatus(at) and getDefaultUsageTracker().projectLiveAgents(at) agree on the canonical live count", () => {
        const at = Date.now();
        const status = agentsStatus(at);
        const projection = getDefaultUsageTracker().projectLiveAgents(at);
        assert.equal(status.canonicalLiveCount, projection.canonicalTotal);
        assert.equal(status.missingProvider, projection.missingProvider);
        assert.equal(status.missingModel, projection.missingModel);
    });

    test("agentsStatus(at) and concurrencyStatus(at) share the same `at` for slot reconciliation", () => {
        const at = Date.now();
        const agents = agentsStatus(at);
        const concurrency = getDefaultConcurrencyManager().concurrencyStatus(at);
        const slotVsAgent = agents.slotVsAgent as Record<string, unknown>;
        assert.equal(slotVsAgent.admissionSlots, concurrency.activeSubagentThreads);
        assert.equal(slotVsAgent.activeAdmissionSessions, concurrency.activeSessions);
        assert.equal(slotVsAgent.processFallbackActiveThreads, concurrency.processFallbackActiveThreads);
    });

    test("AGENT_ACTIVITY_KINDS exposes only session and bridge_subagent", () => {
        assert.deepEqual([...AGENT_ACTIVITY_KINDS].sort(compareStrings), ["bridge_subagent", "session"]);
    });

    test("AGENT_ACTIVITY_STATES includes the eight documented tracker states", () => {
        assert.deepEqual([...AGENT_ACTIVITY_STATES].sort(compareStrings), [
            "active",
            "failed",
            "finished",
            "resumed",
            "stale",
            "subagent_wait",
            "tool_wait",
            "user_wait"
        ]);
    });

    test("status.agents.slotVsAgent.admissionSlots is sourced from the same tracker as concurrency.activeSubagentThreads", () => {
        agentActivity.reset();
        getDefaultConcurrencyManager().resetConcurrencyTelemetry();
        try {
            getDefaultConcurrencyManager().tryAcquireSubagentSlot("reconcile-slot-x");
            getDefaultConcurrencyManager().tryAcquireSubagentSlot("reconcile-slot-y");
            const status = agentsStatus(Date.now());
            assert.equal(status.canonicalLiveCount, 0);
            const slotVsAgent = status.slotVsAgent as Record<string, unknown>;
            assert.equal(slotVsAgent.admissionSlots, 2);
            assert.equal(slotVsAgent.activeAdmissionSessions, 2);
        } finally {
            getDefaultConcurrencyManager().resetConcurrencyTelemetry();
            agentActivity.reset();
        }
    });

    test("status.agents exposes concrete liveByProvider and liveByModel partitions", () => {
        agentActivity.reset();
        try {
            agentActivity.beginRequest("session:routed", {
                requestId: "req-routed",
                provider: "minimax",
                model: "MiniMax-M3",
                role: "worker",
                origin: "subagent",
                workspace: "AutoDev"
            });
            const status = agentsStatus(Date.now());
            assert.deepEqual(status.liveByProvider, { minimax: 1 });
            assert.deepEqual(status.liveByModel, { "minimax/MiniMax-M3": 1 });
            assert.equal(status.missingProvider, 0);
            assert.equal(status.missingModel, 0);
        } finally {
            agentActivity.reset();
        }
    });
});

describe("agent reconciliation contract: liveByRole / liveByOrigin / liveByWorkspace retain explicit unattributed residual", () => {
    test("role-less activity reconciles to the unattributed residual", () => {
        agentActivity.reset();
        try {
            agentActivity.beginRequest("session:routed-role", {
                requestId: "req-r",
                provider: "claude",
                model: "sonnet",
                role: "worker",
                origin: "subagent",
                workspace: "AutoDev"
            });
            agentActivity.beginRequest("session:roleless", {
                requestId: "req-rl",
                role: null,
                origin: "direct",
                workspace: "AutoDev"
            });
            const status = agentsStatus(Date.now());
            assert.deepEqual(status.liveByRole, { worker: 1, unattributed: 1 });
            assert.deepEqual(status.liveByOrigin, { subagent: 1, direct: 1 });
            assert.deepEqual(status.liveByWorkspace, { AutoDev: 2 });
            assert.equal(status.missingProvider, 1);
            assert.equal(status.missingModel, 1);
        } finally {
            agentActivity.reset();
        }
    });
});

describe("agent reconciliation contract: scenarios", () => {
    for (const [name, scenario] of Object.entries(SCENARIOS)) {
        test(name, () => {
            runScenario(name, scenario);
        });
    }
});

describe("agent reconciliation contract: router event -> usage projection keying", () => {
    test("a router event with no requestId is not keyed into the usage projection", () => {
        resetRouterTelemetry();
        try {
            recordRouterEvent({
                phase: "result",
                requestId: null,
                provider: "codex",
                model: "gpt-5.1-codex",
                role: "worker",
                outcome: "success"
            });
            const status = getDefaultUsageTracker().usageStatus();
            assert.equal(status.totals.attempts, 0);
            assert.equal(status.totals.successes, 0);
        } finally {
            resetRouterTelemetry();
        }
    });

    test("a router event with a requestId is keyed into the usage projection", () => {
        resetRouterTelemetry();
        try {
            recordRouterEvent({
                phase: "result",
                requestId: "contract-req-1",
                provider: "codex",
                model: "gpt-5.1-codex",
                role: "worker",
                outcome: "success"
            });
            const status = getDefaultUsageTracker().usageStatus();
            assert.equal(status.totals.successes, 1);
        } finally {
            resetRouterTelemetry();
        }
    });

    test("a null outcome is passed through to Usage without an explicit null value", () => {
        resetRouterTelemetry();
        try {
            // The router event records "result" without ever having invented or
            // coerced an outcome: recordUsageEvent is called with the "outcome"
            // key entirely omitted (never "outcome: null"), which is the
            // type-safe http.ts boundary fix under exactOptionalPropertyTypes.
            // Usage still buckets a non-"success" outcome as a failure; that
            // bucket math is Usage'"'"'s own contract, unchanged by this fix.
            assert.doesNotThrow(() => {
                recordRouterEvent({
                    phase: "result",
                    requestId: "contract-req-2",
                    provider: "codex",
                    model: "gpt-5.1-codex",
                    role: "worker",
                    outcome: null
                });
            });
            const status = getDefaultUsageTracker().usageStatus();
            assert.equal(status.totals.successes, 0);
            assert.equal(status.totals.failures, 1);
        } finally {
            resetRouterTelemetry();
        }
    });

    test("a validated workspace_id normalizes to the usage workspace key/cwd/workspace_id shape", () => {
        resetRouterTelemetry();
        try {
            recordRouterEvent({
                phase: "result",
                requestId: "contract-req-3",
                provider: "codex",
                model: "gpt-5.1-codex",
                role: "worker",
                outcome: "success",
                workspace: {
                    key: "AutoDev",
                    cwd: "/tmp/AutoDev",
                    workspace_id: "ws-contract-1"
                }
            });
            const status = getDefaultUsageTracker().usageStatus();
            assert.equal(Object.hasOwn(status.byWorkspace, "AutoDev"), true);
        } finally {
            resetRouterTelemetry();
        }
    });

    test("persisted-event replay keys usage by requestId and survives known fields without inventing an outcome", () => {
        resetRouterTelemetry();
        const temporaryFile = join(tmpdir(), `autodev-router-state-contract-${Date.now()}.json`);
        const persistedEvent = (requestId: string | null, overrides: Record<string, unknown> = {}) => ({
            schema: "autodev-router-event-v1",
            timestamp: new Date().toISOString(),
            routerInstanceId: "contract-replay",
            requestId,
            thread: null,
            phase: "result",
            role: "worker",
            origin: "subagent",
            requestedModel: "gpt-5.1-codex",
            provider: "codex",
            model: "gpt-5.1-codex",
            workspace: "AutoDev",
            cwd: "/tmp/AutoDev",
            outcome: "success",
            status: 200,
            failureClass: null,
            denialReason: null,
            spawnFailureReason: null,
            elapsedMs: 10,
            toolCalls: 2,
            errorName: null,
            errorCode: null,
            syscall: null,
            selection: null,
            normalizedItemIds: 0,
            droppedReasoningItems: 0,
            ...overrides
        });
        try {
            writeFileSync(
                temporaryFile,
                JSON.stringify({
                    schema: "autodev-router-persisted-state-v4",
                    updatedAt: new Date().toISOString(),
                    // Persisted events never carry the original raw
                    // RecordRouterEventInput, only the already-normalized
                    // RouterEvent fields (event.workspace/event.cwd); replay must not
                    // invent a workspace_id that was never observed.
                    recentEvents: [persistedEvent(null), persistedEvent("contract-restore-1")]
                }),
                "utf8"
            );
            loadRouterState(temporaryFile);
            const status = getDefaultUsageTracker().usageStatus();
            // Only the event carrying a requestId is keyed into Usage; the
            // null-requestId event is skipped rather than invented an identity.
            assert.equal(status.totals.successes, 1);
            assert.equal(Object.hasOwn(status.byWorkspace, "AutoDev"), true);
        } finally {
            rmSync(temporaryFile, { force: true });
            resetRouterTelemetry();
        }
    });

    test("persisted-event replay keeps the recorded origin of a roleless concrete request", () => {
        // A model picked directly on a child thread carries no role; only its
        // recorded origin says it was a subagent request. Replay must read that
        // origin rather than re-deriving "direct" from the missing role.
        resetRouterTelemetry();
        const temporaryFile = join(tmpdir(), `autodev-router-state-origin-${Date.now()}.json`);
        const event = (requestId: string, origin: string) => ({
            schema: "autodev-router-event-v1",
            timestamp: new Date().toISOString(),
            routerInstanceId: "contract-replay",
            requestId,
            thread: `${requestId}-thread`,
            phase: "result",
            role: null,
            origin,
            requestedModel: "sonnet",
            provider: "claude",
            model: "sonnet",
            workspace: "AutoDev",
            cwd: "/tmp/AutoDev",
            outcome: "success",
            status: 200,
            failureClass: null,
            denialReason: null,
            spawnFailureReason: null,
            elapsedMs: 10,
            toolCalls: 0,
            errorName: null,
            errorCode: null,
            syscall: null,
            selection: null,
            normalizedItemIds: 0,
            droppedReasoningItems: 0
        });
        try {
            writeFileSync(
                temporaryFile,
                JSON.stringify({
                    schema: "autodev-router-persisted-state-v4",
                    updatedAt: new Date().toISOString(),
                    recentEvents: [event("origin-child", "subagent"), event("origin-direct", "direct")]
                }),
                "utf8"
            );
            loadRouterState(temporaryFile);
            const status = getDefaultUsageTracker().usageStatus();
            assert.equal(status.byOrigin.subagent?.successes, 1);
            assert.equal(status.byOrigin.direct?.successes, 1);
            assert.equal(status.byRole.unattributed?.successes, 2);
        } finally {
            rmSync(temporaryFile, { force: true });
            resetRouterTelemetry();
        }
    });
});
