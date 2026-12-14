import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
    CONTROL_API_OPERATIONS_PATH,
    CONTROL_API_PROVIDERS_OPERATION_NAME,
    PLAYTEST_LAUNCH_REQUEST_SCHEMA,
    type PlaytestLaunchRequest,
    type WorkspaceVisualPlaytestTargetApproval
} from "@simulatorlife/autodev-core";

import {
    defaultPlaytestingRepositoryReadiness,
    didHandlePlaytestingControlApiRequest,
    startDefaultPlaytestingRepositoryWarmup,
    type PlaytestingControlRepository
} from "../src/control-api/playtesting.ts";
import type { PlaytestingCapabilitiesOptions } from "../src/playtesting/capabilities.ts";
import { didHandleControlApiRequest, warmupDefaultPlaytestingRepository } from "../src/control-api/request-handler.ts";
import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { createPlaytestingOperationsCli } from "../src/playtesting/mcp.ts";
import { isOneJevLocalVisualPolicyAvailable, resetOneJevLocalPolicyAvailabilityCache } from "../src/playtesting/onejev-local-policy.ts";
import {
    type PlaytestAnalystReviewDispatch,
    type PlaytestAnalystReviewRun,
    type PlaytestCrossSessionPacket,
    type PlaytestMcpSession,
    type PlaytestRunCapabilities,
    type PlaytestRunControl
} from "../src/playtesting/run-control.ts";
import { isSmartDirectVisualPolicyAvailable } from "../src/playtesting/smart-direct-policy.ts";
import { isPlaytestVisualBrowserDriverAvailable } from "../src/playtesting/visual-browser-driver.ts";
import { responseRecorder } from "./support/control-api-harness.ts";

const nextLaunchRequestId = (() => {
    let launchRequestCounter = 0;
    return (): string => {
        launchRequestCounter += 1;
        return `api-test-request-${String(launchRequestCounter)}`;
    };
})();

function batchLaunch(input: {
    readonly workspaceId?: string;
    readonly requestId?: string;
    readonly capabilityRevision?: string;
    readonly assignments: readonly {
        readonly scenario: string;
        readonly policy: string;
        readonly seed: string;
        readonly goal?: string;
        readonly maxSteps?: number;
    }[];
}): PlaytestLaunchRequest {
    return {
        schema: PLAYTEST_LAUNCH_REQUEST_SCHEMA,
        mode: "adapter-accelerated",
        workspaceId: input.workspaceId ?? WORKSPACE,
        requestId: input.requestId ?? nextLaunchRequestId(),
        capabilityRevision: input.capabilityRevision ?? "c".repeat(64),
        operation: { kind: "batch", assignments: input.assignments }
    };
}


const WORKSPACE = "fixture/game";

function request(method: string, url: string): IncomingMessage {
    return Object.assign(Readable.from([]), {
        method,
        url,
        headers: { host: "127.0.0.1" }
    }) as IncomingMessage;
}

function catalog() {
    return {
        status: "valid" as const,
        workspaces: [
            {
                id: WORKSPACE,
                baseBranch: "main",
                enabled: true,
                agentRoles: null
            }
        ]
    };
}

function readRepository(overrides: Partial<PlaytestingControlRepository> = {}): PlaytestingControlRepository {
    const empty = async () => ({ rows: [], total: 0, nextCursor: null });
    return {
        listBatches: empty,
        listEpisodes: empty,
        listFindings: empty,
        listComparisons: empty,
        listBenchmarks: empty,
        listExperiments: empty,
        listHumanStudies: empty,
        listReviews: empty,
        countReviews: async () => 0,
        getEpisode: async () => null,
        getBatch: async () => null,
        getLatestReviewForEpisode: async () => null,
        getLatestDiscoveryReviewForEpisode: async () => null,
        ...overrides
    } as unknown as PlaytestingControlRepository;
}

async function call(
    url: string,
    options: Parameters<typeof didHandlePlaytestingControlApiRequest>[4] = {}
): Promise<{
    readonly status: number;
    readonly headers: Record<string, string | number>;
    readonly body: Record<string, unknown>;
}> {
    const response = responseRecorder();
    await didHandlePlaytestingControlApiRequest(
        request("GET", url),
        response as unknown as ServerResponse,
        new URL(url, "http://127.0.0.1").pathname,
        { actor: "console-viewer", role: "viewer" },
        { readWorkspaceCatalog: catalog, repository: readRepository(), ...options }
    );
    return {
        status: response.statusCode,
        headers: response.headers,
        body: JSON.parse(response.body ?? "{}") as Record<string, unknown>
    };
}

function runRequest(method: string, url: string, body?: unknown): IncomingMessage {
    const chunks = body === undefined ? [] : [JSON.stringify(body)];
    return Object.assign(Readable.from(chunks), {
        method,
        url,
        headers:
            body === undefined
                ? { host: "127.0.0.1" }
                : {
                      host: "127.0.0.1",
                      "content-type": "application/json"
                  }
    }) as IncomingMessage;
}

async function callPlaytestingCapabilities(
    actor: { readonly actor: string; readonly role: "viewer" | "operator" },
    options: PlaytestingCapabilitiesOptions & { readonly runControl?: PlaytestRunControl },
    session?: PlaytestMcpSession
): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
    const runControl = options.runControl;
    if (!runControl) throw new Error("Playtesting capabilities require the Runtime run owner.");
    const effectiveSession: PlaytestMcpSession = session ?? {
        workspaceId: WORKSPACE,
        role: "playtester",
        actor: actor.actor
    };
    const cli = createPlaytestingOperationsCli({
        artifactStoreForWorkspace: (workspaceId) => new PlaytestArtifactStore({ workspaceId }),
        sessionProvider: { current: () => effectiveSession },
        playtestRunControl: runControl,
        capabilityActor: actor,
        ...(options.visualTargetRepository !== undefined && { capabilityVisualTargetRepository: options.visualTargetRepository }),
        ...(options.visualReadinessProbes !== undefined && { visualReadinessProbes: options.visualReadinessProbes })
    });
    const response = await cli.fetch(
        new Request("http://localhost/capabilities", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ workspaceId: effectiveSession.workspaceId })
        })
    );
    const payload = (await response.json()) as { readonly data?: unknown };
    return {
        status: response.status,
        body: (payload.data ?? payload) as Record<string, unknown>
    };
}

function runControlFixture(calls: unknown[] = []): PlaytestRunControl & Partial<PlaytestAnalystReviewDispatch> {
    const launchReceipts = new Map<
        string,
        {
            readonly batchId: string;
            readonly assignmentCount: number;
            readonly assignmentIds: readonly string[];
            readonly sessions: readonly {
                readonly assignmentId: string;
                readonly episodeId: string;
            }[];
            readonly createdAt: string;
            readonly status: "running";
        }
    >();
    return {
        async recordComparisonDecision() {
            throw new Error("Owner-decision route is not used by this run-only fixture.");
        },
        getCapabilities: async (session, workspaceId): Promise<PlaytestRunCapabilities> => {
            calls.push({ operation: "capabilities", session, workspaceId });
            return {
                workspaceId,
                workspaceEnabled: true,
                workspaceCatalog: "valid",
                approved: true,
                approvalRevision: 1,
                buildSha: "a".repeat(40),
                gameBuild: "fixture-build",
                allowedScenarios: ["tutorial"],
                approvedPolicies: ["random"],
                supportedPolicies: ["random"],
                runnablePolicies: ["random"],
                unsupportedApprovedPolicies: [],
                configurationStatus: "validated",
                maxBatchAssignments: 10,
                runnableAssignments: [
                    {
                        scenarioId: "tutorial",
                        scenarioFamily: "tutorial",
                        policyId: "random",
                        policyVersion: "hmac-sha256-v1",
                        cohort: "exploratory",
                        strategy: "uniform-legal-action",
                        maxStepsPerEpisode: 20
                    }
                ],
                admissibleSeeds: null,
                policyProfiles: [
                    {
                        policyId: "random",
                        version: "hmac-sha256-v1",
                        cohort: "exploratory",
                        strategy: "uniform-legal-action"
                    }
                ],
                limits: {
                    cpuCores: 1,
                    memoryBytes: 64 * 1024 * 1024,
                    processCount: 8,
                    wallTimeMs: 60_000,
                    artifactBytes: 1024 * 1024,
                    workerCount: 1,
                    episodeCount: 10,
                    maxStepsPerEpisode: 20,
                    critiqueCount: 0
                },
                issueReporting: "disabled",
                configuredIssueReporting: "disabled",
                humanStudyAllowed: false,
                revokedAt: null,
                runPreflight: "required-at-start"
            };
        },
        startRun: async (session, payload) => {
            calls.push({ operation: "start", session, request: payload });
            const assignmentCount =
                payload.mode === "adapter-accelerated" && payload.operation.kind === "batch" ? payload.operation.assignments.length : 1;
            const receipt = {
                batchId: "batch-run-1",
                assignmentCount,
                assignmentIds: Array.from({ length: assignmentCount }, (_, index) => `a-${String(index + 1).padStart(4, "0")}`),
                sessions: Array.from({ length: assignmentCount }, (_, index) => ({
                    assignmentId: `a-${String(index + 1).padStart(4, "0")}`,
                    episodeId: `batch-run-1.a-${String(index + 1).padStart(4, "0")}`
                })),
                createdAt: "2026-10-15T00:00:00.000Z",
                status: "running" as const
            };
            launchReceipts.set(payload.requestId, receipt);
            return receipt;
        },
        async lookupRunByRequest(_session, _workspaceId, requestId) {
            calls.push({ operation: "request-lookup", requestId });
            const receipt = launchReceipts.get(requestId);
            return {
                requestId,
                state: receipt ? "accepted" : "not-found",
                batchId: receipt?.batchId ?? null,
                assignmentCount: receipt?.assignmentCount ?? null,
                assignmentIds: receipt?.assignmentIds ?? [],
                sessions: receipt?.sessions ?? [],
                createdAt: receipt?.createdAt ?? null,
                status: receipt?.status ?? null
            };
        },
        listAnalystReviewRuns: (session, workspaceId) => {
            calls.push({ operation: "analyst-status", session, workspaceId });
            return Promise.resolve({ runs: [], syntheses: [] });
        },
        dispatchCrossSessionReview: async (session, workspaceId, episodeIds) => {
            calls.push({
                operation: "analyst-dispatch",
                session,
                workspaceId,
                episodeIds: [...episodeIds]
            });
            const packets = episodeIds.map(
                (episodeId, index) =>
                    ({
                        episodeId,
                        batchId: "batch-1",
                        packet: {
                            packetId: index === 0 ? "packet-a" : `packet-${index + 1}`
                        },
                        artifact: {
                            artifactId: `artifact-${index + 1}`,
                            sha256: "a".repeat(64),
                            bytes: 1,
                            mediaType: "application/json"
                        }
                    }) as unknown as PlaytestCrossSessionPacket
            );
            const run = {
                analysisId: "analysis-1",
                workspaceId,
                status: "running",
                createdAt: "2026-10-14T00:00:00.000Z",
                finishedAt: null,
                requestedEpisodeIds: [...episodeIds],
                packets: packets.map((packet) => ({
                    episodeId: packet.episodeId,
                    batchId: packet.batchId,
                    packetId: packet.packet.packetId
                })),
                receipts: [],
                budget: [],
                reviews: [],
                synthesisId: null,
                error: null
            } as PlaytestAnalystReviewRun;
            return {
                run,
                packets,
                receipts: [],
                budget: []
            };
        },
        prepareCrossSessionReview: async (session: { role: string }, workspaceId: string, episodeIds: readonly string[]) => {
            calls.push({
                operation: "cross-session",
                session,
                workspaceId,
                episodeIds: [...episodeIds]
            });
            return { packets: [], receipts: [], budget: [] };
        },
        listActiveRuns: (session, workspaceId) => {
            calls.push({ operation: "list", session, workspaceId });
            return [
                {
                    batchId: "batch-run-1",
                    assignmentCount: 1,
                    createdAt: "2026-10-10T00:00:00.000Z",
                    sessions: [{ assignmentId: "a-0001", episodeId: "batch-run-1.a-0001" }],
                    status: {
                        batchId: "batch-run-1",
                        status: "running",
                        cancellationReason: null,
                        result: null,
                        error: null
                    }
                }
            ];
        },
        cancelRun: (session, workspaceId, batchId) => {
            calls.push({ operation: "cancel", session, workspaceId, batchId });
            return { batchId, cancellationRequested: true };
        },
        waitForRun: async (session, workspaceId, batchId, waitMs) => {
            calls.push({ operation: "wait", session, workspaceId, batchId, waitMs });
            return {
                batchId,
                status: "completed",
                cancellationReason: null,
                result: {
                    batchId: "batch-run-1",
                    assignmentCount: 1,
                    outcomes: [
                        {
                            assignmentId: "a-0001",
                            episodeId: "episode-1",
                            state: "completed",
                            started: true,
                            eligible: true
                        }
                    ]
                },
                error: null
            };
        }
    };
}

test("capabilities expose approved visual targets without claiming an uninstalled driver is ready", async () => {
    const runControl = runControlFixture();
    const target: WorkspaceVisualPlaytestTargetApproval = {
        schema: "autodev-workspace-visual-playtest-target-v1",
        workspaceId: WORKSPACE,
        targetId: "racing-game-local",
        revision: 1,
        approvalId: "approval-visual-racing",
        name: "RacingGame local browser",
        entryUrl: "http://localhost:5173/",
        allowedOrigins: ["http://localhost:5173"],
        inputCapabilities: ["keyboard", "pointer"],
        controlTimingClass: "turn-based",
        entryRequirements: "none",
        sandboxProfile: "transient-browser-profile",
        capturePolicy: "screenshots-only-redact-or-refuse",
        limits: {
            episodeCount: 1,
            maxStepsPerEpisode: 80,
            wallTimeMs: 120_000,
            smartRequestsPerEpisode: 30,
            smartTokensPerEpisode: 25_000,
            screenshotCountPerEpisode: 160,
            artifactBytesPerEpisode: 64 * 1024 * 1024
        },
        approvedAt: "2026-10-16T00:00:00.000Z",
        approvedBy: "operator-1",
        revokedAt: null,
        revokedBy: null,
        revocationReason: null
    };
    const revokedTarget: WorkspaceVisualPlaytestTargetApproval = {
        ...target,
        targetId: "old-racing-game-local",
        approvalId: "approval-visual-racing-old",
        name: "Revoked RacingGame target",
        revision: 2,
        revokedAt: "2026-10-17T00:00:00.000Z",
        revokedBy: "operator-1",
        revocationReason: "Approval withdrawn."
    };
    const continuousTarget: WorkspaceVisualPlaytestTargetApproval = {
        ...target,
        targetId: "continuous-game-local",
        approvalId: "approval-visual-continuous",
        name: "Continuous browser game",
        controlTimingClass: "continuous"
    };
    const gatedTarget: WorkspaceVisualPlaytestTargetApproval = {
        ...target,
        targetId: "gated-game-local",
        approvalId: "approval-visual-gated",
        name: "Gated browser game",
        entryRequirements: "consent-or-age-screen"
    };
    const smartDirectAvailable = isSmartDirectVisualPolicyAvailable();
    const response = await callPlaytestingCapabilities(
        { actor: "viewer-1", role: "viewer" },
        {
            runControl,
            visualTargetRepository: {
                list: () => [target, continuousTarget, gatedTarget, revokedTarget]
            }
        }
    );
    assert.equal(response.status, 200);
    assert.match(String(response.body.capabilityRevision), /^[a-f\d]{64}$/u);
    const modes = response.body.modeReadiness as {
        readonly "adapter-accelerated": { readonly status: string };
        readonly "autonomous-visual": {
            readonly status: string;
            readonly targetStore: string;
            readonly targets: readonly {
                readonly target: WorkspaceVisualPlaytestTargetApproval;
                readonly eligibility: string;
                readonly reasons: readonly { readonly code: string }[];
            }[];
            readonly policies: readonly {
                readonly policyId: string;
                readonly status: string;
                readonly reasons: readonly { readonly code: string }[];
            }[];
            readonly reasons: readonly { readonly code: string }[];
        };
    };
    assert.equal(modes["adapter-accelerated"].status, "check-required");
    assert.equal(modes["autonomous-visual"].targetStore, "available");
    const visualDriverAvailable = isPlaytestVisualBrowserDriverAvailable();
    resetOneJevLocalPolicyAvailabilityCache();
    const oneJevAvailable = await isOneJevLocalVisualPolicyAvailable();
    // The mode can run when at least one decision backend can be reached, so
    // the mode's own status follows the driver and the backends as a group. A
    // backend that is down is a fact about that backend, and it is reported on
    // the backend's own readiness rather than as a reason against the mode.
    const aBackendIsReachable = smartDirectAvailable || oneJevAvailable;
    assert.equal(modes["autonomous-visual"].status, visualDriverAvailable && aBackendIsReachable ? "check-required" : "unavailable");
    assert.equal(
        modes["autonomous-visual"].reasons.some((reason) => reason.code === "visual-driver-unavailable"),
        !visualDriverAvailable
    );
    assert.equal(
        modes["autonomous-visual"].reasons.some((reason) => reason.code === "visual-policy-unavailable"),
        !aBackendIsReachable
    );
    const smartDirectPolicy = modes["autonomous-visual"].policies.find((policy) => policy.policyId === "smart-direct");
    assert.ok(smartDirectPolicy, "the mode must report the Smart-direct route");
    assert.equal(
        smartDirectPolicy.reasons.some((reason) => reason.code === "smart-direct-policy-unavailable"),
        !smartDirectAvailable
    );
    assert.equal(smartDirectPolicy.status, smartDirectAvailable ? "ready" : "unavailable");
    assert.deepEqual(
        modes["autonomous-visual"].targets.map((entry) => entry.target.targetId),
        ["racing-game-local", "continuous-game-local", "gated-game-local"]
    );
    assert.deepEqual(
        modes["autonomous-visual"].targets.map((entry) => entry.eligibility),
        ["supported", "unsupported", "unsupported"]
    );
    assert.deepEqual(modes["autonomous-visual"].targets[0]?.reasons, [], "an unsupported sibling target does not poison the supported target");
    assert.ok(modes["autonomous-visual"].targets[1]?.reasons.some((reason) => reason.code === "visual-control-timing-unsupported"));
    assert.ok(modes["autonomous-visual"].targets[2]?.reasons.some((reason) => reason.code === "visual-target-setup-required"));
    assert.ok(
        modes["autonomous-visual"].reasons.every(
            (reason) => reason.code !== "visual-control-timing-unsupported" && reason.code !== "visual-target-setup-required"
        ),
        "target-local limitations are not reported as workspace-wide blockers"
    );
    const operatorResponse = await callPlaytestingCapabilities(
        { actor: "operator-1", role: "operator" },
        {
            runControl,
            visualTargetRepository: {
                list: () => [target, continuousTarget, gatedTarget]
            }
        }
    );
    assert.equal(operatorResponse.status, 200);
    const operatorModes = operatorResponse.body.modeReadiness as {
        readonly "autonomous-visual": {
            readonly status: string;
            readonly reasons: readonly unknown[];
        };
    };
    assert.equal(operatorModes["autonomous-visual"].status, visualDriverAvailable && smartDirectAvailable ? "ready" : "unavailable");
    assert.equal(
        operatorModes["autonomous-visual"].reasons.some((reason) => (reason as { readonly code?: string }).code === "visual-driver-unavailable"),
        !visualDriverAvailable
    );

    const noEligibleTarget = await callPlaytestingCapabilities(
        { actor: "viewer-1", role: "viewer" },
        {
            runControl,
            visualTargetRepository: {
                list: () => [continuousTarget, gatedTarget]
            }
        }
    );
    const noEligibleReadiness = noEligibleTarget.body.modeReadiness as {
        readonly "autonomous-visual": {
            readonly reasons: readonly { readonly code: string }[];
        };
    };
    assert.ok(
        noEligibleReadiness["autonomous-visual"].reasons.some((reason) => reason.code === "visual-targets-unsupported"),
        "the mode refuses when every approved target is locally unsupported"
    );

    const unreadable = await callPlaytestingCapabilities(
        { actor: "viewer-1", role: "viewer" },
        {
            runControl,
            visualTargetRepository: {
                list() {
                    throw new Error("synthetic storage failure");
                }
            }
        }
    );
    assert.equal(unreadable.status, 200);
    assert.notEqual(
        unreadable.body.capabilityRevision,
        response.body.capabilityRevision,
        "readiness changes must invalidate a launch's observed capability revision"
    );
    const unavailableModes = unreadable.body.modeReadiness as {
        readonly "adapter-accelerated": { readonly status: string };
        readonly "autonomous-visual": {
            readonly status: string;
            readonly targetStore: string;
            readonly targets: readonly unknown[];
            readonly reasons: readonly { readonly code: string }[];
        };
    };
    assert.equal(unavailableModes["adapter-accelerated"].status, "check-required");
    assert.equal(unavailableModes["autonomous-visual"].targetStore, "unavailable");
    assert.deepEqual(unavailableModes["autonomous-visual"].targets, []);
    assert.ok(unavailableModes["autonomous-visual"].reasons.some((reason) => reason.code === "visual-target-store-unavailable"));
});

test("default workspace-scoped Playtesting reads share and reuse schema initialization", async (t) => {
    let isFailSchemaInitialization = true;
    const clickHouseCalls: { query: string; workspaceId: string | null }[] = [];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
        const url = new URL(String(input));
        const query = url.searchParams.get("query") ?? "";
        clickHouseCalls.push({
            query,
            workspaceId: url.searchParams.get("param_workspaceId")
        });
        if (isFailSchemaInitialization && /^(?:CREATE TABLE|ALTER TABLE)/iu.test(query.trim())) {
            return new Response("ClickHouse unavailable", { status: 503 });
        }
        return new Response(query.toLowerCase().includes("count(") ? '{"total":"0"}\n' : "", { status: 200 });
    });

    const callDefaultRepository = async () => {
        const url = `/control/playtesting/reviews?workspaceId=${encodeURIComponent(WORKSPACE)}`;
        const response = responseRecorder();
        await didHandlePlaytestingControlApiRequest(
            request("GET", url),
            response as unknown as ServerResponse,
            new URL(url, "http://127.0.0.1").pathname,
            { actor: "console-viewer", role: "viewer" },
            { readWorkspaceCatalog: catalog }
        );
        return {
            status: response.statusCode,
            body: JSON.parse(response.body ?? "{}") as Record<string, unknown>
        };
    };
    const initializing = await callDefaultRepository();
    assert.equal(initializing.status, 503);
    assert.equal((initializing.body.error as { code: string }).code, "autodev_control_playtesting_source_initializing");
    await assert.rejects(warmupDefaultPlaytestingRepository());

    assert.equal(defaultPlaytestingRepositoryReadiness(), "unavailable");
    const failedSchemaCallCount = clickHouseCalls.filter((statement) => /^(?:CREATE TABLE|ALTER TABLE)/iu.test(statement.query.trim())).length;
    const unavailableRead = await callDefaultRepository();
    assert.equal(unavailableRead.status, 503);
    assert.equal((unavailableRead.body.error as { code: string }).code, "autodev_control_playtesting_source_unavailable");
    assert.equal(
        clickHouseCalls.filter((statement) => /^(?:CREATE TABLE|ALTER TABLE)/iu.test(statement.query.trim())).length,
        failedSchemaCallCount,
        "a viewer resource read must not restart failed schema DDL"
    );

    isFailSchemaInitialization = false;
    startDefaultPlaytestingRepositoryWarmup();
    assert.equal(defaultPlaytestingRepositoryReadiness(), "initializing");
    await warmupDefaultPlaytestingRepository();

    const reviews = await callDefaultRepository();

    assert.equal(reviews.status, 200);
    const schemaCalls = clickHouseCalls.filter((statement) => /^(?:CREATE TABLE|ALTER TABLE)/iu.test(statement.query.trim()));
    assert.ok(schemaCalls.length > 0, "the explicit retry provisions the Data schema");
    const workspaceReads = clickHouseCalls.filter(
        (statement) =>
            /^SELECT/iu.test(statement.query.trim()) &&
            !statement.query.includes("JSONExtractString(payload_json, 'schema')") &&
            /playtest_/iu.test(statement.query)
    );
    assert.ok(workspaceReads.length > 0);
    assert.ok(workspaceReads.every((statement) => statement.workspaceId === WORKSPACE));

    const schemaCallCount = schemaCalls.length;
    const repeated = await callDefaultRepository();
    assert.equal(repeated.status, 200);
    assert.equal(
        clickHouseCalls.filter((statement) => /^(?:CREATE TABLE|ALTER TABLE)/iu.test(statement.query.trim())).length,
        schemaCallCount,
        "later reads reuse the successfully initialized schema"
    );
});

test("canonical Playtesting operations preserve authenticated actor and workspace policy", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-playtesting-operation-api-"));
    const workspaceRoot = path.join(root, "repo", "config");
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(
        path.join(workspaceRoot, "workspaces.json"),
        JSON.stringify({
            schema: "autodev-workspaces-v1",
            workspaces: [{ id: WORKSPACE, baseBranch: "main", enabled: true, agentRoles: null }]
        }),
        "utf8"
    );
    const environmentBefore = {
        token: process.env.AUTODEV_CONTROL_API_TOKEN,
        viewers: process.env.AUTODEV_CONTROL_VIEWERS,
        operators: process.env.AUTODEV_CONTROL_OPERATORS,
        repositoryRoot: process.env.AUTODEV_REPO_ROOT
    };
    const token = "p".repeat(64);
    process.env.AUTODEV_CONTROL_API_TOKEN = token;
    process.env.AUTODEV_CONTROL_VIEWERS = "canonical-viewer";
    process.env.AUTODEV_CONTROL_OPERATORS = "canonical-operator";
    process.env.AUTODEV_REPO_ROOT = path.join(root, "repo");

    const calls: Array<{ readonly operation: string; readonly actor: string; readonly role: string; readonly workspaceId: string }> = [];
    let cancelCalls = 0;
    const basePlaytestingRunControl = runControlFixture();
    const playtestingRunControl = {
        ...basePlaytestingRunControl,
        getCapabilities: async (session: { readonly actor: string; readonly role: string }, workspaceId: string) => {
            calls.push({ operation: "capabilities", actor: session.actor, role: session.role, workspaceId });
            return basePlaytestingRunControl.getCapabilities(session as PlaytestMcpSession, workspaceId);
        },
        listActiveRuns: async (session: { readonly actor: string; readonly role: string }, workspaceId: string) => {
            calls.push({ operation: "list", actor: session.actor, role: session.role, workspaceId });
            return [{ batchId: "batch-operation-1" }];
        },
        cancelRun: async () => {
            cancelCalls += 1;
            return null as never;
        }
    } as unknown as PlaytestRunControl;

    const invoke = async (
        url: string,
        actor?: string,
        body?: unknown
    ): Promise<{ readonly status: number; readonly headers: Record<string, string | number>; readonly body: Record<string, unknown> }> => {
        const headers = {
            host: "127.0.0.1",
            ...(actor !== undefined && {
                authorization: `Bearer ${token}`,
                "x-autodev-actor": actor
            }),
            ...(body !== undefined && { "content-type": "application/json" })
        };
        const incoming = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), {
            method: "POST",
            url,
            headers
        }) as IncomingMessage;
        const response = responseRecorder();
        await didHandleControlApiRequest(incoming, response as unknown as ServerResponse, new URL(url, "http://127.0.0.1").pathname, {
            repositoryRoot: path.join(root, "repo"),
            playtestingRunControl
        });
        return {
            status: response.statusCode,
            headers: response.headers,
            body: JSON.parse(response.body ?? "{}") as Record<string, unknown>
        };
    };

    try {
        const capabilitiesPath = "/control/operations/playtesting/capabilities";
        const activeRunsPath = "/control/operations/playtesting/activeRuns";
        const unauthenticatedCapabilities = await invoke(capabilitiesPath, undefined, { workspaceId: WORKSPACE });
        assert.equal(unauthenticatedCapabilities.status, 401);

        const capabilities = await invoke(capabilitiesPath, "canonical-viewer", { workspaceId: WORKSPACE });
        assert.equal(capabilities.status, 200);
        assert.equal(capabilities.headers["cache-control"], "no-store");
        const capabilityData = capabilities.body.data as Record<string, unknown>;
        assert.equal(capabilityData.workspaceId, WORKSPACE);
        assert.equal(capabilityData.operatorActionsAvailable, false);
        assert.equal(calls.length, 1);
        assert.match(calls[0]!.actor, /^control-api:[a-f0-9]{64}$/u);
        assert.equal(calls[0]!.role, "control-viewer");
        assert.equal(calls[0]!.workspaceId, WORKSPACE);

        const unauthenticatedRuns = await invoke(activeRunsPath, undefined, { workspaceId: WORKSPACE });
        assert.equal(unauthenticatedRuns.status, 401);

        const read = await invoke(activeRunsPath, "canonical-viewer", { workspaceId: WORKSPACE });
        assert.equal(read.status, 200);
        assert.equal(read.headers["cache-control"], "no-store");
        assert.deepEqual(read.body.data, { runs: [{ batchId: "batch-operation-1" }] });
        assert.equal(calls.length, 2);
        assert.equal(calls[1]!.operation, "list");
        assert.match(calls[1]!.actor, /^control-api:[a-f0-9]{64}$/u);
        assert.equal(calls[1]!.role, "control-viewer");
        assert.equal(calls[1]!.workspaceId, WORKSPACE);

        // An unregistered workspace is the caller's error: a typed 404, not a server failure.
        for (const operationPath of [activeRunsPath, capabilitiesPath]) {
            const crossWorkspace = await invoke(operationPath, "canonical-viewer", { workspaceId: "other/game" });
            assert.equal(crossWorkspace.status, 404, operationPath);
            assert.equal((crossWorkspace.body.error as { code?: string }).code, "autodev_control_playtesting_workspace_not_found");
        }
        assert.equal(calls.length, 2, "unconfigured workspaces are rejected before run-control access");

        const mutation = await invoke("/control/operations/playtesting/cancel", "canonical-viewer", {
            workspaceId: WORKSPACE,
            batchId: "batch-operation-1"
        });
        assert.equal(mutation.status, 403);
        assert.equal(cancelCalls, 0, "canonical read-only gateway policy blocks viewer mutation before the handler");
    } finally {
        if (environmentBefore.token === undefined) delete process.env.AUTODEV_CONTROL_API_TOKEN;
        else process.env.AUTODEV_CONTROL_API_TOKEN = environmentBefore.token;
        if (environmentBefore.viewers === undefined) delete process.env.AUTODEV_CONTROL_VIEWERS;
        else process.env.AUTODEV_CONTROL_VIEWERS = environmentBefore.viewers;
        if (environmentBefore.operators === undefined) delete process.env.AUTODEV_CONTROL_OPERATORS;
        else process.env.AUTODEV_CONTROL_OPERATORS = environmentBefore.operators;
        if (environmentBefore.repositoryRoot === undefined) delete process.env.AUTODEV_REPO_ROOT;
        else process.env.AUTODEV_REPO_ROOT = environmentBefore.repositoryRoot;
        rmSync(root, { recursive: true, force: true });
    }
});

test("Playtesting run credentials cannot authorize cross-session analysis", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-playtesting-scoped-api-"));
    const workspaceRoot = path.join(root, "repo", "config");
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(
        path.join(workspaceRoot, "workspaces.json"),
        JSON.stringify({
            schema: "autodev-workspaces-v1",
            workspaces: [{ id: WORKSPACE, baseBranch: "main", enabled: true, agentRoles: null }]
        }),
        "utf8"
    );
    const environmentKeys = [
        "AUTODEV_CONTROL_API_TOKEN",
        "AUTODEV_CONTROL_API_VIEWERS",
        "AUTODEV_CONTROL_API_OPERATORS",
        "AUTODEV_CONTROL_VIEWERS",
        "AUTODEV_CONTROL_OPERATORS",
        "AUTODEV_PLAYTEST_CONTROL_API_TOKEN",
        "AUTODEV_PLAYTEST_CONTROL_API_ACTOR",
        "AUTODEV_PLAYTEST_CONTROL_API_ROLE",
        "AUTODEV_OPENLIT_SECRET_FILE",
        "AUTODEV_PLAYTEST_ANALYST_CONTROL_API_TOKEN"
    ] as const;
    const previous = new Map(environmentKeys.map((key) => [key, process.env[key]]));
    try {
        process.env.AUTODEV_CONTROL_API_TOKEN = "console-control-secret";
        process.env.AUTODEV_CONTROL_VIEWERS = "";
        process.env.AUTODEV_CONTROL_OPERATORS = "console-operator";
        const runnerSecretFile = path.join(root, "openlit-secrets.env");
        writeFileSync(runnerSecretFile, "AUTODEV_PLAYTEST_CONTROL_API_TOKEN=scoped-playtest-secret\n", { mode: 0o600 });
        process.env.AUTODEV_OPENLIT_SECRET_FILE = runnerSecretFile;
        delete process.env.AUTODEV_PLAYTEST_CONTROL_API_TOKEN;
        delete process.env.AUTODEV_PLAYTEST_CONTROL_API_ACTOR;
        delete process.env.AUTODEV_PLAYTEST_CONTROL_API_ROLE;
        process.env.AUTODEV_PLAYTEST_ANALYST_CONTROL_API_TOKEN = "analyst-scoped-secret";
        const session = {
            workspaceId: WORKSPACE,
            role: "playtester",
            actor: "agent-1",
            taskId: "task-1",
            runId: "run-1"
        };
        const delegatedCalls: unknown[] = [];
        const delegatedRunControl = runControlFixture(delegatedCalls);
        const capabilities = await callPlaytestingCapabilities(
            { actor: "autodev-playtester-runtime", role: "operator" },
            { runControl: delegatedRunControl },
            session
        );
        const capabilityRevision = String(capabilities.body.capabilityRevision);
        const scopedRequest = runRequest(
            "POST",
            "/control/operations/playtesting/run",
            {
                launchRequest: batchLaunch({
                    workspaceId: WORKSPACE,
                    capabilityRevision,
                    assignments: [{ scenario: "tutorial", policy: "random", seed: "scoped-token-seed" }]
                })
            }
        );
        scopedRequest.headers = {
            host: "127.0.0.1",
            authorization: "Bearer scoped-playtest-secret",
            "content-type": "application/json",
            "x-autodev-playtest-session": Buffer.from(JSON.stringify(session)).toString("base64url")
        };
        const runResponse = responseRecorder();
        await didHandleControlApiRequest(scopedRequest, runResponse as unknown as ServerResponse, "/control/operations/playtesting/run", {
            repositoryRoot: path.join(root, "repo"),
            playtestingRunControl: delegatedRunControl
        });
        assert.equal(runResponse.statusCode, 200);
        assert.equal(delegatedCalls.filter((entry) => (entry as { operation?: string }).operation === "start").length, 1);

        const analystSession = {
            workspaceId: WORKSPACE,
            role: "playtest-analyst",
            actor: "analyst-1",
            taskId: "analysis-task-1",
            runId: "analysis-run-1"
        };
        const analystRequest = runRequest("POST", "/control/operations/playtesting/dispatchCrossSessionReview", {
            workspaceId: WORKSPACE,
            episodeIds: ["episode-1"]
        });
        analystRequest.headers = {
            host: "127.0.0.1",
            authorization: "Bearer analyst-scoped-secret",
            "content-type": "application/json",
            "x-autodev-playtest-session": Buffer.from(JSON.stringify(analystSession)).toString("base64url")
        };
        const analystResponse = responseRecorder();
        await didHandleControlApiRequest(
            analystRequest,
            analystResponse as unknown as ServerResponse,
            "/control/operations/playtesting/dispatchCrossSessionReview",
            {
                repositoryRoot: path.join(root, "repo"),
                playtestingRunControl: runControlFixture(delegatedCalls)
            }
        );
        assert.equal(analystResponse.statusCode, 401);
        assert.equal(delegatedCalls.filter((entry) => (entry as { operation?: string }).operation === "start").length, 1);

        const consoleDispatchRequest = runRequest("POST", "/control/operations/playtesting/dispatchCrossSessionReview", {
            workspaceId: WORKSPACE,
            episodeIds: ["episode-1"]
        });
        consoleDispatchRequest.headers = {
            host: "127.0.0.1",
            authorization: "Bearer console-control-secret",
            "x-autodev-actor": "console-operator",
            "content-type": "application/json"
        };
        const consoleDispatchResponse = responseRecorder();
        await didHandleControlApiRequest(
            consoleDispatchRequest,
            consoleDispatchResponse as unknown as ServerResponse,
            "/control/operations/playtesting/dispatchCrossSessionReview",
            {
                repositoryRoot: path.join(root, "repo"),
                playtestingRunControl: runControlFixture(delegatedCalls)
            }
        );
        assert.equal(consoleDispatchResponse.statusCode, 200);
        assert.deepEqual(
            delegatedCalls.find((entry) => (entry as { operation?: string }).operation === "analyst-dispatch"),
            {
                operation: "analyst-dispatch",
                session: {
                    workspaceId: WORKSPACE,
                    role: "operator",
                    actor: `control-api:${createHash("sha256").update("console-operator").digest("hex")}`
                },
                workspaceId: WORKSPACE,
                episodeIds: ["episode-1"]
            }
        );

        const analystCannotUseRunnerCredential = runRequest(
            "POST",
            "/control/operations/playtesting/run",
            {
                launchRequest: batchLaunch({
                    workspaceId: WORKSPACE,
                    assignments: [{ scenario: "tutorial", policy: "random", seed: "analyst-run-denied" }]
                })
            }
        );
        analystCannotUseRunnerCredential.headers = {
            host: "127.0.0.1",
            authorization: "Bearer analyst-scoped-secret",
            "content-type": "application/json",
            "x-autodev-playtest-session": Buffer.from(JSON.stringify(analystSession)).toString("base64url")
        };
        const analystRunDenied = responseRecorder();
        await didHandleControlApiRequest(
            analystCannotUseRunnerCredential,
            analystRunDenied as unknown as ServerResponse,
            "/control/operations/playtesting/run",
            {
                repositoryRoot: path.join(root, "repo"),
                playtestingRunControl: runControlFixture(delegatedCalls)
            }
        );
        assert.equal(analystRunDenied.statusCode, 401);
        assert.equal(delegatedCalls.length, 5);

        const missingSessionResponse = responseRecorder();
        const missingSessionRequest = runRequest(
            "POST",
            "/control/playtesting/runs",
            batchLaunch({
                workspaceId: WORKSPACE,
                assignments: [{ scenario: "tutorial", policy: "random", seed: "missing-session" }]
            })
        );
        missingSessionRequest.headers = {
            host: "127.0.0.1",
            authorization: "Bearer scoped-playtest-secret",
            "content-type": "application/json"
        };
        await didHandleControlApiRequest(missingSessionRequest, missingSessionResponse as unknown as ServerResponse, "/control/playtesting/runs", {
            repositoryRoot: path.join(root, "repo"),
            playtestingRunControl: runControlFixture(delegatedCalls)
        });
        assert.equal(missingSessionResponse.statusCode, 401);
        assert.equal(delegatedCalls.length, 5);

        const escalatedSessionRequest = runRequest(
            "POST",
            "/control/operations/playtesting/run",
            {
                launchRequest: batchLaunch({
                    workspaceId: WORKSPACE,
                    assignments: [{ scenario: "tutorial", policy: "random", seed: "escalated-role" }]
                })
            }
        );
        escalatedSessionRequest.headers = {
            host: "127.0.0.1",
            authorization: "Bearer scoped-playtest-secret",
            "content-type": "application/json",
            "x-autodev-playtest-session": Buffer.from(JSON.stringify({ ...session, role: "root" })).toString("base64url")
        };
        const escalated = responseRecorder();
        await didHandleControlApiRequest(escalatedSessionRequest, escalated as unknown as ServerResponse, "/control/operations/playtesting/run", {
            repositoryRoot: path.join(root, "repo"),
            playtestingRunControl: runControlFixture(delegatedCalls)
        });
        assert.equal(escalated.statusCode, 403);
        assert.equal(delegatedCalls.length, 5);

        const forbiddenSurface = responseRecorder();
        await didHandleControlApiRequest(
            Object.assign(Readable.from([]), {
                method: "GET",
                url: `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDERS_OPERATION_NAME}`,
                headers: {
                    host: "127.0.0.1",
                    authorization: "Bearer scoped-playtest-secret",
                    "x-autodev-actor": "agent-1"
                }
            }) as unknown as IncomingMessage,
            forbiddenSurface as unknown as ServerResponse,
            `${CONTROL_API_OPERATIONS_PATH}/${CONTROL_API_PROVIDERS_OPERATION_NAME}`
        );
        assert.equal(forbiddenSurface.statusCode, 401);
        assert.equal(
            (
                JSON.parse(forbiddenSurface.body ?? "{}") as {
                    error?: { code?: string };
                }
            ).error?.code,
            "autodev_control_api_unauthorized"
        );
    } finally {
        for (const key of environmentKeys) {
            const value = previous.get(key);
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        rmSync(root, { recursive: true, force: true });
    }
});


test("episode windows are workspace-bound, integrity-checked, and step-filtered", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-playtesting-window-"));
    try {
        const store = new PlaytestArtifactStore({
            workspaceId: WORKSPACE,
            rootDirectory: root
        });
        const written = store.writeWindow({
            entries: [
                { type: "step", step: 0, actionId: "advance" },
                { type: "event", event: { step: 1, eventId: "event-1" } },
                { type: "step", step: 8, actionId: "finish" }
            ]
        });
        const episode = {
            episodeId: "episode-window",
            trace: { kind: "replay-segment", id: written.reference.artifactId }
        };
        const repository = readRepository({
            getEpisode: async () => episode as never
        });
        const response = await call(
            `/control/playtesting/episodes/episode-window/windows/${written.reference.artifactId}?workspaceId=${encodeURIComponent(WORKSPACE)}&startStep=1&endStep=4`,
            { repository, artifactStoreForWorkspace: () => store }
        );
        assert.equal(response.status, 200);
        assert.deepEqual(response.body.entries, [{ type: "event", event: { step: 1, eventId: "event-1" } }]);
        assert.equal(response.body.sourceLineCount, 3);
        assert.equal(response.body.omittedLineCount, 2);

        const unlinked = await call(
            `/control/playtesting/episodes/episode-window/windows/other-window?workspaceId=${encodeURIComponent(WORKSPACE)}&startStep=1&endStep=4`,
            { repository, artifactStoreForWorkspace: () => store }
        );
        assert.equal(unlinked.status, 404);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("episode window API rejects invalid or oversized ranges before reading artifacts", async () => {
    let reads = 0;
    const response = await call(
        `/control/playtesting/episodes/episode-window/windows/window-1?workspaceId=${encodeURIComponent(WORKSPACE)}&startStep=0&endStep=4096`,
        {
            repository: readRepository({
                getEpisode: async () => {
                    reads += 1;
                    return null;
                }
            })
        }
    );
    assert.equal(response.status, 400);
    assert.equal(reads, 0);
});

test("frame API serves only linked, bounded, signature-checked raster images", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "autodev-playtesting-frame-"));
    try {
        const store = new PlaytestArtifactStore({
            workspaceId: WORKSPACE,
            rootDirectory: root
        });
        const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
        const written = store.writeArtifact({
            mediaType: "image/png",
            bytes: imageBytes
        });
        const episode = {
            episodeId: "episode-frame",
            frames: [{ kind: "frame", id: written.reference.artifactId, frameIndex: 0 }]
        };
        const repository = readRepository({
            getEpisode: async () => episode as never
        });
        const response = responseRecorder();
        await didHandlePlaytestingControlApiRequest(
            request(
                "GET",
                `/control/playtesting/episodes/episode-frame/media/${written.reference.artifactId}?workspaceId=${encodeURIComponent(WORKSPACE)}`
            ),
            response as unknown as ServerResponse,
            `/control/playtesting/episodes/episode-frame/media/${written.reference.artifactId}`,
            { actor: "console-viewer", role: "viewer" },
            {
                readWorkspaceCatalog: catalog,
                repository,
                artifactStoreForWorkspace: () => store
            }
        );
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers["content-type"], "image/png");
        assert.equal(response.headers["x-content-type-options"], "nosniff");
        assert.equal(response.headers["content-length"], imageBytes.byteLength);

        const unlinked = responseRecorder();
        await didHandlePlaytestingControlApiRequest(
            request("GET", `/control/playtesting/episodes/episode-frame/media/unlinked-frame?workspaceId=${encodeURIComponent(WORKSPACE)}`),
            unlinked as unknown as ServerResponse,
            "/control/playtesting/episodes/episode-frame/media/unlinked-frame",
            { actor: "console-viewer", role: "viewer" },
            {
                readWorkspaceCatalog: catalog,
                repository,
                artifactStoreForWorkspace: () => store
            }
        );
        assert.equal(unlinked.statusCode, 404);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});


