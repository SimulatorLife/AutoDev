import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempDisposableSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { isRecord } from "@simulatorlife/autodev-core";

import { createScopeActivityInspector } from "../src/mcp/chatgpt-backend-pool-activity.ts";
import {
    classifyXacpxStartupFailure,
    isXacpxGenerationLostResponse,
    isXacpxUnavailableResponse
} from "../src/mcp/chatgpt-backend-pool-offline-xacpx.ts";
import { createBrowserContinuationCoordinator } from "../src/mcp/chatgpt-browser-continuation.ts";
import { createBrowserEnrollmentStore, didAcknowledgeBrowserContinuation } from "../src/mcp/chatgpt-browser-enrollments.ts";
import type { ChatgptBrowserTabDriver, ChatgptTurnState } from "../src/mcp/chatgpt-browser-turns.ts";
import {
    type ChatgptGoalScope,
    chatgptGoalSetInputSchema,
    chatgptGoalUpdateToolInputSchema,
    createChatgptGoalStore
} from "../src/mcp/chatgpt-goals.ts";
import type { WorkspaceControl } from "../src/mcp/workspace-control.ts";
import { createWorkspaceGoalOperations } from "../src/operations/workspace-goals.ts";
import { localIpcEndpoint } from "./support/ipc-endpoint.ts";

const BROWSER_CONVERSATION_ID = "6b119978-6f5c-83e8-950b-a11aa23bc2a2";
const OPENCLI_SESSION = "autodev-goal-00000000000a";
const JOURNAL_ID = "00000000-0000-4000-8000-0000000000a1";
const COORDINATOR_SESSION = "chatgpt:orchestrator:router-outage-test";

interface RouterGenerationRequest {
    readonly id: string;
    readonly method: string;
    readonly params: Record<string, unknown>;
}

interface RouterGenerationFixture {
    readonly generation: number;
    readonly server: Server;
    readonly requests: RouterGenerationRequest[];
    readonly close: () => Promise<void>;
}

async function startRouterGeneration(
    socketPath: string,
    generation: number,
    handle: (request: RouterGenerationRequest) => Record<string, unknown> | "drop"
): Promise<RouterGenerationFixture> {
    if (process.platform !== "win32") rmSync(socketPath, { force: true });
    const requests: RouterGenerationRequest[] = [];
    const server = createServer((socket) => {
        let buffer = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
            buffer += chunk;
            const newline = buffer.indexOf("\n");
            if (newline === -1) return;
            const parsed: unknown = JSON.parse(buffer.slice(0, newline));
            assert.ok(isRecord(parsed));
            const request: RouterGenerationRequest = {
                id: String(parsed.id ?? ""),
                method: String(parsed.method ?? ""),
                params: isRecord(parsed.params) ? parsed.params : {}
            };
            requests.push(request);
            const reply = handle(request);
            if (reply === "drop") {
                socket.destroy();
                return;
            }
            socket.end(`${JSON.stringify({ id: request.id, ...reply })}\n`);
        });
    });
    server.listen(socketPath);
    await once(server, "listening");
    return {
        generation,
        server,
        requests,
        async close() {
            await new Promise<void>((resolve) => {
                server.close(() => resolve());
            });
            if (process.platform !== "win32") rmSync(socketPath, { force: true });
        }
    };
}

function settledTurnState(now: number): ChatgptTurnState {
    return {
        host: "chatgpt.com",
        conversationId: BROWSER_CONVERSATION_ID,
        unitCount: 4,
        userUnitCount: 2,
        assistantUnitCount: 2,
        lastRole: "assistant",
        lastAssistantFinal: true,
        lastUserPromptId: "prompt-1",
        composerReady: true,
        composerHasDraft: false,
        generating: false,
        observedAt: now,
        journal: {
            instanceId: JOURNAL_ID,
            installedAt: now - 60_000,
            generating: false,
            generationStartedAt: now - 20_000,
            generationEndedAt: now - 10_000,
            generations: 1,
            lastMutationAt: now - 10_000,
            stopActivatedAt: null,
            humanSubmitAt: null,
            humanInputAt: null,
            automatedInput: false
        }
    };
}

function createGoalRolloverFixture(rootPath: string, socketPath: string) {
    const workspace = path.join(rootPath, "workspace");
    const home = path.join(rootPath, "home");
    const codexHome = path.join(rootPath, "codex-home");
    const goalDirectory = path.join(rootPath, "goals");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(goalDirectory, { recursive: true });

    const scope: ChatgptGoalScope = {
        conversationKey: "1234567890abcdef12345678",
        role: "orchestrator",
        workspace,
        session: "session-router-outage"
    };
    const sent: string[] = [];
    const driver: ChatgptBrowserTabDriver = {
        async observe() {
            return settledTurnState(Date.now());
        },
        async send(_target, text) {
            sent.push(text);
            return true;
        },
        async rebindConversation() {
            return null;
        },
        async unbind() {}
    };

    const enrollments = createBrowserEnrollmentStore(goalDirectory);
    const { challenge } = enrollments.begin({
        browserConversationId: BROWSER_CONVERSATION_ID,
        openCliSession: OPENCLI_SESSION,
        contextId: "test-profile",
        pageId: "PAGE-OUTAGE"
    });
    assert.ok(
        enrollments.confirm(challenge, {
            conversationKey: scope.conversationKey,
            role: scope.role,
            conversationIdentity: "raw-router-outage"
        })
    );

    const openStore = () => createChatgptGoalStore(goalDirectory);
    const openEnrollments = () => createBrowserEnrollmentStore(goalDirectory);
    const createCoordinator = (goals: ReturnType<typeof createChatgptGoalStore>, xacpxTaskList: () => Promise<Record<string, unknown>>) => {
        const inspectActivity = createScopeActivityInspector({
            gatewayEnv: {
                HOME: home,
                CODEX_HOME: codexHome,
                XACPX_ORCHESTRATION_SOCKET: socketPath
            },
            codexHome,
            workspaceControl: { goals } as WorkspaceControl,
            isScopeIdle: () => true,
            hasActiveFilesystemMutation: () => false,
            reconcileHostedCommands: async () => false,
            provisionXacpxEnv: () => ({
                AUTODEV_XACPX_COORDINATOR_SESSION: COORDINATOR_SESSION,
                AUTODEV_XACPX_WORKSPACE: workspace
            }),
            createXacpxSession: () => ({
                sessionId: "xacpx-scope-session",
                handleTaskList: () => xacpxTaskList(),
                deleteSession() {}
            }),
            delegatedCommandWorkspaces: () => []
        });
        return createBrowserContinuationCoordinator({
            goals,
            enrollments: openEnrollments(),
            driver,
            resolveScope: (conversationKey, role) => (conversationKey === scope.conversationKey && role === scope.role ? scope : null),
            inspectActivity,
            conversationMetadata: (identity) => ({ "openai/session": identity }),
            now: () => Date.now()
        });
    };

    return { scope, sent, openStore, openEnrollments, createCoordinator };
}

test("providerWaitRole parks before dispatch through Router/XACPX generation rollover and resumes once on authoritative readiness", async (t) => {
    using root = mkdtempDisposableSync(path.join(tmpdir(), "autodev-goal-router-rollover-"));
    using socketDirectory = mkdtempDisposableSync(path.join(tmpdir(), "agr-"));
    const socketPath = localIpcEndpoint(socketDirectory.path, "router.sock");
    const t0 = Date.parse("2026-12-27T20:00:00.000Z");
    t.mock.timers.enable({ apis: ["Date"], now: t0 });

    const fixture = createGoalRolloverFixture(root.path, socketPath);
    const store = fixture.openStore();
    store.set(
        fixture.scope,
        chatgptGoalSetInputSchema.parse({
            expectedRevision: 0,
            idempotencyKey: "router-rollover-set-01",
            title: "Survive Router generation rollover",
            acceptanceCriteria: ["Delegated worker completes after recovery"],
            remainingWork: ["Wait for worker eligibility", "Run worker task"],
            budget: { maxContinuations: 3, maxWallTimeMinutes: 60, maxNoProgressContinuations: 5 }
        })
    );
    store.update(fixture.scope, {
        expectedRevision: 1,
        idempotencyKey: "router-rollover-wait-01",
        providerWaitRole: "worker"
    });

    // Record one delegated operation whose outcome became uncertain when
    // generation 1 failed; recovery must never replay it.
    let uncertainDelegatedDispatches = 0;
    const dispatchUncertainOperation = () => {
        uncertainDelegatedDispatches += 1;
        return {
            result: {
                isError: true,
                content: [
                    { type: "text", text: "ORCHESTRATION_SESSION_GENERATION_LOST" },
                    { type: "text", text: "ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN" }
                ]
            }
        };
    };
    const uncertainReply = dispatchUncertainOperation();
    assert.equal(isXacpxGenerationLostResponse(uncertainReply), false);
    assert.equal(isXacpxUnavailableResponse(uncertainReply), false);

    // Generation 1: coordinator activity is idle, but role readiness is unobservable
    // because the Router worker generation is lost before answering the role check.
    let liveGeneration: RouterGenerationFixture | null = await startRouterGeneration(socketPath, 1, (request) => {
        assert.equal(request.method, "task.list");
        assert.equal(request.params.activityOnly, true);
        assert.equal(request.params.coordinatorSession, COORDINATOR_SESSION);
        if (request.params.providerWaitRole === undefined) {
            return { ok: true, result: "idle" };
        }
        assert.equal(request.params.providerWaitRole, "worker");
        return {
            ok: false,
            error: {
                code: "ORCHESTRATION_SESSION_GENERATION_LOST",
                message: "No live router worker generation is available for XACPX orchestration."
            }
        };
    });

    let isXacpxLive = true;
    const xacpxTaskList = async () =>
        isXacpxLive
            ? { jsonrpc: "2.0", id: 1, result: { structuredContent: { tasks: [] } } }
            : {
                  jsonrpc: "2.0",
                  id: 1,
                  error: { message: "No live router worker generation is available for XACPX orchestration." }
              };

    try {
        const coordinator = fixture.createCoordinator(store, xacpxTaskList);
        await coordinator.tick();
        assert.equal(fixture.sent.length, 0);
        const parked = store.get(fixture.scope).goal;
        assert.equal(parked?.status, "open");
        assert.equal(parked?.observedUsage.continuationsDispatched, 0);
        assert.equal(parked?.liveness?.waitReason, "provider_resource_wait");
        assert.partialDeepStrictEqual(parked?.providerWait, {
            role: "worker",
            state: "unobservable",
            nextCheckAt: new Date(t0 + 30_000).toISOString()
        });
        assert.equal(liveGeneration.requests.filter((request) => request.params.providerWaitRole === "worker").length, 1);

        // Generation 1 is completely lost (socket closed) and the gateway/store restarts.
        await liveGeneration.close();
        liveGeneration = null;
        isXacpxLive = false;

        t.mock.timers.tick(35_000);
        const restartedStore = fixture.openStore();
        const restartedCoordinator = fixture.createCoordinator(restartedStore, xacpxTaskList);
        await restartedCoordinator.tick();
        assert.equal(fixture.sent.length, 0);
        assert.equal(restartedStore.get(fixture.scope).goal?.status, "open");
        assert.equal(restartedStore.get(fixture.scope).goal?.observedUsage.continuationsDispatched, 0);

        // Generation 2 replaces generation 1: initially the required role is not yet ready.
        let isWorkerReadyOnGen2 = false;
        liveGeneration = await startRouterGeneration(socketPath, 2, (request) => {
            assert.equal(request.method, "task.list");
            assert.equal(request.params.activityOnly, true);
            if (request.params.providerWaitRole === undefined) {
                return { ok: true, result: "idle" };
            }
            assert.equal(request.params.providerWaitRole, "worker");
            return { ok: true, result: { activity: "idle", providerReady: isWorkerReadyOnGen2 } };
        });
        isXacpxLive = true;

        await restartedCoordinator.tick();
        assert.equal(fixture.sent.length, 0);
        const waitingOnGen2 = restartedStore.get(fixture.scope).goal;
        assert.equal(waitingOnGen2?.status, "open");
        assert.equal(waitingOnGen2?.observedUsage.continuationsDispatched, 0);
        assert.partialDeepStrictEqual(waitingOnGen2?.providerWait, {
            role: "worker",
            state: "waiting"
        });

        // Authoritative readiness arrives on generation 2 after the retry deadline.
        isWorkerReadyOnGen2 = true;
        t.mock.timers.tick(31_000);
        await restartedCoordinator.tick();
        assert.equal(fixture.sent.length, 1, "goal should resume once authoritative readiness is observed on generation 2");
        assert.equal(restartedStore.get(fixture.scope).goal?.status, "open");
        assert.equal(restartedStore.get(fixture.scope).goal?.observedUsage.continuationsDispatched, 0);

        const dispatchId = restartedStore.get(fixture.scope).goal?.inFlightDispatch?.dispatchId;
        assert.ok(dispatchId);
        const acknowledged = didAcknowledgeBrowserContinuation(fixture.openEnrollments(), restartedStore, fixture.scope, dispatchId, Date.now());
        assert.equal(acknowledged, true);

        // Subsequent tick does not re-dispatch or replay the uncertain delegated operation.
        await restartedCoordinator.tick();
        assert.equal(fixture.sent.length, 1);
        assert.equal(restartedStore.get(fixture.scope).goal?.providerWait, null);
        assert.equal(restartedStore.get(fixture.scope).goal?.observedUsage.continuationsDispatched, 1);
        assert.equal(uncertainDelegatedDispatches, 1);
    } finally {
        if (liveGeneration) await liveGeneration.close();
    }
});

test("explicit pause or cancel during a Router generation rollover stays stopped even after new-generation readiness", async (t) => {
    for (const stopStatus of ["paused", "cancelled"] as const) {
        using root = mkdtempDisposableSync(path.join(tmpdir(), `autodev-goal-router-${stopStatus}-`));
        using socketDirectory = mkdtempDisposableSync(path.join(tmpdir(), "ags-"));
        const socketPath = localIpcEndpoint(socketDirectory.path, "router.sock");
        const t0 = Date.parse("2026-12-27T21:00:00.000Z");
        t.mock.timers.enable({ apis: ["Date"], now: t0 });

        const fixture = createGoalRolloverFixture(root.path, socketPath);
        const store = fixture.openStore();
        store.set(
            fixture.scope,
            chatgptGoalSetInputSchema.parse({
                expectedRevision: 0,
                idempotencyKey: `router-stop-${stopStatus}-set`,
                title: `Stop during outage (${stopStatus})`,
                acceptanceCriteria: ["Respect operator stop"],
                remainingWork: ["Wait for worker"]
            })
        );
        const waited = store.update(fixture.scope, {
            expectedRevision: 1,
            idempotencyKey: `router-stop-${stopStatus}-wait`,
            providerWaitRole: "worker"
        });

        let generation2: RouterGenerationFixture | null = null;
        try {
            // Stop the goal while Router generation 1 is gone.
            store.update(fixture.scope, {
                expectedRevision: waited.revision,
                idempotencyKey: `router-stop-${stopStatus}-halt`,
                status: stopStatus
            });

            // Generation 2 comes online reporting authoritative readiness.
            generation2 = await startRouterGeneration(socketPath, 2, (request) => ({
                ok: true,
                result: request.params.providerWaitRole === undefined ? "idle" : { activity: "idle", providerReady: true }
            }));
            t.mock.timers.tick(31_000);
            const coordinator = fixture.createCoordinator(store, async () => ({
                jsonrpc: "2.0",
                id: 1,
                result: { structuredContent: { tasks: [] } }
            }));
            await coordinator.tick();

            assert.equal(fixture.sent.length, 0);
            assert.equal(store.get(fixture.scope).goal?.status, stopStatus);
            assert.equal(store.get(fixture.scope).goal?.observedUsage.continuationsDispatched, 0);
            assert.equal(generation2.requests.length, 0, "stopped goal must not poll Router readiness");
        } finally {
            if (generation2) await generation2.close();
            t.mock.timers.reset();
        }
    }
});

test("model-facing guidance directs agents to keep the goal open, set providerWaitRole and recheck readiness without replaying uncertain work", async () => {
    const cli = createWorkspaceGoalOperations();
    const listResponse = await cli.fetch(
        new Request("http://autodev.test/mcp", {
            method: "POST",
            headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
        })
    );
    assert.equal(listResponse.status, 200);
    const body = await listResponse.text();
    const dataLine = body
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice("data:".length)
        .trim();
    const payload: unknown = JSON.parse(dataLine ?? body);
    assert.ok(isRecord(payload) && isRecord(payload.result) && Array.isArray(payload.result.tools));
    const updateGoal = payload.result.tools.find((tool) => isRecord(tool) && tool.name === "update_goal");
    assert.ok(isRecord(updateGoal) && typeof updateGoal.description === "string");
    assert.match(updateGoal.description, /no live Router generation/u);
    assert.match(updateGoal.description, /keep the goal open/u);
    assert.match(updateGoal.description, /providerWaitRole/u);
    assert.match(updateGoal.description, /server rechecks readiness/u);
    assert.match(updateGoal.description, /Never repeat an operation with an uncertain outcome/u);

    const fieldDescription = chatgptGoalUpdateToolInputSchema.shape.providerWaitRole.description ?? "";
    assert.match(fieldDescription, /unavailable Router generation/u);
    assert.match(fieldDescription, /Keep goal open/u);
    assert.match(fieldDescription, /server checks fresh readiness/u);

    const startupGuidance = classifyXacpxStartupFailure("No live router worker generation is available for XACPX orchestration.");
    assert.match(startupGuidance, /Router has no live XACPX worker generation/u);
    assert.match(startupGuidance, /set providerWaitRole with update_goal/u);
    assert.match(startupGuidance, /wait for authoritative readiness/u);
    assert.match(startupGuidance, /Never replay uncertain operations/u);

    // Unknown outcome always takes precedence over no-live-generation guidance.
    const unknownDominates = classifyXacpxStartupFailure(
        "No live router worker generation is available for XACPX orchestration.\nORCHESTRATION_REQUEST_OUTCOME_UNKNOWN"
    );
    assert.equal(unknownDominates, "The XACPX worker did not confirm the coordinator request");
});

const generationLost = "The Router worker that owned this XACPX coordinator is gone.";
const noWorker = "No live router worker generation is available for XACPX orchestration.";
const unknownOutcome = "The XACPX worker did not reply. The request may have executed.";
const xacpxFailure = (text: string, code?: string) => ({
    result: { isError: true, content: [{ type: "text", text }], ...(code && { structuredContent: { error: { code } } }) }
});

test("XACPX reissue accepts the exact proxy proof and pinned typed observation envelope", () => {
    assert.equal(isXacpxGenerationLostResponse(xacpxFailure(generationLost)), true);
    assert.equal(isXacpxGenerationLostResponse(xacpxFailure("ORCHESTRATION_SESSION_GENERATION_LOST")), true);
    assert.equal(isXacpxGenerationLostResponse(xacpxFailure(`ORCHESTRATION_SESSION_GENERATION_LOST: ${generationLost}`)), true);
    assert.equal(
        isXacpxGenerationLostResponse(
            xacpxFailure("XACPX observation did not complete (ORCHESTRATION_SESSION_GENERATION_LOST).", "ORCHESTRATION_SESSION_GENERATION_LOST")
        ),
        true
    );
    assert.equal(isXacpxUnavailableResponse(xacpxFailure(noWorker)), true);
    assert.equal(
        isXacpxUnavailableResponse(xacpxFailure("XACPX observation did not complete (ORCHESTRATION_UNAVAILABLE).", "ORCHESTRATION_UNAVAILABLE")),
        true
    );
});

for (const code of ["ORCHESTRATION_REQUEST_OUTCOME_UNKNOWN", "TARGET_NOT_FOUND", "ORCHESTRATION_INTERNAL_ERROR", "ORCHESTRATION_INVALID_REQUEST"]) {
    test(`XACPX reissue refuses contradictory structured evidence (${code})`, () => {
        assert.equal(isXacpxGenerationLostResponse(xacpxFailure(generationLost, code)), false);
        assert.equal(isXacpxUnavailableResponse(xacpxFailure(noWorker, code)), false);
    });
}

test("XACPX reissue does not accept generation-loss markers embedded in arbitrary error prose", () => {
    assert.equal(isXacpxGenerationLostResponse(xacpxFailure(`Provider reported a diagnostic: ${generationLost}`)), false);
    assert.equal(isXacpxGenerationLostResponse(xacpxFailure("Rejected target: ORCHESTRATION_SESSION_GENERATION_LOST")), false);
});

test("XACPX reissue and offline fallback yield to the canonical untyped unknown-outcome sentence", () => {
    assert.equal(isXacpxGenerationLostResponse(xacpxFailure(`${generationLost}\n${unknownOutcome}`)), false);
    assert.equal(isXacpxGenerationLostResponse(xacpxFailure(unknownOutcome, "ORCHESTRATION_SESSION_GENERATION_LOST")), false);
    assert.equal(isXacpxUnavailableResponse(xacpxFailure(`${noWorker}\n${unknownOutcome}`)), false);
    assert.equal(classifyXacpxStartupFailure(`${noWorker}\n${unknownOutcome}`), "The XACPX worker did not confirm the coordinator request");
});
