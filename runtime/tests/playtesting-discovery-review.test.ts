import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
    assertPlaytestDiscoverySessionReview,
    canonicalPlaytestJson,
    computePlaytestObservationalMeasures,
    type PlaytestArtifactReference,
    type PlaytestBatch,
    type PlaytestDiscoveryEvidencePacket,
    type PlaytestDiscoverySessionReview,
    type PlaytestEpisode,
    PLAYTESTS_ANALYST_ROLE,
    PLAYTESTS_DISCOVERY_CONTROL_NAME_MAX_LENGTH,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE
} from "@simulatorlife/autodev-core";
import type { WorkspaceCatalogRead } from "@simulatorlife/autodev-data";

import type { PlaytestAnalystProcess, PlaytestAnalystProcessInput, PlaytestAnalystProcessResult } from "../src/playtesting/analyst-process.ts";
import { PlaytestArtifactStore } from "../src/playtesting/artifact-store.ts";
import { preparePlaytestDiscoveryEvidencePacket } from "../src/playtesting/discovery-review.ts";
import { createPlaytestRunControl, type PlaytestingRepositoryOps, type PlaytestMcpSession } from "../src/playtesting/run-control.ts";
import { createPlaytestMcpServer } from "./support/playtesting-mcp.ts";
import { visualBatchRecord, visualEpisodeRecord } from "./support/playtesting-visual-records.ts";

const WORKSPACE = "SimulatorLife/RacingGame";
const BATCH_ID = "batch-0123456789abcdef-rest";
const ASSIGNMENT_ID = "vis-assign-1";
const EPISODE_ID = "ep-0123456789abcdef-vis-assign-1";
const NOW = "2026-10-17T12:00:00.000Z";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jr0sAAAAASUVORK5CYII=", "base64");

function visualBatch(areasOfFocus: string | null = "Inspect race setup choices."): PlaytestBatch {
    return visualBatchRecord({ workspaceId: WORKSPACE, batchId: BATCH_ID, assignmentIds: [ASSIGNMENT_ID], areasOfFocus });
}

function visualEpisode(traceId: string, frameId: string): PlaytestEpisode {
    return visualEpisodeRecord({
        workspaceId: WORKSPACE,
        batchId: BATCH_ID,
        assignmentId: ASSIGNMENT_ID,
        overrides: {
            episodeId: EPISODE_ID,
            trace: { kind: "replay-segment", id: traceId },
            frames: [{ kind: "frame", id: frameId, step: 0, frameIndex: 0 }]
        }
    });
}

function catalog(): WorkspaceCatalogRead {
    return {
        status: "valid",
        workspaces: [
            {
                id: WORKSPACE,
                baseBranch: "main",
                enabled: true,
                agentRoles: null
            }
        ]
    } as WorkspaceCatalogRead;
}

function mcpResult(result: { readonly content?: readonly { readonly text?: string }[]; readonly isError?: boolean }): unknown {
    const text = result.content?.[0]?.text;
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

/**
A one-step visual trace and its frame, written for session `index`.
*/
function writeRacingTrace(
    artifacts: PlaytestArtifactStore,
    index: number
): { readonly trace: PlaytestArtifactReference; readonly frame: PlaytestArtifactReference } {
    const frame = artifacts.writeArtifact({
        artifactId: `frame-racing-${String(index)}`,
        mediaType: "image/png",
        bytes: PNG
    }).reference;
    const trace = artifacts.writeWindow({
        artifactId: `trace-racing-${String(index)}`,
        entries: [
            {
                step: 0,
                phaseId: "race-setup",
                revisionBefore: 0,
                revisionAfter: 1,
                observationVisibility: "visual-only",
                visibleObservation: {
                    capturedAt: NOW,
                    viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
                    privacyState: "clear",
                    controls: [
                        {
                            controlId: "btn-stage",
                            role: "button",
                            name: "Stage 1",
                            bounds: { x: 20, y: 20, width: 120, height: 40 },
                            enabled: true,
                            focused: false
                        }
                    ],
                    warnings: [],
                    phase: "race-setup",
                    progress: null
                },
                legalActionIds: ["btn-stage"],
                selectedActionId: "btn-stage",
                preActionPrediction: {
                    intention: "Inspect the visible stage choice.",
                    predictedVisibleEffect: "The stage choice remains visible.",
                    reasonCode: "explore"
                },
                authoritativeOutcome: {
                    status: "dispatched",
                    actionKind: "activate-control",
                    observationId: `obs-racing-${String(index)}`,
                    actionDetail: { controlId: "btn-stage" },
                    dispatchedAt: "2026-10-17T12:00:02.000Z",
                    receiptAt: "2026-10-17T12:00:02.001Z",
                    refusalReason: null
                },
                events: [],
                frameRefs: [
                    {
                        kind: "frame",
                        id: frame.artifactId,
                        step: 0,
                        frameIndex: 0
                    }
                ]
            }
        ]
    }).reference;
    return { trace, frame };
}

test("visual discovery dispatch prepares one packet and stores only hypothesis review", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "playtest-discovery-review-"));
    const artifacts = new PlaytestArtifactStore({
        rootDirectory: root,
        workspaceId: WORKSPACE
    });
    const { trace, frame: frameReference } = writeRacingTrace(artifacts, 0);
    const episode = visualEpisode(trace.artifactId, frameReference.artifactId);
    const batch = visualBatch();
    let latestDiscoveryReview: unknown = null;
    let insertedDiscoveryReviewCount = 0;
    const repository = {
        getBatch: async () => batch,
        getEpisode: async () => episode,
        getLatestDiscoveryReviewForEpisode: async () => latestDiscoveryReview as never,
        insertDiscoveryReview: async (record: unknown) => {
            insertedDiscoveryReviewCount += 1;
            latestDiscoveryReview = record;
        },
        listEpisodes: async () => ({
            rows: [episode],
            total: 1,
            nextCursor: null
        })
    } as unknown as PlaytestingRepositoryOps;
    const analystInputs: PlaytestAnalystProcessInput[] = [];
    const finishProcess: ((result: PlaytestAnalystProcessResult) => void)[] = [];
    const runControl = createPlaytestRunControl({
        artifactStoreForWorkspace: () => artifacts,
        playtestRepository: repository,
        readWorkspaceCatalog: catalog,
        launchAnalystProcess: (input) => {
            analystInputs.push(input);
            return {
                completion: new Promise((resolve) => {
                    finishProcess.push(resolve);
                }),
                terminate() {}
            } satisfies PlaytestAnalystProcess;
        }
    });

    try {
        const operatorSession: PlaytestMcpSession = {
            workspaceId: WORKSPACE,
            role: "operator",
            actor: "operator-1"
        };
        const dispatch = await runControl.dispatchAnalystReview(operatorSession, WORKSPACE, [episode.episodeId]);
        const dispatchedRun = dispatch.run;
        assert.ok(dispatchedRun);
        assert.equal(dispatchedRun.analysisKind, "discovery");
        assert.deepEqual(analystInputs[0]?.episodeIds, [episode.episodeId]);
        assert.equal(dispatch.packets.length, 1);
        const dispatchedPacket = dispatch.packets[0]!;
        assert.equal("analysisKind" in dispatchedPacket.packet, true);
        assert.equal(dispatch.packets[0]?.artifact.mediaType, PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE);

        const analystSession = {
            workspaceId: WORKSPACE,
            role: PLAYTESTS_ANALYST_ROLE,
            actor: "analyst-1",
            taskId: "analysis-task",
            runId: "analysis-run",
            analysisId: dispatchedRun.analysisId,
            selectedEpisodeIds: [episode.episodeId]
        };
        const mcp = createPlaytestMcpServer({
            sessionProvider: { current: () => analystSession },
            playtestRepository: repository,
            playtestRunControl: null,
            artifactStoreForWorkspace: () => artifacts,
            readWorkspaceCatalog: catalog
        });
        const prepare = await (mcp as any)._registeredTools["playtest.prepareReview"].handler({ episodeIds: [episode.episodeId] });
        const prepared = mcpResult(prepare) as {
            readonly packet: PlaytestDiscoveryEvidencePacket;
            readonly packetArtifact: PlaytestArtifactReference;
        };
        assert.equal(prepared.packet.analysisKind, "discovery");
        assert.equal(prepared.packet.packetId, dispatchedPacket.packet.packetId);
        assert.equal(prepared.packetArtifact.sha256, dispatchedPacket.artifact.sha256);
        assert.equal(prepared.packet.episodes[0]?.frames[0]?.frameId, frameReference.artifactId);
        assert.equal(
            prepared.packet.episodes[0]?.areasOfFocus,
            "Inspect race setup choices.",
            "Runtime-prepared discovery packet must propagate the manifest's operator focus."
        );
        assert.ok("playerSelfReport" in prepared.packet.episodes[0]!, "Runtime must bind the persisted episode report into the discovery packet.");
        assert.deepEqual(
            prepared.packet.episodes[0]!.playerSelfReport,
            episode.playerDebrief,
            "Runtime must preserve the exact Data-read self-report without reconstructing it from trace data."
        );

        const submission = {
            episodeIds: [episode.episodeId],
            packetId: prepared.packet.packetId,
            packetArtifactId: prepared.packetArtifact.artifactId,
            packetSha256: prepared.packetArtifact.sha256,
            chronologicalSummary: "The visible race setup displayed a stage selection that remained on screen.",
            observations: [
                {
                    hypothesisId: "obs-1",
                    status: "hypothesis",
                    text: "The race setup displayed a selectable Stage 1 button.",
                    evidenceRefs: [
                        {
                            kind: "frame",
                            id: frameReference.artifactId,
                            step: 0,
                            frameIndex: 0
                        }
                    ]
                }
            ],
            interpretations: [
                {
                    hypothesisId: "int-1",
                    status: "not-observed",
                    text: "The selected stage did not visibly advance to the race.",
                    evidenceRefs: [
                        {
                            kind: "frame",
                            id: frameReference.artifactId,
                            step: 0,
                            frameIndex: 0
                        }
                    ]
                }
            ],
            alternativeExplanations: [],
            crossSessionContext: [],
            experiments: []
        };
        const submit = await (mcp as any)._registeredTools["playtest.submitDiscoveryReview"].handler(submission);
        assert.equal(submit.isError, undefined);
        const review = mcpResult(submit) as PlaytestDiscoverySessionReview;
        assertPlaytestDiscoverySessionReview(review);
        assert.equal(review.status, "hypothesis");
        assert.equal(review.evidencePacket.packetId, prepared.packet.packetId);
        assert.equal(review.workspaceId, WORKSPACE);
        assert.deepEqual(review.episodes, [{ batchId: episode.batchId, episodeId: episode.episodeId }]);
        assert.deepEqual(review.measures, computePlaytestObservationalMeasures([episode]));
        assert.equal(insertedDiscoveryReviewCount, 1);

        const duplicate = await (mcp as any)._registeredTools["playtest.submitDiscoveryReview"].handler(submission);
        assert.equal(duplicate.isError, undefined);
        assert.equal((mcpResult(duplicate) as { readonly reviewId: string }).reviewId, review.reviewId);
        assert.equal(insertedDiscoveryReviewCount, 1);

        const strictSchema = (mcp as any)._registeredTools["playtest.submitDiscoveryReview"].inputSchema;
        assert.equal((await strictSchema.safeParseAsync({ ...submission, score: 9 })).success, false);
        finishProcess[0]?.({
            exitCode: 0,
            signal: null,
            timedOut: false,
            launchFailed: false,
            diagnostic: null
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        const status = await runControl.listAnalystReviewRuns(operatorSession, WORKSPACE);
        assert.equal(status.runs[0]?.status, "completed");
        assert.equal(status.runs[0]?.reviews[0]?.reviewId, review.reviewId);
    } finally {
        await runControl.shutdown();
        rmSync(root, { recursive: true, force: true });
    }
});

test("one analyst reviews sibling sessions as one packet and cites them together", async () => {
    // A dispatch of several sessions starts one analyst over one packet of
    // every session that can join it; a session that cannot gets a receipt.
    // The analyst's cross-session claims draw only on the packet's sessions,
    // and its one review is found from each of them.
    const root = mkdtempSync(path.join(tmpdir(), "playtest-discovery-review-"));
    const artifacts = new PlaytestArtifactStore({ rootDirectory: root, workspaceId: WORKSPACE });
    const assignmentIds = ["vis-assign-1", "vis-assign-2", "vis-assign-3"];
    const batch = visualBatchRecord({ workspaceId: WORKSPACE, batchId: BATCH_ID, assignmentIds, areasOfFocus: null });
    const sessions = assignmentIds.map((assignmentId, index) => {
        const { trace, frame } = writeRacingTrace(artifacts, index);
        const episode = visualEpisodeRecord({
            workspaceId: WORKSPACE,
            batchId: BATCH_ID,
            assignmentId,
            overrides: {
                trace: { kind: "replay-segment", id: trace.artifactId },
                frames: [{ kind: "frame", id: frame.artifactId, step: 0, frameIndex: 0 }]
            }
        });
        return { episode, frame };
    });
    const [first, second, reviewed] = sessions as [(typeof sessions)[number], (typeof sessions)[number], (typeof sessions)[number]];
    const episodes = new Map(sessions.map(({ episode }) => [episode.episodeId, episode]));
    const reviews = new Map<string, PlaytestDiscoverySessionReview>([
        [reviewed.episode.episodeId, { reviewId: "earlier-review" } as PlaytestDiscoverySessionReview]
    ]);
    const inserted: PlaytestDiscoverySessionReview[] = [];
    const repository = {
        getBatch: async () => batch,
        getEpisode: async (_workspaceId: string, episodeId: string) => episodes.get(episodeId) ?? null,
        getLatestDiscoveryReviewForEpisode: async (_workspaceId: string, episodeId: string) => reviews.get(episodeId) ?? null,
        insertDiscoveryReview: async (record: PlaytestDiscoverySessionReview) => {
            inserted.push(record);
            for (const { episodeId } of record.episodes) reviews.set(episodeId, record);
        }
    } as unknown as PlaytestingRepositoryOps;
    const analystInputs: PlaytestAnalystProcessInput[] = [];
    const runControl = createPlaytestRunControl({
        artifactStoreForWorkspace: () => artifacts,
        playtestRepository: repository,
        readWorkspaceCatalog: catalog,
        launchAnalystProcess: (input) => {
            analystInputs.push(input);
            return { completion: new Promise(() => {}), terminate() {} } satisfies PlaytestAnalystProcess;
        }
    });
    try {
        const operatorSession: PlaytestMcpSession = { workspaceId: WORKSPACE, role: "operator", actor: "operator-1" };
        const requested = [second.episode.episodeId, reviewed.episode.episodeId, first.episode.episodeId];
        const dispatch = await runControl.dispatchAnalystReview(operatorSession, WORKSPACE, requested);
        assert.ok(dispatch.run);
        assert.equal(analystInputs.length, 1, "one analyst reviews the packet");
        assert.deepEqual(analystInputs[0]?.episodeIds, [second.episode.episodeId, first.episode.episodeId]);
        assert.deepEqual(
            dispatch.receipts.map((receipt) => [receipt.episodeId, receipt.reason]),
            [[reviewed.episode.episodeId, "review-already-submitted"]]
        );
        assert.deepEqual(
            dispatch.packets.map((packet) => packet.episodeId),
            [second.episode.episodeId, first.episode.episodeId]
        );
        const [packet] = new Set(dispatch.packets.map((entry) => entry.packet));
        assert.ok(packet && dispatch.packets.every((entry) => entry.packet === packet), "the sessions share one packet");
        assert.deepEqual(
            packet.episodes.map((entry) => entry.episodeId),
            [first.episode.episodeId, second.episode.episodeId],
            "the packet holds its sessions in assignment order, whatever order they were requested in"
        );
        assert.equal(packet.measures.episodes, 2);
        assert.deepEqual(dispatch.budget[0]?.reserved, 2);
        await assert.rejects(
            async () => runControl.dispatchAnalystReview(operatorSession, WORKSPACE, [...requested, "ep-a", "ep-b"]),
            /between 1 and 4 distinct sessions/u
        );

        const mcp = createPlaytestMcpServer({
            sessionProvider: {
                current: () => ({
                    workspaceId: WORKSPACE,
                    role: PLAYTESTS_ANALYST_ROLE,
                    actor: "analyst-1",
                    taskId: "analysis-task",
                    runId: "analysis-run",
                    analysisId: dispatch.run!.analysisId,
                    selectedEpisodeIds: analystInputs[0]!.episodeIds
                })
            },
            playtestRepository: repository,
            playtestRunControl: null,
            artifactStoreForWorkspace: () => artifacts,
            readWorkspaceCatalog: catalog
        });
        const tools = (mcp as any)._registeredTools;
        const packetEpisodeIds = [first.episode.episodeId, second.episode.episodeId];
        const prepared = mcpResult(await tools["playtest.prepareReview"].handler({ episodeIds: packetEpisodeIds })) as {
            readonly packet: PlaytestDiscoveryEvidencePacket;
            readonly packetArtifact: PlaytestArtifactReference;
        };
        assert.equal(prepared.packet.packetId, packet.packetId);
        const unselected = await tools["playtest.prepareReview"].handler({ episodeIds: [reviewed.episode.episodeId] });
        assert.equal(unselected.isError, true, "the analyst reads no session outside its packet");

        const frameReference = (frame: PlaytestArtifactReference) => ({ kind: "frame", id: frame.artifactId, step: 0, frameIndex: 0 });
        const claim = (hypothesisId: string, text: string, evidenceReferences: readonly unknown[]) => ({
            hypothesisId,
            status: "hypothesis",
            text,
            evidenceRefs: evidenceReferences
        });
        const submission = (crossSessionEvidence: readonly unknown[]) => ({
            episodeIds: packetEpisodeIds.toReversed(),
            packetId: prepared.packet.packetId,
            packetArtifactId: prepared.packetArtifact.artifactId,
            packetSha256: prepared.packetArtifact.sha256,
            chronologicalSummary: "Both sessions opened on the race setup with a selectable Stage 1 button.",
            observations: [claim("obs-1", "The first session showed a selectable Stage 1 button.", [frameReference(first.frame)])],
            interpretations: [claim("int-1", "The second session showed the same choice.", [frameReference(second.frame)])],
            alternativeExplanations: [],
            crossSessionContext: [claim("cross-1", "Both sessions stopped at the same stage choice.", crossSessionEvidence)],
            experiments: []
        });
        const oneSided = await tools["playtest.submitDiscoveryReview"].handler(submission([frameReference(first.frame)]));
        assert.equal(oneSided.isError, true, "a cross-session claim cites two of the packet's sessions");
        const outside = await tools["playtest.submitDiscoveryReview"].handler(
            submission([frameReference(first.frame), frameReference(reviewed.frame)])
        );
        assert.equal(outside.isError, true, "a cross-session claim cites no session outside the packet");
        assert.equal(inserted.length, 0);

        const submitted = await tools["playtest.submitDiscoveryReview"].handler(
            submission([frameReference(first.frame), frameReference(second.frame)])
        );
        assert.equal(submitted.isError, undefined);
        const review = mcpResult(submitted) as PlaytestDiscoverySessionReview;
        assertPlaytestDiscoverySessionReview(review);
        assert.deepEqual(review.episodes, [
            { batchId: BATCH_ID, episodeId: first.episode.episodeId },
            { batchId: BATCH_ID, episodeId: second.episode.episodeId }
        ]);
        assert.deepEqual(review.measures, computePlaytestObservationalMeasures([first.episode, second.episode]));
        assert.equal(review.crossSessionContext.length, 1);
        // Each stored citation names the session that holds its evidence, so a
        // reader of either session links a sibling's frame to the sibling.
        assert.deepEqual(review.interpretations[0]?.evidenceRefs, [{ ...frameReference(second.frame), episodeId: second.episode.episodeId }]);
        assert.deepEqual(review.crossSessionContext[0]?.evidenceRefs, [
            { ...frameReference(first.frame), episodeId: first.episode.episodeId },
            { ...frameReference(second.frame), episodeId: second.episode.episodeId }
        ]);
        assert.deepEqual(inserted[0]?.crossSessionContext, review.crossSessionContext);
        assert.equal(inserted.length, 1, "one review covers the packet");
        assert.equal(reviews.get(second.episode.episodeId)?.reviewId, review.reviewId);
    } finally {
        await runControl.shutdown();
        rmSync(root, { recursive: true, force: true });
    }
});

test("analyst dispatch authorizes the caller and workspace before it reads the selection", async () => {
    // Nothing behind authorization may run: a request that gets that far
    // reaches the repository or the analyst launcher and fails the test.
    const unreachable = (): never => {
        throw new Error("dispatch went past authorization");
    };
    const repository = { getEpisode: unreachable, getBatch: unreachable } as unknown as PlaytestingRepositoryOps;
    const runControl = createPlaytestRunControl({
        artifactStoreForWorkspace: unreachable,
        playtestRepository: repository,
        readWorkspaceCatalog: catalog,
        launchAnalystProcess: unreachable
    });
    const tooMany = ["ep-1", "ep-2", "ep-3", "ep-4", "ep-5"];
    const repeated = ["ep-1", "ep-1"];
    const countError = /between 1 and 4 distinct sessions/u;
    const operator: PlaytestMcpSession = { workspaceId: WORKSPACE, role: "operator", actor: "operator-1" };

    // The run owner: a caller that is not an owner, or whose trusted session
    // identity is invalid, is refused for that, whatever it selected.
    for (const selection of [tooMany, repeated, []]) {
        await assert.rejects(
            async () => runControl.dispatchAnalystReview({ ...operator, role: PLAYTESTS_ANALYST_ROLE }, WORKSPACE, selection),
            /not available to the trusted session role/u
        );
        await assert.rejects(
            async () => runControl.dispatchAnalystReview({ ...operator, workspaceId: "not a workspace" }, WORKSPACE, selection),
            /session identity is invalid/u
        );
        await assert.rejects(async () => runControl.dispatchAnalystReview(operator, WORKSPACE, selection), countError);
    }

    // The operation: the workspace is authorized against the catalog before
    // the run owner sees the selection.
    const dispatchThrough = async (session: typeof operator, workspaceId: string, episodeIds: readonly string[]): Promise<string> => {
        const mcp = createPlaytestMcpServer({
            sessionProvider: { current: () => session },
            playtestRepository: repository,
            playtestRunControl: runControl,
            artifactStoreForWorkspace: unreachable,
            readWorkspaceCatalog: catalog
        });
        const result = await (mcp as any)._registeredTools["playtest.dispatchAnalystReview"].handler({ workspaceId, episodeIds });
        assert.equal(result.isError, true, "the dispatch is refused");
        return String(result.content?.[0]?.text);
    };
    for (const selection of [tooMany, repeated]) {
        assert.match(await dispatchThrough({ ...operator, role: PLAYTESTS_ANALYST_ROLE }, WORKSPACE, selection), /"code":"playtest_forbidden"/u);
        assert.match(
            await dispatchThrough(operator, "SimulatorLife/MissingGame", selection),
            /"code":"autodev_control_playtesting_workspace_not_found"/u
        );
        // An authorized operator is told what was wrong with the selection.
        const refused = await dispatchThrough(operator, WORKSPACE, selection);
        assert.match(refused, /"code":"playtest_analysis_selection_invalid"/u);
        assert.match(refused, countError);
    }
});

test("an analyst that submits no review reports its own words in the failure", async () => {
    // A clean exit is not a success: the Runtime has to say how many reviews
    // were submitted, and the analyst's own account of why it submitted none
    // has to survive into the failure report. The analyst writes that account
    // to its output, and the Runtime used to discard it whenever the process
    // exited zero, which left the operator with a bare count.
    const root = mkdtempSync(path.join(tmpdir(), "playtest-discovery-review-"));
    const artifacts = new PlaytestArtifactStore({
        rootDirectory: root,
        workspaceId: WORKSPACE
    });
    const frameReference = artifacts.writeArtifact({
        artifactId: "frame-racing-0",
        mediaType: "image/png",
        bytes: PNG
    }).reference;
    const trace = artifacts.writeWindow({
        artifactId: "trace-racing-0",
        entries: [
            {
                step: 0,
                phaseId: "race-setup",
                revisionBefore: 0,
                revisionAfter: 1,
                observationVisibility: "visual-only",
                visibleObservation: {
                    capturedAt: NOW,
                    viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
                    privacyState: "clear",
                    controls: [
                        {
                            controlId: "btn-stage",
                            role: "button",
                            name: "Stage 1",
                            bounds: { x: 20, y: 20, width: 120, height: 40 },
                            enabled: true,
                            focused: false
                        }
                    ],
                    warnings: [],
                    phase: "race-setup",
                    progress: null
                },
                legalActionIds: ["btn-stage"],
                selectedActionId: "btn-stage",
                preActionPrediction: {
                    intention: "Inspect the visible stage choice.",
                    predictedVisibleEffect: "The stage choice remains visible.",
                    reasonCode: "explore"
                },
                authoritativeOutcome: {
                    status: "dispatched",
                    actionKind: "activate-control",
                    observationId: "obs-racing-0",
                    actionDetail: { controlId: "btn-stage" },
                    dispatchedAt: "2026-10-17T12:00:02.000Z",
                    receiptAt: "2026-10-17T12:00:02.001Z",
                    refusalReason: null
                },
                events: [],
                frameRefs: [
                    {
                        kind: "frame",
                        id: frameReference.artifactId,
                        step: 0,
                        frameIndex: 0
                    }
                ]
            }
        ]
    }).reference;
    const episode = visualEpisode(trace.artifactId, frameReference.artifactId);
    const batch = visualBatch();
    const repository = {
        getBatch: async () => batch,
        getEpisode: async () => episode,
        getLatestDiscoveryReviewForEpisode: async () => null,
        insertDiscoveryReview: async () => {},
        listEpisodes: async () => ({
            rows: [episode],
            total: 1,
            nextCursor: null
        })
    } as unknown as PlaytestingRepositoryOps;
    const finishProcess: ((result: PlaytestAnalystProcessResult) => void)[] = [];
    const runControl = createPlaytestRunControl({
        artifactStoreForWorkspace: () => artifacts,
        playtestRepository: repository,
        readWorkspaceCatalog: catalog,
        launchAnalystProcess: () =>
            ({
                completion: new Promise((resolve) => {
                    finishProcess.push(resolve);
                }),
                terminate() {}
            }) satisfies PlaytestAnalystProcess
    });

    try {
        const operatorSession: PlaytestMcpSession = {
            workspaceId: WORKSPACE,
            role: "operator",
            actor: "operator-1"
        };
        const dispatch = await runControl.dispatchAnalystReview(operatorSession, WORKSPACE, [episode.episodeId]);
        assert.equal(dispatch.packets.length, 1);
        finishProcess[0]?.({
            exitCode: 0,
            signal: null,
            timedOut: false,
            launchFailed: false,
            diagnostic: "No review was submitted: the playtest MCP server never exposed its tools."
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        const status = await runControl.listAnalystReviewRuns(operatorSession, WORKSPACE);
        assert.equal(status.runs[0]?.status, "failed");
        assert.match(status.runs[0]?.error ?? "", /The analyst submitted 0 of 1 selected reviews\./u);
        assert.match(status.runs[0]?.error ?? "", /The analyst reported: No review was submitted/u);
    } finally {
        await runControl.shutdown();
        rmSync(root, { recursive: true, force: true });
    }
});

const HORIZONTAL_ELLIPSIS = "\u{2026}";

function cappedControlName(step: number, index: number): string {
    const name =
        "Velocity Motors - #" +
        String(index) +
        " at step " +
        String(step) +
        " - Position 1 - Lap 1, 99% of the lap - Delta gap unavailable before " +
        "race start - mechanically healthy - Tire age 0 laps - 0 of 1 required " +
        "pit stops completed - 1% of the lap to the finish line";
    return name.slice(0, PLAYTESTS_DISCOVERY_CONTROL_NAME_MAX_LENGTH - 1) + HORIZONTAL_ELLIPSIS;
}

test("a real game's visible state produces one packet that fits the analyst budget", () => {
    // A game puts every visible control's name into the screen, and those
    // names are long. The packet carries the visible state once per step, in
    // bounded form, so a session of a real game fits the analyst's byte
    // budget -- and the four-step session the Runtime actually recorded fits
    // whole, not as a truncated prefix.
    const root = mkdtempSync(path.join(tmpdir(), "playtest-discovery-budget-"));
    try {
        const artifacts = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: WORKSPACE
        });
        const controlName = (step: number, index: number) =>
            "Velocity Motors - #" +
            String(index) +
            " at step " +
            String(step) +
            " - Position 1 - Lap 1, 99% of the lap - Delta gap unavailable before " +
            "race start - mechanically healthy - Tire age 0 laps - 0 of 1 required " +
            "pit stops completed - 1% of the lap to the finish line";
        const controlsFor = (step: number) =>
            Array.from({ length: 23 }, (_, index) => ({
                controlId: "ctl-" + String(index),
                role: "button",
                name: controlName(step, index),
                bounds: { x: 0, y: 0, width: 10, height: 10 },
                enabled: true,
                focused: false
            }));
        const frameReferences = [0, 1, 2, 3].map(
            (step) =>
                artifacts.writeArtifact({
                    artifactId: "frame-racing-" + String(step),
                    mediaType: "image/png",
                    bytes: PNG
                }).reference
        );
        const trace = artifacts.writeWindow({
            artifactId: "trace-racing-budget",
            entries: [0, 1, 2, 3].map((step) => ({
                step,
                phaseId: "race-setup",
                revisionBefore: step,
                revisionAfter: step + 1,
                observationVisibility: "visual-only" as const,
                visibleObservation: {
                    capturedAt: NOW,
                    viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
                    privacyState: "clear",
                    controls: controlsFor(step),
                    warnings: [],
                    phase: "race-setup",
                    progress: null
                },
                legalActionIds: controlsFor(step).map((control) => control.controlId),
                selectedActionId: "ctl-0",
                preActionPrediction: {
                    intention: "Advance the visible formation lap.",
                    predictedVisibleEffect: "Race playback progresses.",
                    reasonCode: "advance"
                },
                authoritativeOutcome: {
                    status: "dispatched",
                    actionKind: "activate-control",
                    observationId: "obs-racing-" + String(step),
                    actionDetail: { controlId: "ctl-0" },
                    dispatchedAt: "2026-10-17T12:00:02.000Z",
                    receiptAt: "2026-10-17T12:00:02.001Z",
                    refusalReason: null
                },
                events: [],
                frameRefs: [
                    {
                        kind: "frame" as const,
                        id: frameReferences[step]!.artifactId,
                        step,
                        frameIndex: step
                    }
                ]
            }))
        }).reference;
        const episode = {
            ...visualEpisode(trace.artifactId, frameReferences[0]!.artifactId),
            stepCount: 4,
            frames: frameReferences.map((reference, step) => ({
                kind: "frame" as const,
                id: reference.artifactId,
                step,
                frameIndex: step
            }))
        };
        const prepared = preparePlaytestDiscoveryEvidencePacket({
            workspaceId: WORKSPACE,
            sessions: [{ episode, batch: visualBatch() }],
            artifacts
        });
        const [packetEpisode] = prepared.packet.episodes;
        assert.ok(packetEpisode);
        const serialized = canonicalPlaytestJson(prepared.packet);
        assert.equal(packetEpisode.stepEvidence.length, 4, "the packet carries every step of the session");
        assert.equal(packetEpisode.sourceStepCount, 4, "the packet still records the session's real step count");
        assert.equal(serialized.split(cappedControlName(1, 7)).length - 1, 1, "the visible state of a control is in the packet once");
        assert.equal(serialized.includes("bounds"), false, "the packet does not carry the on-screen geometry of every control");
        const step = packetEpisode.stepEvidence[1];
        assert.ok(step);
        assert.equal(step.visibleObservation.observedControlCount, 23, "the step records how many controls the player saw");
        assert.equal(step.visibleObservation.omittedControlCount, 0, "a step that shows fewer controls than the bound carries them all");
        assert.equal(step.visibleObservation.truncatedNameCount, 23, "the step records how many accessible names it capped");
        assert.ok(
            step.visibleObservation.controls.every((control) => control.name.length <= PLAYTESTS_DISCOVERY_CONTROL_NAME_MAX_LENGTH),
            "every carried name stays inside the packet's bound"
        );
        assert.ok(serialized.length < 32_768, "the packet of a real session fits the analyst's byte budget");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("runtime-prepared discovery packet keeps a null operator focus null and binds it to the content hash", () => {
    const root = mkdtempSync(path.join(tmpdir(), "playtest-discovery-review-"));
    try {
        const artifacts = new PlaytestArtifactStore({
            rootDirectory: root,
            workspaceId: WORKSPACE
        });
        const frameReference = artifacts.writeArtifact({
            artifactId: "frame-racing-null",
            mediaType: "image/png",
            bytes: PNG
        }).reference;
        const trace = artifacts.writeWindow({
            artifactId: "trace-racing-null",
            entries: [
                {
                    step: 0,
                    phaseId: "race-setup",
                    revisionBefore: 0,
                    revisionAfter: 1,
                    observationVisibility: "visual-only",
                    visibleObservation: {
                        capturedAt: NOW,
                        viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
                        privacyState: "clear",
                        controls: [],
                        warnings: [],
                        phase: "race-setup",
                        progress: null
                    },
                    legalActionIds: [],
                    selectedActionId: null,
                    preActionPrediction: null,
                    authoritativeOutcome: null,
                    events: [],
                    frameRefs: [
                        {
                            kind: "frame",
                            id: frameReference.artifactId,
                            step: 0,
                            frameIndex: 0
                        }
                    ]
                }
            ]
        }).reference;
        const batch = visualBatch(null);
        const episode = visualEpisode(trace.artifactId, frameReference.artifactId);
        const prepared = preparePlaytestDiscoveryEvidencePacket({
            workspaceId: WORKSPACE,
            sessions: [{ episode, batch }],
            artifacts
        });
        assert.equal(prepared.packet.episodes[0]?.areasOfFocus, null, "Runtime-prepared discovery packet must keep a null operator focus as null.");
        const hashInput = createHash("sha256")
            .update(
                canonicalPlaytestJson({
                    ...prepared.packet,
                    packetHash: "0".repeat(64)
                })
            )
            .digest("hex");
        assert.equal(
            prepared.packet.packetHash,
            hashInput,
            "Runtime-prepared packet hash must remain reproducible from the packet value, including areasOfFocus."
        );
        const tamperedNull: PlaytestDiscoveryEvidencePacket = {
            ...prepared.packet,
            episodes: [{ ...prepared.packet.episodes[0]!, areasOfFocus: "Inspect race setup choices." }]
        };
        const tamperedHash = createHash("sha256")
            .update(
                canonicalPlaytestJson({
                    ...tamperedNull,
                    packetHash: "0".repeat(64)
                })
            )
            .digest("hex");
        assert.notEqual(
            tamperedHash,
            prepared.packet.packetHash,
            "Tampering areasOfFocus on a Runtime-prepared packet must change its content hash."
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
