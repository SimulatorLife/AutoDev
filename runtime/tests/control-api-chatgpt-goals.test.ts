import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { CHATGPT_GOALS_SCHEMA_ID, type ChatgptGoalsStatus, chatgptGoalsStatusSchema, LOCAL_CONTROL_API_ACTOR } from "@simulatorlife/autodev-core";

import { CONTROL_API_OPERATIONS_PATH } from "../src/control-api/operations.ts";
import { getOperationHistory } from "../src/control-api/operation-audit.ts";
import { didHandleControlApiRequest } from "../src/control-api/request-handler.ts";
import { applyGatewayOperatorGoalAction, listGatewayOperatorGoals } from "../src/mcp/chatgpt-goal-operator.ts";
import { createGoalProbePermits, GOAL_UI_URI } from "../src/mcp/chatgpt-goal-ui.ts";
import { chatgptGoalSetInputSchema, chatgptGoalUpdateInputSchema, createChatgptGoalStore } from "../src/mcp/chatgpt-goals.ts";
import { commandWorkspaceKey } from "../src/mcp/commands-execution.ts";
import { createWorkspaceLease } from "../src/mcp/commands-main.ts";
import { admitExternalWorkspace } from "../src/mcp/external-workspace-admission.ts";
import { ensureLocalAdmission, gatewayXacpxCoordinatorSession } from "../src/mcp/gateway-admission.ts";
import { mcpGatewayDirectory } from "../src/shared/local-admission.ts";
import { openXacpxCoordinatorJournal, xacpxCoordinatorJournalDirectory } from "../src/xacpx/coordinator-journal.ts";

async function operationData<T>(response: Response): Promise<T> {
    const envelope = (await response.json()) as { readonly ok?: boolean; readonly data?: T };
    assert.equal(envelope.ok, true);
    return envelope.data as T;
}

async function withControlServer(codexHome: string, token: string, run: (baseUrl: string) => Promise<void>): Promise<void> {
    const previousToken = process.env.AUTODEV_CONTROL_API_TOKEN;
    const previousViewers = process.env.AUTODEV_CONTROL_VIEWERS;
    const previousOperators = process.env.AUTODEV_CONTROL_OPERATORS;
    process.env.AUTODEV_CONTROL_API_TOKEN = token;
    process.env.AUTODEV_CONTROL_VIEWERS = "viewer";
    process.env.AUTODEV_CONTROL_OPERATORS = LOCAL_CONTROL_API_ACTOR;
    const server = http.createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        void (async () => {
            const handled = await didHandleControlApiRequest(request, response, url.pathname, { codexHome });
            if (!handled) {
                response.writeHead(404).end();
            }
        })();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    try {
        await run(`http://127.0.0.1:${String(address.port)}`);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (previousToken === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = previousToken;
        if (previousViewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
        else process.env.AUTODEV_CONTROL_VIEWERS = previousViewers;
        if (previousOperators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = previousOperators;
    }
}

test("Incur goal operations enforce authentication, revision fencing, operator actions, and error mapping", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-control-goals-"));
    const codexHome = path.join(root.path, ".codex");
    const goalsDirectory = path.join(mcpGatewayDirectory(codexHome), "goals");
    const store = createChatgptGoalStore(goalsDirectory);
    const scope = {
        conversationKey: "0123456789abcdef01234567",
        role: "orchestrator",
        workspace: "/Users/operator/Projects/AutoDev",
        session: "session-control-01"
    };
    store.set(
        scope,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "control-api-goal-set1",
            title: "Control API goal",
            rawCommand: "/goal Preserve the recorded objective",
            acceptanceCriteria: ["Passes"],
            remainingWork: ["Step 1"]
        })
    );

    const token = "test-control-api-token-goals";
    const headers = {
        authorization: `Bearer ${token}`,
        "x-autodev-actor": LOCAL_CONTROL_API_ACTOR,
        "content-type": "application/json"
    };

    await withControlServer(codexHome, token, async (baseUrl) => {
        const operations = `${baseUrl}${CONTROL_API_OPERATIONS_PATH}`;
        const statusEndpoint = `${operations}/get-chatgpt-goal-status`;
        const operationEndpoint = (name: string) => `${operations}/${name}`;

        const retiredRoute = await fetch(`${baseUrl}/control/mcp-gateway/goals`, { headers });
        assert.equal(retiredRoute.status, 404, "the dedicated goals route has no compatibility handler");

        // Reads are available to any authenticated actor; writes are operator-only.
        const unauth = await fetch(statusEndpoint);
        assert.equal(unauth.status, 401);
        const viewerHeaders = { ...headers, "x-autodev-actor": "viewer" };
        const viewerRead = await fetch(statusEndpoint, { headers: viewerHeaders });
        assert.equal(viewerRead.status, 200);
        const viewerMutation = await fetch(operationEndpoint("pause-chatgpt-goal"), {
            method: "POST",
            headers: viewerHeaders,
            body: JSON.stringify({ recordKey: "a".repeat(64), expectedRevision: 1 })
        });
        assert.equal(viewerMutation.status, 403);

        // This generated read operation accepts GET only.
        const del = await fetch(statusEndpoint, { method: "DELETE", headers });
        assert.equal(del.status, 405);
        assert.equal(del.headers.get("allow"), "GET");

        // GET returns active goal.
        const initialResp = await fetch(statusEndpoint, { headers });
        assert.equal(initialResp.status, 200);
        const initial = await operationData<{
            schema: string;
            automaticContinuationTransport: string;
            userConfirmedContinuationTransport: string;
            userConfirmedContinuationRoles: string[];
            goals: Array<{
                recordKey: string;
                revision: number;
                status: string;
                title: string;
                objective: string | null;
            }>;
        }>(initialResp);
        assert.equal(initial.schema, CHATGPT_GOALS_SCHEMA_ID);
        assert.equal(initial.automaticContinuationTransport, "unqualified");
        assert.equal(initial.userConfirmedContinuationTransport, "unavailable");
        assert.deepEqual(initial.userConfirmedContinuationRoles, []);
        assert.equal(initial.goals.length, 1);
        const recordKey = initial.goals[0]!.recordKey;
        assert.equal(initial.goals[0]!.title, "Control API goal");
        assert.equal(initial.goals[0]!.objective, "Preserve the recorded objective");

        const invalidRecord = await fetch(operationEndpoint("pause-chatgpt-goal"), {
            method: "POST",
            headers,
            body: JSON.stringify({ recordKey: "invalid", expectedRevision: 1 })
        });
        assert.equal(invalidRecord.status, 400);

        const missingRecord = await fetch(operationEndpoint("pause-chatgpt-goal"), {
            method: "POST",
            headers,
            body: JSON.stringify({ recordKey: "b".repeat(64), expectedRevision: 1 })
        });
        assert.equal(missingRecord.status, 404);

        // POST pause succeeds and advances revision.
        const pausedResp = await fetch(operationEndpoint("pause-chatgpt-goal"), {
            method: "POST",
            headers,
            body: JSON.stringify({ recordKey, expectedRevision: 1, reason: "Operator check" })
        });
        assert.equal(pausedResp.status, 200);
        const paused = await operationData<typeof initial>(pausedResp);
        assert.equal(paused.goals[0]!.status, "paused");
        assert.equal(paused.goals[0]!.revision, 2);

        // Stale revision fails with 409 conflict.
        const conflict = await fetch(operationEndpoint("resume-chatgpt-goal"), {
            method: "POST",
            headers,
            body: JSON.stringify({ recordKey, expectedRevision: 1 })
        });
        assert.equal(conflict.status, 409);

        const orphanedResume = await fetch(operationEndpoint("resume-chatgpt-goal"), {
            method: "POST",
            headers,
            body: JSON.stringify({ recordKey, expectedRevision: 2 })
        });
        assert.equal(orphanedResume.status, 409);
        assert.match(await orphanedResume.text(), /requires the goal's current workspace binding/u);

        const clear = (reason?: string) =>
            fetch(operationEndpoint("archive-chatgpt-goal"), {
                method: "POST",
                headers,
                body: JSON.stringify({ recordKey, expectedRevision: 2, ...(reason && { reason }) })
            });
        const missingAttestation = await clear();
        assert.equal(missingAttestation.status, 400);
        assert.equal(store.get(scope).goal?.status, "paused");
        const oversized = await fetch(operationEndpoint("pause-chatgpt-goal"), {
            method: "POST",
            headers,
            body: JSON.stringify({ recordKey, expectedRevision: 2, reason: "x".repeat(33_000) })
        });
        assert.equal(oversized.status, 413);

        const clearedResp = await clear("Inspected the old workspace and confirmed all work settled.");
        assert.equal(clearedResp.status, 200);
        const cleared = await operationData<typeof initial>(clearedResp);
        assert.equal(cleared.goals.length, 0);
        assert.partialDeepStrictEqual(store.getLastOperatorClear(recordKey), {
            source: "operator_attestation",
            revision: 3,
            reason: "Inspected the old workspace and confirmed all work settled.",
            goal: { title: "Control API goal", status: "paused" }
        });
        const receiptResponse = await fetch(`${operationEndpoint("get-chatgpt-goal-receipt")}?recordKey=${encodeURIComponent(recordKey)}`, {
            headers
        });
        assert.equal(receiptResponse.status, 200);
        assert.partialDeepStrictEqual((await operationData<{ readonly receipt: unknown }>(receiptResponse)).receipt, {
            revision: 3,
            reason: "Inspected the old workspace and confirmed all work settled."
        });

        store.set(
            scope,
            chatgptGoalSetInputSchema.parse({
                expectedRevision: 3,
                idempotencyKey: "control-api-new-goal",
                title: "Start a distinct goal"
            })
        );
        assert.equal(store.getLastOperatorClear(recordKey)?.goal.title, "Control API goal");
        assert.ok(
            getOperationHistory("/control/mcp-gateway/goals").some(
                (record) => record.action === "update_chatgpt_goals" && record.resource === "/control/mcp-gateway/goals" && record.outcome === "ok"
            ),
            "goal mutations keep their established audit identity"
        );

        writeFileSync(path.join(goalsDirectory, `${recordKey}.json`), "{");
        const unavailable = await fetch(statusEndpoint, { headers });
        assert.equal(unavailable.status, 503, "unreadable goal state keeps its established unavailable status");
    });
});

test("the canonical goal status and probe operations expose redacted receipts and tolerate unreadable probe history", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-control-goal-probes-"));
    const codexHome = path.join(root.path, ".codex");
    const directory = path.join(mcpGatewayDirectory(codexHome), "goals");
    const store = createChatgptGoalStore(directory);
    const { probeReceipts } = store;
    store.set(
        {
            conversationKey: "abcdef0123456789abcdef01",
            role: "orchestrator",
            workspace: path.join(root.path, "project"),
            session: "goal-session"
        },
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "goal-with-probe-history",
            title: "Keep the goal visible"
        })
    );
    const now = Date.now();
    const permits = createGoalProbePermits(probeReceipts, () => now);
    const scope = {
        conversationKey: "0123456789abcdef01234567",
        role: "orchestrator",
        workspace: null,
        session: null
    };
    const permit = permits.issue(scope, null);
    const claim = permits.claim(scope, permit, null);
    assert.ok(claim);
    assert.equal(permits.report(scope, claim.settlementToken, null, "acknowledged"), true);

    const token = "test-control-api-token-probes";
    await withControlServer(codexHome, token, async (baseUrl) => {
        const read = async () => {
            const response = await fetch(baseUrl + CONTROL_API_OPERATIONS_PATH + "/get-chatgpt-goal-status", {
                headers: { authorization: `Bearer ${token}`, "x-autodev-actor": LOCAL_CONTROL_API_ACTOR }
            });
            assert.equal(response.status, 200);
            const body = await operationData<unknown>(response);
            const encoded = JSON.stringify(body);
            assert.equal(encoded.includes(permit), false);
            assert.equal(encoded.includes(claim.settlementToken), false);
            assert.equal(encoded.includes(scope.conversationKey), false);
            return chatgptGoalsStatusSchema.parse(body);
        };
        const view = await read();
        assert.deepEqual(view.diagnosticProbes, probeReceipts.listRecent(now));
        const probeResponse = await fetch(baseUrl + CONTROL_API_OPERATIONS_PATH + "/list-chatgpt-goal-probes", {
            headers: { authorization: `Bearer ${token}`, "x-autodev-actor": LOCAL_CONTROL_API_ACTOR }
        });
        assert.equal(probeResponse.status, 200);
        const probeText = await probeResponse.text();
        assert.equal(probeText.includes(permit), false);
        assert.equal(probeText.includes(claim.settlementToken), false);
        assert.equal(probeText.includes(scope.conversationKey), false);
        const probeEnvelope = JSON.parse(probeText) as { readonly data: { readonly probes: unknown } };
        assert.deepEqual(probeEnvelope.data.probes, probeReceipts.listRecent(now));
        assert.partialDeepStrictEqual(view.diagnosticProbes?.[0], {
            probeId: claim.probeId,
            widgetResourceUri: GOAL_UI_URI,
            widgetBridgeOutcome: "acknowledged",
            hostDelivery: "not_observed"
        });
        assert.equal(view.automaticContinuationTransport, "unqualified");

        writeFileSync(path.join(directory, "probe-receipts.json"), "{");
        const unavailable = await read();
        assert.equal(unavailable.diagnosticProbes, null);
        assert.equal(unavailable.goals[0]?.title, "Keep the goal visible");
        const unavailableProbes = await fetch(baseUrl + CONTROL_API_OPERATIONS_PATH + "/list-chatgpt-goal-probes", {
            headers: { authorization: `Bearer ${token}`, "x-autodev-actor": LOCAL_CONTROL_API_ACTOR }
        });
        assert.equal(unavailableProbes.status, 200);
        assert.deepEqual((await operationData<{ readonly probes: unknown }>(unavailableProbes)).probes, null);
    });
});

test("goal delegation exposes exact-session task metadata from the Router journal", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-control-goal-delegation-"));
    const directory = realpathSync(root.path);
    const codexHome = path.join(directory, ".codex");
    const workspace = path.join(directory, "project");
    const otherWorkspace = path.join(directory, "other-project");
    const nested = path.join(workspace, "delegate");
    const unrelated = path.join(workspace, "other-delegate");
    mkdirSync(workspace);
    mkdirSync(otherWorkspace);
    mkdirSync(nested);
    mkdirSync(unrelated);
    ensureLocalAdmission(codexHome);
    const scope = { conversationKey: "0123456789abcdef01234567", role: "orchestrator", workspace };
    const admission = { codexHome, admittedBy: LOCAL_CONTROL_API_ACTOR };
    const { binding } = admitExternalWorkspace({ ...admission, ...scope });
    const { binding: other } = admitExternalWorkspace({
        ...admission,
        ...scope,
        conversationKey: "abcdef0123456789abcdef01"
    });
    const store = createChatgptGoalStore(path.join(mcpGatewayDirectory(codexHome), "goals"));
    store.set(
        binding,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "control-api-goal-task-scope",
            title: "Goal with delegated work"
        })
    );
    store.update(
        binding,
        chatgptGoalUpdateInputSchema.parse({
            expectedRevision: 1,
            idempotencyKey: "control-api-goal-task-pause",
            status: "paused"
        })
    );
    const { goal } = store.get(binding);
    assert.ok(goal);
    const journalRoot = xacpxCoordinatorJournalDirectory(codexHome);
    const coordinator = gatewayXacpxCoordinatorSession("external", scope.role, workspace, binding.session);
    const otherCoordinator = gatewayXacpxCoordinatorSession("external", scope.role, workspace, other.session);
    const task = {
        taskId: "goal-task-1",
        sourceHandle: coordinator,
        sourceKind: "coordinator" as const,
        coordinatorSession: coordinator,
        workerSession: "private-worker-handle",
        workspace,
        cwd: workspace,
        targetAgent: "validator",
        role: "validator",
        task: "private task prompt",
        summary: "private summary",
        resultText: "private output",
        status: "waiting_for_human" as const,
        createdAt: goal.createdAt,
        updatedAt: goal.createdAt,
        eventSeq: 1,
        events: []
    };
    const peer = {
        requestId: "goal-peer-1",
        originator: { alias: "private-worker-handle" },
        target: { alias: "reviewer", workspace: path.basename(workspace) },
        coordinator,
        task: "private peer task",
        status: "running" as const,
        createdAt: goal.createdAt,
        updatedAt: goal.createdAt
    };
    const admittedUnder = (goalId: string | null) => ({
        operationId: randomUUID(),
        operationIndex: 0,
        admittedAt: goal.createdAt,
        conversation: null,
        goal: goalId ? { id: goalId, revision: 0 } : null
    });
    const beforeGoal = new Date(Date.parse(goal.createdAt) - 1).toISOString();
    const nextUpdate = new Date(Date.parse(goal.createdAt) + 1).toISOString();
    const journal = openXacpxCoordinatorJournal(journalRoot, coordinator, workspace);
    const otherJournal = openXacpxCoordinatorJournal(journalRoot, otherCoordinator, workspace);
    try {
        const baseCheckpoint = {
            version: 1 as const,
            workspaceRoot: workspace,
            createdAt: beforeGoal,
            mayHaveExecuted: false,
            groups: [],
            peers: []
        };
        journal.save({
            ...baseCheckpoint,
            coordinatorSession: coordinator,
            tasks: [
                { ...task, taskId: "old-task", createdAt: beforeGoal },
                // Same timestamp and workspace as the goal, but no attestation,
                // an observed non-goal delegation, or a replacement incarnation.
                { ...task, taskId: "unattested-same-time-task" },
                { ...task, taskId: "observed-non-goal-task", provenance: admittedUnder(null) },
                { ...task, taskId: "replacement-goal-task", provenance: admittedUnder(randomUUID()) },
                { ...task, taskId: "goal-task-2", provenance: admittedUnder(goal.id), status: "completed", updatedAt: nextUpdate, cwd: nested },
                { ...task, provenance: admittedUnder(goal.id) }
            ],
            peers: [
                { ...peer, requestId: "unattested-peer" },
                { ...peer, requestId: "replacement-goal-peer", provenance: admittedUnder(randomUUID()) },
                { ...peer, provenance: admittedUnder(goal.id) }
            ]
        });
        otherJournal.save({
            ...baseCheckpoint,
            coordinatorSession: otherCoordinator,
            tasks: [
                {
                    ...task,
                    taskId: "other-conversation-task",
                    sourceHandle: otherCoordinator,
                    coordinatorSession: otherCoordinator,
                    cwd: unrelated
                }
            ]
        });
        await withControlServer(codexHome, "goal-delegation-test-token", async (baseUrl) => {
            const read = async () => {
                const response = await fetch(baseUrl + CONTROL_API_OPERATIONS_PATH + "/get-chatgpt-goal-status", {
                    headers: {
                        authorization: "Bearer goal-delegation-test-token",
                        "x-autodev-actor": LOCAL_CONTROL_API_ACTOR
                    }
                });
                assert.equal(response.status, 200);
                const result = await operationData<ChatgptGoalsStatus>(response);
                return result.goals[0];
            };
            const observed = await read();
            assert.deepEqual(observed?.delegatedWork, {
                totalTasks: 2,
                unobservedTasks: 2,
                tasks: [
                    {
                        taskId: "goal-task-1",
                        agent: "validator",
                        role: "validator",
                        status: "waiting_for_human",
                        updatedAt: goal.createdAt
                    },
                    {
                        taskId: "goal-task-2",
                        agent: "validator",
                        role: "validator",
                        status: "completed",
                        updatedAt: nextUpdate
                    }
                ],
                peers: {
                    total: 1,
                    unobserved: 1,
                    requests: [{ requestId: "goal-peer-1", target: "reviewer", status: "running", updatedAt: goal.createdAt }]
                }
            });
            assert.ok(observed);
            assert.equal(observed.commandsRecovery, "idle");
            const clearAction = {
                action: "clear" as const,
                recordKey: observed.recordKey,
                expectedRevision: observed.revision,
                reason: "Reviewed the workspace and its pending work."
            };
            const post = (action: "clear" | "resume", expectedRevision = clearAction.expectedRevision) =>
                fetch(baseUrl + CONTROL_API_OPERATIONS_PATH + (action === "clear" ? "/archive-chatgpt-goal" : "/resume-chatgpt-goal"), {
                    method: "POST",
                    headers: {
                        authorization: "Bearer goal-delegation-test-token",
                        "x-autodev-actor": LOCAL_CONTROL_API_ACTOR,
                        "content-type": "application/json"
                    },
                    body: JSON.stringify({
                        recordKey: clearAction.recordKey,
                        expectedRevision,
                        ...(action === "clear" && { reason: clearAction.reason })
                    })
                });
            const clear = () => post("clear");
            const resume = () => post("resume");
            const refusedResume = await resume();
            assert.equal(refusedResume.status, 409);
            assert.match(await refusedResume.text(), /unresolved delegated work/u);
            assert.deepEqual(store.get(binding).goal?.observedUsage, goal.observedUsage);
            assert.equal((await read())?.status, "paused");
            assert.equal(observed.clearBlockedReason, "The coordinator has unresolved delegated work or approvals.");
            const delegatedConflict = await clear();
            assert.equal(delegatedConflict.status, 409);
            assert.match(await delegatedConflict.text(), /unresolved delegated work/u);
            assert.equal((await read())?.revision, observed.revision);

            const checkpoint = path.join(journalRoot, createHash("sha256").update(coordinator).digest("hex"), "checkpoint.json");
            const previous = journal.readCurrent();
            assert.ok(previous);
            for (const invalid of ["", "{"]) {
                writeFileSync(checkpoint, invalid);
                assert.partialDeepStrictEqual(await read(), {
                    revision: observed.revision,
                    delegatedWork: null,
                    commandsRecovery: "unavailable",
                    clearBlockedReason: "The XACPX coordinator checkpoint could not be verified."
                });
                const unreadableResume = await resume();
                assert.equal(unreadableResume.status, 409);
                assert.match(await unreadableResume.text(), /coordinator checkpoint could not be verified/u);
                const unreadableConflict = await clear();
                assert.equal(unreadableConflict.status, 409);
                assert.match(await unreadableConflict.text(), /coordinator checkpoint could not be verified/u);
                assert.equal(store.getLastOperatorClear(clearAction.recordKey), null);
            }
            journal.save(previous);

            const run = path.join(codexHome, "run");
            const otherLease = createWorkspaceLease(run, commandWorkspaceKey(unrelated)).tryAcquire();
            assert.ok(otherLease);
            try {
                // The same root's other coordinator does not give access to its
                // task directory or its lease.
                assert.equal((await read())?.commandsRecovery, "idle");
                const lease = createWorkspaceLease(run, commandWorkspaceKey(nested)).tryAcquire();
                assert.ok(lease);
                try {
                    assert.equal((await read())?.commandsRecovery, "busy");
                    assert.equal(listGatewayOperatorGoals(codexHome)[0]?.commandsRecovery, "busy");
                    const commandsResume = await resume();
                    assert.equal(commandsResume.status, 409);
                    assert.match(await commandsResume.text(), /Commands recovery lease/u);
                    const commandsConflict = await clear();
                    assert.equal(commandsConflict.status, 409);
                    assert.match(await commandsConflict.text(), /Commands recovery lease/u);
                    assert.throws(() => applyGatewayOperatorGoalAction(codexHome, clearAction), /Commands recovery lease/u);
                } finally {
                    lease.release(false);
                }
                assert.equal((await read())?.commandsRecovery, "unavailable");
                const cleanupConflict = await clear();
                assert.equal(cleanupConflict.status, 409);
                assert.match(await cleanupConflict.text(), /cleanup could not be verified/u);
            } finally {
                otherLease.release();
            }
            // A protected supervisor receipt settles the retained lease. The
            // other binding's pending delegate is irrelevant to this exact goal.
            appendFileSync(path.join(run, `command-${commandWorkspaceKey(nested)}.lock`), "supervised-not-started=1\n");
            journal.save({
                ...baseCheckpoint,
                coordinatorSession: coordinator,
                mayHaveExecuted: true,
                tasks: [{ ...task, status: "cancelled", updatedAt: nextUpdate, cwd: nested }]
            });
            const unresolvedCleanup = await clear();
            assert.equal(unresolvedCleanup.status, 409);
            assert.match(await unresolvedCleanup.text(), /execution settlement/u);
            journal.save({
                ...baseCheckpoint,
                coordinatorSession: coordinator,
                tasks: [{ ...task, status: "cancelled", updatedAt: nextUpdate, cwd: nested }]
            });
            assert.partialDeepStrictEqual(await read(), { commandsRecovery: "idle", clearBlockedReason: null });

            const resumed = await resume();
            assert.equal(resumed.status, 200);
            assert.partialDeepStrictEqual(await read(), { status: "open", revision: observed.revision + 1 });
            admitExternalWorkspace({ ...admission, ...scope, workspace: otherWorkspace, rebind: true });
            assert.partialDeepStrictEqual(await read(), {
                orphaned: true,
                delegatedWork: null,
                commandsRecovery: null,
                clearBlockedReason: null
            });
            assert.equal((await post("clear", observed.revision + 1)).status, 200);
            assert.equal(await read(), undefined);
        });
    } finally {
        otherJournal.close();
        journal.close();
    }
});

test("operator clear waits for pending nested Commands and archives invalidated evidence", async () => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-control-goal-command-"));
    const directory = realpathSync(root.path);
    const codexHome = path.join(directory, ".codex");
    const workspace = path.join(directory, "project");
    const nested = path.join(workspace, "command-workspace");
    mkdirSync(nested, { recursive: true });
    ensureLocalAdmission(codexHome);
    const { binding } = admitExternalWorkspace({
        codexHome,
        admittedBy: LOCAL_CONTROL_API_ACTOR,
        conversationKey: "0123456789abcdef01234567",
        role: "orchestrator",
        workspace
    });
    const store = createChatgptGoalStore(path.join(mcpGatewayDirectory(codexHome), "goals"), {
        listBindings: () => [binding]
    });
    store.set(
        binding,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "control-goal-command-recovery",
            title: "Verify workspace"
        })
    );
    assert.equal(
        store.recordObservedCheck(binding, {
            source: "gateway_command",
            name: "test",
            outcome: "passed"
        }),
        true
    );
    const [initial] = listGatewayOperatorGoals(codexHome);
    assert.ok(initial);
    const action = {
        action: "clear" as const,
        recordKey: initial.recordKey,
        expectedRevision: initial.revision,
        reason: "Verified that pending workspace work settled."
    };
    const token = "test-control-api-token-nested-command";
    const headers = {
        authorization: `Bearer ${token}`,
        "x-autodev-actor": LOCAL_CONTROL_API_ACTOR,
        "content-type": "application/json"
    };

    await withControlServer(codexHome, token, async (baseUrl) => {
        const statusEndpoint = baseUrl + CONTROL_API_OPERATIONS_PATH + "/get-chatgpt-goal-status";
        const clearEndpoint = baseUrl + CONTROL_API_OPERATIONS_PATH + "/archive-chatgpt-goal";
        const clear = () =>
            fetch(clearEndpoint, {
                method: "POST",
                headers,
                body: JSON.stringify({ recordKey: action.recordKey, expectedRevision: action.expectedRevision, reason: action.reason })
            });
        const lease = createWorkspaceLease(path.join(codexHome, "run"), commandWorkspaceKey(nested)).tryAcquire();
        assert.ok(lease);
        try {
            // Leave the command intent pending to simulate a broker that stopped before settlement.
            store.beginWorkspaceCommand(nested);
            const listing = await fetch(statusEndpoint, { headers });
            assert.equal(listing.status, 200);
            const status = await operationData<ChatgptGoalsStatus>(listing);
            assert.partialDeepStrictEqual(status.goals[0], {
                commandsRecovery: "busy",
                revision: initial.revision,
                delegatedWork: null
            });
            const refused = await clear();
            assert.equal(refused.status, 409);
            assert.match(await refused.text(), /Commands recovery lease/u);
            assert.equal(store.pendingWorkspaceCommands(workspace).length, 1);
            assert.equal(store.getLastOperatorClear(action.recordKey), null);
            assert.partialDeepStrictEqual(store.get(binding).goal?.observedChecks, [{ stale: false }]);
        } finally {
            lease.release();
        }
        assert.equal(listGatewayOperatorGoals(codexHome)[0]?.commandsRecovery, "idle");
        assert.equal((await clear()).status, 200);
        assert.deepEqual(store.pendingWorkspaceCommands(workspace), []);
        assert.partialDeepStrictEqual(store.getLastOperatorClear(action.recordKey), {
            revision: initial.revision + 1,
            goal: { observedChecks: [{ name: "test", outcome: "passed", stale: true }] }
        });
    });
});
