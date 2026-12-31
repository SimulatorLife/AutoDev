import type { ChatgptGoalsStatus, DelegatedTaskLookup } from "@simulatorlife/autodev-core";

export const FIXTURE_TASK_ID = "task-fc1d24ba-803";
export const FIXTURE_GOAL_ID = "00000000-0000-4000-8000-000000000010";
const FIXTURE_TASK_PARENT_SESSION = "local:orchestrator:01a0ba14-d54c-78f2-9367-3f80e9a8f75f";
const FIXTURE_TASK_WORKER_SESSION = "child-explorer-9f2c1ab3";
const FIXTURE_OBSERVED_AT = "2026-12-02T20:55:00.000Z";

export function fixtureTaskLookup(taskId: string | null): DelegatedTaskLookup {
    if (taskId !== FIXTURE_TASK_ID) return { status: "unresolved" };
    return {
        status: "resolved",
        task: {
            taskId,
            agent: "explorer",
            role: "explorer",
            status: "completed",
            coordinatorSession: FIXTURE_TASK_PARENT_SESSION,
            workerSession: FIXTURE_TASK_WORKER_SESSION,
            workspace: "AutoDev",
            groupId: null,
            goalId: null,
            admittedAt: "2026-12-03T12:00:00.000Z",
            createdAt: "2026-12-03T12:00:00.000Z",
            updatedAt: "2026-12-03T12:01:00.000Z",
            endedAt: "2026-12-03T12:01:00.000Z",
            durationMs: 60_000,
            sharedWorker: false,
            failureKind: null,
            events: [
                { seq: 1, at: "2026-12-03T12:00:00.000Z", type: "created", status: "running" },
                { seq: 2, at: "2026-12-03T12:01:00.000Z", type: "status_changed", status: "completed" }
            ]
        }
    };
}

export const GOALS_FIXTURE: ChatgptGoalsStatus = {
    schema: "autodev-chatgpt-goals-v1",
    observedAt: "2026-12-02T21:00:00.000Z",
    automaticContinuationTransport: "unqualified",
    userConfirmedContinuationTransport: "configured",
    userConfirmedContinuationRoles: ["orchestrator"],
    diagnosticProbes: [],
    browserTabs: [],
    goals: [
        {
            recordKey: "a".repeat(64),
            recordVersion: 2,
            orphaned: false,
            conversationKey: "0123456789abcdef01234567",
            role: "orchestrator",
            workspace: "/Users/operator/Projects/AutoDev",
            workspaceLabel: "AutoDev",
            revision: 3,
            id: FIXTURE_GOAL_ID,
            title: "Harden ChatGPT goal lifecycle",
            objective: "Preserve workspace ownership while verifying goal completion",
            description: "Implement verification and budgets",
            status: "open",
            acceptanceCriteria: ["Typecheck passes", "Unit tests pass"],
            userRequirements: ["Keep the operator view read-only"],
            remainingWork: ["Run full build"],
            progressPercent: 70,
            progressSummary: "Core logic updated",
            reportedEvidence: ["Edited chatgpt-goals.ts"],
            observedChecks: [
                {
                    id: "check-1",
                    source: "gateway_command",
                    name: "typecheck",
                    scope: "workspaces=runtime",
                    outcome: "passed",
                    observedAt: FIXTURE_OBSERVED_AT,
                    stale: false,
                    invalidatedAt: null
                },
                {
                    id: "check-2",
                    source: "gateway_command",
                    name: "test",
                    outcome: "failed",
                    observedAt: "2026-12-02T20:55:30.000Z",
                    stale: false,
                    invalidatedAt: null,
                    detail: "1 failing test"
                }
            ],
            evidence: {
                passed: [
                    {
                        id: "check-1",
                        source: "gateway_command",
                        name: "typecheck",
                        scope: "workspaces=runtime",
                        outcome: "passed",
                        freshness: "fresh"
                    }
                ],
                pending: [],
                outstanding: [{ id: "check-2", source: "gateway_command", name: "test", outcome: "failed", freshness: "fresh" }]
            },
            completion: null,
            checkpoints: [
                {
                    revision: 3,
                    recordedAt: "2026-12-02T20:56:00.000Z",
                    status: "open",
                    progressPercent: 70,
                    progressSummary: "Core logic updated",
                    remainingWorkCount: 1,
                    passedCheckCount: 1,
                    fingerprint: "0123456789abcdef"
                }
            ],
            commandsRecovery: "unavailable",
            clearBlockedReason: "Commands workspace cleanup could not be verified.",
            delegatedWork: {
                totalTasks: 1,
                unobservedTasks: 0,
                tasks: [{ taskId: "task-9", agent: "explorer", role: "explorer", status: "waiting_for_human", updatedAt: FIXTURE_OBSERVED_AT }],
                peers: {
                    total: 2,
                    unobserved: 1,
                    requests: [{ requestId: "peer-3", target: "reviewer", status: "needs_confirmation", updatedAt: "2026-12-02T20:56:00.000Z" }]
                }
            },
            budget: {
                maxContinuations: 20,
                maxWallTimeMinutes: 120,
                maxNoProgressContinuations: 3
            },
            observedUsage: {
                continuationsDispatched: 2,
                consecutiveNoProgress: 0,
                activeElapsedMs: 600_000,
                lastResumedAt: "2026-12-02T20:50:00.000Z",
                lastDispatchAt: FIXTURE_OBSERVED_AT
            },
            remainingBudget: {
                continuationsRemaining: 17,
                activeElapsedMs: 600_000,
                wallTimeMinutesRemaining: 110,
                noProgressContinuationsRemaining: 3,
                exhausted: null
            },
            stopReason: null,
            inFlightDispatch: {
                dispatchId: "11111111-1111-4111-8111-111111111111",
                revision: 3,
                mode: "user_confirmed",
                status: "ambiguous",
                progressFingerprint: "0123456789abcdef",
                requestedAt: FIXTURE_OBSERVED_AT,
                claimedAt: "2026-12-02T20:55:02.000Z",
                settledAt: "2026-12-02T20:55:17.000Z",
                reason: "Message acknowledgment timed out"
            },
            recentDispatches: [
                {
                    dispatchId: "22222222-2222-4222-8222-222222222222",
                    revision: 2,
                    mode: "user_confirmed",
                    status: "denied",
                    requestedAt: "2026-12-02T20:54:00.000Z",
                    claimedAt: "2026-12-02T20:54:02.000Z",
                    settledAt: "2026-12-02T20:54:03.000Z",
                    reason: "Host rejected the earlier continuation"
                }
            ],
            createdAt: "2026-12-02T20:40:00.000Z",
            updatedAt: "2026-12-02T20:56:00.000Z"
        }
    ]
};
