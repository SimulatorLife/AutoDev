import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
    type HumanPlaytestStudy,
    PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
    type PlaytestAssignmentManifest,
    playtestAssignmentManifestHashInput,
    type PlaytestBatch,
    type PlaytestDiscoverySessionReview,
    type PlaytestEpisode,
    type PlaytestFinding,
    playtestFindingIdentity,
    playtestFindingIdentityHashInput,
    type PlaytestPlayerIdentity,
    PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
    PLAYTESTS_BATCH_SCHEMA,
    PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE,
    PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
    PLAYTESTS_EPISODE_SCHEMA,
    PLAYTESTS_HUMAN_STUDY_SCHEMA
} from "@simulatorlife/autodev-core";

import {
    PLAYTEST_RETIRED_DECISION_POLICY_MIGRATION_ID,
    PLAYTEST_RETIRED_DECISION_POLICY_STATEMENTS,
    PLAYTEST_RETIRED_EXECUTION_CLEANUP_STATEMENTS,
    PLAYTEST_RETIRED_EXECUTION_MIGRATION_ID,
    PLAYTEST_RETIRED_FINDING_IDENTITY_MIGRATION_ID,
    PLAYTEST_RETIRED_FINDING_IDENTITY_STATEMENTS,
    PLAYTEST_REVISION_DEDUPLICATION_MIGRATION_ID,
    PLAYTEST_REVISION_DEDUPLICATION_STATEMENTS,
    PLAYTEST_REVISION_DEDUPLICATION_WINDOW,
    PLAYTEST_SCHEMA_STATEMENTS
} from "../../src/playtesting/clickhouse-schema.ts";
import { encodePlaytestCursor } from "../../src/playtesting/cursor.ts";
import {
    type PlaytestHumanAggregateRecord,
    PlaytestInvalidCursorError,
    type PlaytestLaunchIntent,
    PlaytestRepository,
    PlaytestRevisionConflictError,
    PlaytestSourceUnavailableError
} from "../../src/playtesting/index.ts";
import {
    decodeBatch,
    decodeDiscoveryReview,
    decodeEpisode,
    decodeFinding,
    encodeBatch,
    encodeDiscoveryReview,
    encodeEpisode,
    encodeFinding,
    encodeHumanStudy,
    encodeHumanSummary
} from "../../src/playtesting/row-codec.ts";
import { deduplicatingClickHouse } from "./deduplicating-clickhouse.ts";

const OBSERVATION_SCHEMA_HASH = "d".repeat(64);
const ACTION_SCHEMA_HASH = "e".repeat(64);
const EVENT_SCHEMA_HASH = "f".repeat(64);
const PLAYER: PlaytestPlayerIdentity = { agentRole: "playtester", skillVersion: "a".repeat(64), toolSurfaceVersion: "b".repeat(64) };

function counts() {
    return {
        assigned: 1,
        started: 1,
        completed: 1,
        crashed: 0,
        infrastructureFailed: 0,
        cancelled: 0,
        budgetTruncated: 0,
        reviewed: 0,
        eligible: 1
    } as const;
}

function episode(index: number, workspaceId = "workspace-a/game"): PlaytestEpisode {
    const timestamp = new Date(Date.UTC(2026, 9, 1, 0, 0, index % 60)).toISOString();
    return {
        schema: PLAYTESTS_EPISODE_SCHEMA,
        episodeId: `episode-${String(index).padStart(5, "0")}`,
        revision: 1,
        batchId: `batch-${Math.floor(index / 20)}`,
        assignmentId: `a-${String(index).padStart(5, "0")}`,
        executionProvenance: {
            mode: "autonomous-visual",
            source: {
                kind: "URL-only",
                repository: null,
                revision: null,
                revisionConfidence: "not-applicable",
                checkoutState: "not-applicable",
                artifactFingerprint: null
            },
            observationSource: "browser-ui",
            actionSource: "browser-input"
        },
        launchSource: { kind: "url", origin: "http://localhost:5173" },
        grant: { grantId: "grant-1", revision: 2 },
        persona: "first-time-player",
        launchReceipt: null,
        identity: {
            workspaceId,
            repository: null,
            buildSha: null,
            gameBuild: null,
            player: PLAYER,
            modelId: null,
            modelRevision: null,
            observationSchemaHash: OBSERVATION_SCHEMA_HASH,
            actionSchemaHash: ACTION_SCHEMA_HASH,
            eventSchemaHash: EVENT_SCHEMA_HASH,
            runtimeVersion: "runtime-v1",
            environmentHash: "env-v1"
        },
        playerDebrief: {
            schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA,
            status: "absent",
            reason: "legacy-no-report"
        },
        status: index % 5 ? "completed" : "crashed",
        termination: {
            reason: index % 5 ? "game-terminal" : "runtime-failure",
            step: null
        },
        outcome: index % 5 ? "win" : "dnf",
        completionCounts: counts(),
        replayStatus: "trace-replayable",
        trace: { kind: "episode", id: `sha256:${String(index).padStart(64, "0")}` },
        toolTimeline: null,
        launchLogs: [],
        pageSignals: null,
        toolCounts: null,
        reproduction: null,
        frames: [],
        stepCount: 0,
        findingIds: [],
        assignedAt: timestamp,
        startedAt: timestamp,
        completedAt: timestamp,
        simulationWallMs: 10,
        logicalTicks: 12,
        nativeDurationMs: null,
        completeness: "complete",
        missingReasons: []
    };
}

function hashedManifest<Draft extends object>(draft: Draft): Draft & { readonly contentHash: string } {
    const hashInput = playtestAssignmentManifestHashInput(draft as unknown as PlaytestAssignmentManifest);
    return { ...draft, contentHash: createHash("sha256").update(hashInput).digest("hex") };
}

/**
The launch facts a batch stored under a per-target approval promotes to.
*/
const PROMOTED_LAUNCH = {
    grant: null,
    persona: null,
    player: null,
    limits: {
        episodeCount: 1,
        wallTimeMs: 60_000,
        inputsPerEpisode: 40,
        toolCallsPerEpisode: null,
        modelCostUsdCentsPerEpisode: null,
        artifactBytesPerEpisode: 10_000_000,
        launchAttemptsPerEpisode: null
    }
} as const;

function visualBatch(launch: Partial<PlaytestAssignmentManifest> = {}): PlaytestBatch {
    const manifest: PlaytestAssignmentManifest = hashedManifest({
        schema: PLAYTESTS_ASSIGNMENT_MANIFEST_SCHEMA,
        mode: "autonomous-visual",
        batchId: "visual-batch-1",
        workspaceId: "workspace-a/game",
        launchSource: { kind: "url", origin: "http://localhost:5173" },
        grant: { grantId: "grant-1", revision: 2 },
        persona: "readme-informed-player",
        player: PLAYER,
        areasOfFocus: "Explore the tutorial without submitting purchases.",
        limits: {
            episodeCount: 1,
            wallTimeMs: 60_000,
            inputsPerEpisode: 40,
            toolCallsPerEpisode: 200,
            modelCostUsdCentsPerEpisode: 100,
            artifactBytesPerEpisode: 10_000_000,
            launchAttemptsPerEpisode: 3
        },
        createdAt: "2026-10-17T12:00:00.000Z",
        assignments: [{ assignmentId: "v-0001", ordinal: 0, maxSteps: 30 }],
        ...launch
    });
    return {
        schema: PLAYTESTS_BATCH_SCHEMA,
        executionMode: "autonomous-visual",
        batchId: manifest.batchId,
        revision: 1,
        workspaceId: manifest.workspaceId,
        buildSha: null,
        measurementVersion: "playtesting-measurement-v2",
        assignmentInventory: { status: "frozen-visual", manifest },
        unobservedAssignments: [],
        status: "completed",
        cancellationReason: null,
        failureReason: null,
        counts: {
            assigned: 1,
            started: 1,
            completed: 1,
            crashed: 0,
            infrastructureFailed: 0,
            cancelled: 0,
            budgetTruncated: 0,
            reviewed: 0,
            eligible: 0
        },
        budget: {
            assignedEpisodes: 1,
            maxStepsPerEpisode: 30,
            wallTimeMs: 60_000,
            critiqueBudget: 0,
            actualCritiques: 0
        },
        startedAt: manifest.createdAt,
        completedAt: manifest.createdAt,
        createdAt: manifest.createdAt,
        provenance: {
            workspaceId: manifest.workspaceId,
            buildSha: null,
            measurementVersion: "playtesting-measurement-v2",
            generatedAt: manifest.createdAt
        },
        evaluationIds: [],
        spanIds: []
    };
}

function finding(overrides: Partial<PlaytestFinding> = {}): PlaytestFinding {
    const symptom = { kind: "page-error", text: "car clips through the barrier" } as const;
    const identity = playtestFindingIdentity("workspace-a/game", symptom);
    const fingerprint = createHash("sha256").update(playtestFindingIdentityHashInput(identity)).digest("hex");
    return {
        identity,
        fingerprint,
        findingId: `finding-${fingerprint}`,
        version: 2,
        title: "Reproduced synthetic finding",
        description: "The content remains in the full canonical artifact payload.",
        symptom,
        severity: "major",
        investigationStatus: "triaged",
        verificationStage: "fixed-on-reproduced-case",
        evidenceStatus: "reproducible",
        affectedEpisodes: 2,
        totalEligibleEpisodes: 10,
        affectedOpportunities: 2,
        totalEligibleOpportunities: 8,
        affectedCohorts: ["novice"],
        evidenceRefs: [{ kind: "episode", id: "episode-1", step: 2 }],
        issueRefs: [],
        lastVerifiedBuild: "a".repeat(40),
        nextReviewAt: null,
        ...overrides
    };
}

function discoveryReview(): PlaytestDiscoverySessionReview {
    return {
        schema: PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
        analysisKind: "discovery",
        reviewId: "discovery-review-1",
        version: 1,
        workspaceId: "workspace-a/game",
        episodes: [{ batchId: "batch-visual-1", episodeId: "ep-visual-1" }],
        supersedes: null,
        evidencePacket: {
            packetId: "discovery-packet-1",
            artifact: {
                artifactId: "discovery-packet-artifact-1",
                sha256: "2".repeat(64),
                bytes: 512,
                mediaType: PLAYTESTS_DISCOVERY_EVIDENCE_PACKET_MEDIA_TYPE
            }
        },
        authorRole: "playtest-analyst",
        authorId: "analyst-1",
        measurementVersion: "playtesting-measurement-v2",
        chronologicalSummary: "The setup screen exposed two visible stage choices.",
        observations: [
            {
                hypothesisId: "observation-1",
                status: "hypothesis",
                text: "Two stage choices were visible.",
                evidenceRefs: [{ kind: "episode", id: "ep-visual-1", episodeId: "ep-visual-1" }]
            }
        ],
        interpretations: [
            {
                hypothesisId: "interpretation-1",
                status: "not-observed",
                text: "The selected stage's effect was not observed.",
                evidenceRefs: [{ kind: "episode", id: "ep-visual-1", episodeId: "ep-visual-1" }]
            }
        ],
        alternativeExplanations: [
            {
                hypothesisId: "alternative-1",
                status: "hypothesis",
                text: "The stage label may refer to preview selection only.",
                evidenceRefs: [{ kind: "episode", id: "ep-visual-1", episodeId: "ep-visual-1" }]
            }
        ],
        crossSessionContext: [],
        experiments: [
            {
                hypothesis: "Check whether selecting the stage begins a race.",
                falsifier: "The same control leaves the setup screen unchanged.",
                controls: ["Stage 1"],
                budget: "One visual decision.",
                evidenceRefs: [{ kind: "episode", id: "ep-visual-1", episodeId: "ep-visual-1" }]
            }
        ],
        measures: null,
        evidenceRefs: [{ kind: "episode", id: "ep-visual-1" }],
        createdAt: "2026-10-17T12:00:00.000Z",
        status: "hypothesis"
    };
}

test("discovery review codec persists an unscored strict record", () => {
    const artifact = discoveryReview();
    const row = encodeDiscoveryReview("workspace-a/game", artifact);
    assert.equal(row.measurement_version, "playtesting-measurement-v2");
    assert.deepEqual(decodeDiscoveryReview(row as unknown as Record<string, unknown>), artifact);
    assert.throws(
        () =>
            encodeDiscoveryReview("workspace-a/game", {
                ...artifact,
                rubricHash: "invented"
            } as unknown as PlaytestDiscoverySessionReview),
        /unknown or missing fields/u
    );
});

function humanStudy(index = 1, workspaceId = "workspace-a/game"): HumanPlaytestStudy {
    return {
        schema: PLAYTESTS_HUMAN_STUDY_SCHEMA,
        studyId: `study-${String(index).padStart(5, "0")}`,
        version: 1,
        workspaceId,
        allowedBuilds: [{ id: "a".repeat(40), version: 1 }],
        pxiItemConstructMappingHash: null,
        instrument: "miniPXI",
        instrumentVersion: "1.0",
        instrumentHash: "hash-instrument",
        consentVersion: "consent-v1",
        consentScope: "full",
        approved: index % 2 === 1,
        approvedBy: "operator",
        responseWindowMs: 60_000,
        minimumExposureMs: 5000,
        orderDesign: "AB/BA",
        independentUnit: "participant",
        missingItemPolicy: "item-wise",
        invitedCount: 10,
        eligibleCount: 8,
        respondedCount: 6,
        withdrawnCount: 1,
        createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, index % 60)).toISOString()
    };
}

function humanSummary(studyId = "study-1", retainedParticipants = 5, revision = 1, isTombstone = false): PlaytestHumanAggregateRecord {
    return {
        workspaceId: "workspace-a/game",
        studyId,
        revision,
        buildSha: "a".repeat(40),
        instrument: "miniPXI",
        measurementVersion: "measurement-v1",
        retainedParticipants,
        isTombstone,
        items: [
            {
                itemId: "ENJ",
                mean: 2.5,
                respondentCount: retainedParticipants,
                missingCount: 0,
                categoryCounts: {
                    "-3": 0,
                    "-2": 0,
                    "-1": 0,
                    "0": 0,
                    "1": 1,
                    "2": 2,
                    "3": 2
                },
                unit: "native-Likert-minus3-plus3",
                missingReasons: []
            }
        ],
        createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, revision % 60)).toISOString()
    };
}

const SYNTHETIC_ID_COLUMNS = {
    batchId: "batch_id",
    episodeId: "episode_id",
    findingId: "finding_id",
    reviewId: "review_id",
    studyId: "study_id",
    actorId: "actor_id",
    requestId: "request_id"
} as const;
const SYNTHETIC_FILTER_COLUMNS: readonly (readonly [string, string])[] = [
    ["buildSha", "build_sha"],
    ["status", "status"],
    ["gameOutcome", "game_outcome"],
    ["severity", "severity"],
    ["findingId", "finding_id"],
    ["investigationStatus", "investigation_status"],
    ["verificationStage", "verification_stage"],
    ["evidenceStatus", "evidence_status"],
    ["instrument", "instrument"],
    ["approved", "approved"]
];
const SYNTHETIC_COLLATOR = new Intl.Collator("en");

function tableKeyColumn(table: string): string {
    switch (table) {
        case "playtest_launch_intents": {
            return "request_id";
        }
        case "playtest_batches": {
            return "batch_id";
        }
        case "playtest_episodes": {
            return "episode_id";
        }
        case "playtest_findings": {
            return "finding_id";
        }
        case "playtest_reviews": {
            return "review_id";
        }
        case "playtest_human_studies":
        case "playtest_human_summaries": {
            return "study_id";
        }
        default: {
            return "comparison_id";
        }
    }
}

function filterSyntheticRows(url: URL, rows: Record<string, unknown>[]): Record<string, unknown>[] {
    const workspace = url.searchParams.get("param_workspaceId");
    let filtered = workspace === null ? rows : rows.filter((row) => row.workspace_id === workspace);
    for (const key of Object.keys(SYNTHETIC_ID_COLUMNS) as (keyof typeof SYNTHETIC_ID_COLUMNS)[]) {
        const value = url.searchParams.get(`param_${key}`);
        if (value === null) continue;
        const column = SYNTHETIC_ID_COLUMNS[key];
        filtered = filtered.filter((row) => row[column] === value);
    }
    const episodeIdParameters = url.searchParams
        .entries()
        .filter(([key]) => /^param_episodeId\d+$/u.test(key))
        .map(([, value]) => value)
        .toArray();
    if (episodeIdParameters.length > 0) {
        const selected = new Set(episodeIdParameters);
        filtered = filtered.filter((row) => selected.has(String(row.episode_id)));
    }
    for (const [parameter, column] of SYNTHETIC_FILTER_COLUMNS) {
        const value = url.searchParams.get(`param_${parameter}`);
        if (value !== null) {
            filtered = filtered.filter((row) => String(row[column]) === String(value));
        }
    }
    return filtered;
}

/**
The rows a read of one stored revision selects: the record named by `id` in
the table's key column and, when given, its `version`.
*/
function revisionSyntheticRows(url: URL, table: string, rows: Record<string, unknown>[]): Record<string, unknown>[] {
    const id = url.searchParams.get("param_id");
    const version = url.searchParams.get("param_version");
    return rows.filter((row) => (id === null || row[tableKeyColumn(table)] === id) && (version === null || Number(row.version) === Number(version)));
}

function latestSyntheticRows(table: string, rows: Record<string, unknown>[]): Record<string, unknown>[] {
    if (table === "playtest_launch_intents") return rows;
    const keyColumn = tableKeyColumn(table);
    const versionColumn = ["playtest_batches", "playtest_episodes", "playtest_human_summaries"].includes(table) ? "revision" : "version";
    const latest = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
        const key = String(row[keyColumn]);
        const current = latest.get(key);
        const rowRevision = Number(row[versionColumn]);
        const currentRevision = Number(current?.[versionColumn]);
        const isRowIsCurrentEpisodeSchema =
            table === "playtest_episodes" && (JSON.parse(String(row.payload_json)) as { schema?: unknown }).schema === PLAYTESTS_EPISODE_SCHEMA;
        const isCurrentIsCurrentEpisodeSchema =
            table === "playtest_episodes" &&
            current !== undefined &&
            (JSON.parse(String(current.payload_json)) as { schema?: unknown }).schema === PLAYTESTS_EPISODE_SCHEMA;
        if (
            !current ||
            rowRevision > currentRevision ||
            (rowRevision === currentRevision && isRowIsCurrentEpisodeSchema && !isCurrentIsCurrentEpisodeSchema)
        ) {
            latest.set(key, row);
        }
    }
    return latest.values().toArray();
}

function cursorSyntheticRows(url: URL, table: string, rows: Record<string, unknown>[]): Record<string, unknown>[] {
    const cursorAt = url.searchParams.get("param_cursorOrderedAt");
    const cursorId = url.searchParams.get("param_cursorTiebreakId");
    if (!cursorAt || !cursorId) return rows;
    const cursorDateTime = cursorAt.replace("T", " ").replace("Z", "");
    const timeColumn = table === "playtest_episodes" ? "assigned_at" : "created_at";
    const keyColumn = tableKeyColumn(table);
    return rows.filter(
        (row) => String(row[timeColumn]) < cursorDateTime || (String(row[timeColumn]) === cursorDateTime && String(row[keyColumn]) < cursorId)
    );
}

function makeClickHouseFetch() {
    const tables = new Map<string, Record<string, unknown>[]>();
    const calls: URL[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        calls.push(url);
        const query = url.searchParams.get("query") ?? "";
        const tableMatch = query.match(/(?:INTO|FROM) (playtest_[a-z_]+)/u);
        const table = tableMatch?.[1] ?? "";
        if (query.startsWith("INSERT INTO ")) {
            const current = tables.get(table) ?? [];
            const lines = String(init?.body ?? "").split("\n");
            for (const line of lines) {
                if (!line) continue;
                current.push(JSON.parse(line) as Record<string, unknown>);
            }
            tables.set(table, current);
            return new Response("", { status: 200 });
        }
        if (query.includes("CREATE TABLE IF NOT EXISTS")) return new Response("", { status: 200 });

        const selected = revisionSyntheticRows(url, table, filterSyntheticRows(url, tables.get(table) ?? []));
        let rows = latestSyntheticRows(table, selected);
        if (query.includes("JSONExtractString(payload_json, 'schema') != {currentSchema:String}")) {
            const currentSchema = url.searchParams.get("param_currentSchema");
            rows = rows.filter((row) => {
                const payload = JSON.parse(String(row.payload_json)) as {
                    readonly schema?: unknown;
                };
                return payload.schema !== currentSchema;
            });
        }

        const count = query.includes("count() AS total");
        if (count)
            return Response.json(
                { total: String(rows.length) },
                {
                    status: 200
                }
            );

        const keyColumn = tableKeyColumn(table);
        const cursorRows = cursorSyntheticRows(url, table, rows);
        const timeColumn = table === "playtest_episodes" ? "assigned_at" : "created_at";
        cursorRows.sort(
            (a, b) =>
                SYNTHETIC_COLLATOR.compare(String(b[timeColumn]), String(a[timeColumn])) ||
                SYNTHETIC_COLLATOR.compare(String(b[keyColumn]), String(a[keyColumn]))
        );
        const limit = Number(url.searchParams.get("param_limit") ?? "500");
        return new Response(
            cursorRows
                .slice(0, limit)
                .map((row) => JSON.stringify(row))
                .join("\n"),
            { status: 200 }
        );
    };
    return { fetchImpl, calls, tables };
}

test("finding codec rejects workspace spoofing, fingerprint tampering, and legacy rows without stable identity", () => {
    const artifact = finding();
    const row = encodeFinding("workspace-a/game", artifact);
    const prevalenceUnknown = finding({
        affectedEpisodes: null,
        totalEligibleEpisodes: null,
        affectedOpportunities: null,
        totalEligibleOpportunities: null
    });
    assert.deepEqual(decodeFinding(encodeFinding("workspace-a/game", prevalenceUnknown)), prevalenceUnknown);
    assert.throws(() => encodeFinding("workspace-b/game", artifact), /identity workspaceId must match/u);
    assert.throws(
        () =>
            encodeFinding("workspace-a/game", {
                ...artifact,
                fingerprint: "f".repeat(64)
            }),
        /does not match SHA-256/u
    );
    assert.throws(() => encodeFinding("workspace-a/game", { ...artifact, affectedEpisodes: 11 }), /cannot exceed eligible denominators/u);
    assert.throws(
        () =>
            encodeFinding("workspace-a/game", {
                ...artifact,
                affectedOpportunities: -1
            }),
        /non-negative safe integers/u
    );
    assert.throws(() => decodeFinding({ ...row, fingerprint: "" }), /fingerprint index column is not/u);
    assert.throws(
        () =>
            decodeFinding({
                ...row,
                payload_json: JSON.stringify({
                    findingId: artifact.findingId,
                    version: 1
                })
            }),
        /identity|fingerprint|findingId/u
    );
});

test("Data round-trips a visual batch with an explicit null build identity", () => {
    const artifact = visualBatch();
    const encoded = encodeBatch(artifact);
    assert.equal(encoded.build_sha, "");
    const payload = JSON.parse(encoded.payload_json) as Record<string, unknown>;
    assert.equal(payload.executionMode, "autonomous-visual");
    assert.equal(payload.buildSha, null);
    const decoded = decodeBatch(encoded as unknown as Record<string, unknown>);
    assert.deepEqual(decoded, artifact);
    assert.equal(decoded.executionMode, "autonomous-visual");
    assert.equal(decoded.assignmentInventory.status, "frozen-visual");
});

test("Data accepts a running visual batch with explicit empty unobserved outcomes", () => {
    const completed = visualBatch();
    const running: PlaytestBatch = {
        ...completed,
        status: "running",
        counts: {
            ...completed.counts,
            started: 0,
            completed: 0
        },
        completedAt: null,
        unobservedAssignments: []
    };
    assert.doesNotThrow(() => encodeBatch(running));
    assert.throws(
        () => encodeBatch({ ...running, unobservedAssignments: null } as unknown as PlaytestBatch),
        /Batch no-episode outcomes must be unique terminal assignments/u
    );
});

test("Data round-trips an in-flight visual episode revision with a durable frame reference", async () => {
    const base = episode(700);
    const visualEpisode: PlaytestEpisode = {
        ...base,
        episodeId: "ep-visual-in-flight",
        batchId: "visual-batch-1",
        assignmentId: "v-0001",
        revision: 2,
        executionProvenance: {
            mode: "autonomous-visual",
            source: {
                kind: "URL-only",
                repository: null,
                revision: null,
                revisionConfidence: "not-applicable",
                checkoutState: "not-applicable",
                artifactFingerprint: null
            },
            observationSource: "browser-ui",
            actionSource: "browser-input"
        },
        identity: {
            ...base.identity,
            repository: null,
            buildSha: null,
            gameBuild: null,
            player: PLAYER,
            modelId: null,
            modelRevision: null
        },
        status: "started",
        termination: { reason: "unknown", step: null },
        outcome: "unknown",
        completionCounts: {
            assigned: 1,
            started: 1,
            completed: 0,
            crashed: 0,
            infrastructureFailed: 0,
            cancelled: 0,
            budgetTruncated: 0,
            reviewed: 0,
            eligible: 0
        },
        replayStatus: "unavailable",
        trace: null,
        frames: [
            {
                id: "frame-captured-before-decision",
                kind: "frame",
                step: 0,
                frameIndex: 0
            }
        ],
        stepCount: 0,
        assignedAt: "2026-10-17T12:00:00.000Z",
        startedAt: "2026-10-17T12:00:01.000Z",
        completedAt: null,
        simulationWallMs: 0,
        logicalTicks: null,
        nativeDurationMs: null,
        completeness: "unknown",
        missingReasons: []
    };
    const fake = makeClickHouseFetch();
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });
    await repository.insertEpisode(visualEpisode);
    assert.deepEqual(await repository.getEpisode("workspace-a/game", visualEpisode.episodeId), visualEpisode);
});

test("Core artifact round-trips preserve full canonical payloads and latest revisions", async () => {
    const fake = makeClickHouseFetch();
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });
    const batchArtifact = visualBatch();
    const firstEpisode = episode(1);
    const latestEpisode = {
        ...firstEpisode,
        revision: 2,
        stepCount: 4
    };
    const findingArtifact = finding();
    const reviewArtifact = discoveryReview();

    const humanStudyArtifact = humanStudy();
    const humanSummaryArtifact = humanSummary("study-00001", 6);

    await repository.insertBatch(batchArtifact);
    await repository.insertEpisode(firstEpisode);
    await repository.insertEpisode(latestEpisode);
    await repository.insertEpisode(latestEpisode);
    await repository.insertFinding("workspace-a/game", findingArtifact);
    await repository.insertDiscoveryReview(reviewArtifact);
    await repository.insertHumanStudy(humanStudyArtifact);
    await repository.insertHumanSummary(humanSummaryArtifact);

    assert.deepEqual(await repository.getBatch("workspace-a/game", batchArtifact.batchId), batchArtifact);
    assert.deepEqual(await repository.getEpisode("workspace-a/game", firstEpisode.episodeId), latestEpisode);
    assert.deepEqual(await repository.getFinding("workspace-a/game", findingArtifact.findingId), findingArtifact);
    assert.deepEqual(await repository.getLatestFindingByFingerprint("workspace-a/game", findingArtifact.fingerprint), findingArtifact);
    assert.deepEqual(await repository.getLatestDiscoveryReviewForEpisode("workspace-a/game", reviewArtifact.episodes[0]!.episodeId), reviewArtifact);
    assert.deepEqual(await repository.getLatestHumanStudy("workspace-a/game", humanStudyArtifact.studyId), humanStudyArtifact);
    const summaryResult = await repository.getHumanValidationSummary("workspace-a/game", humanSummaryArtifact.studyId);
    assert.equal(summaryResult?.suppressionState, "unsuppressed");
    assert.equal(summaryResult?.retainedParticipants, 6);
    assert.ok(fake.calls.some((url) => url.searchParams.get("query")?.includes("cityHash64(payload_json)")));

    const insertedEpisodeRows = fake.tables.get("playtest_episodes") ?? [];
    assert.equal(insertedEpisodeRows.length, 3);
    assert.equal(JSON.parse(String(insertedEpisodeRows[1]?.payload_json)).revision, 2);
    assert.equal(insertedEpisodeRows[1]?.trace_hash_manifest, latestEpisode.trace?.id);
});

test("human import resolves bounded episode links with parameterized workspace-scoped batches", async () => {
    const fake = makeClickHouseFetch();
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });
    const first = episode(101, "workspace-a/game");
    const latest = { ...first, revision: 2, outcome: "loss" as const };
    const other = episode(102, "workspace-b/game");
    await repository.insertEpisode(first);
    await repository.insertEpisode(latest);
    await repository.insertEpisode(other);

    const rows = await repository.getEpisodesByIds("workspace-a/game", [first.episodeId, other.episodeId, "missing-episode"]);
    assert.deepEqual(
        rows.map((item) => item.episodeId),
        [first.episodeId]
    );
    assert.equal(rows[0]!.revision, 2);
    const query = fake.calls.at(-1)!;
    const sql = query.searchParams.get("query") ?? "";
    assert.match(sql, /episode_id IN \(/u);
    assert.doesNotMatch(sql, new RegExp(first.episodeId, "u"));
    assert.equal(query.searchParams.get("param_workspaceId"), "workspace-a/game");
    assert.equal(query.searchParams.get("param_episodeId0"), first.episodeId);
    assert.equal(query.searchParams.get("param_episodeId1"), other.episodeId);

    await assert.rejects(
        repository.getEpisodesByIds(
            "workspace-a/game",
            Array.from({ length: 201 }, (_, index) => String(index))
        ),
        /at most 200 bounded IDs/u
    );
});

test("filtered episode counts reflect the full 10k population and SQL binds values before pagination", async () => {
    const fake = makeClickHouseFetch();
    const repository = new PlaytestRepository({
        clickhouseUrl: "http://clickhouse.test:8123",
        dbName: "test",
        fetchImpl: fake.fetchImpl
    });
    for (let index = 0; index < 10_000; index += 1) {
        const item = episode(index, index % 5 ? "workspace-a/game" : "workspace-b/game");
        const encoded = encodeEpisode(item);
        const rows = fake.tables.get("playtest_episodes") ?? [];
        rows.push(encoded as unknown as Record<string, unknown>);
        fake.tables.set("playtest_episodes", rows);
    }
    const page = await repository.listEpisodes(
        {
            workspaceId: "workspace-a/game",
            batchId: "batch-3",
            status: "completed",
            gameOutcome: "win"
        },
        { limit: 7 }
    );
    const expected = (fake.tables.get("playtest_episodes") ?? []).filter(
        (row) => row.workspace_id === "workspace-a/game" && row.batch_id === "batch-3" && row.status === "completed" && row.game_outcome === "win"
    ).length;
    assert.equal(page.total, expected);
    const episodeSelect = fake.calls
        .map((url) => url.searchParams.get("query") ?? "")
        .find((query) => query.startsWith("SELECT workspace_id, batch_id, episode_id"));
    assert.ok(episodeSelect?.includes("revision, build_sha, assignment_id"));
    assert.equal(
        await repository.countEpisodes({
            workspaceId: "workspace-a/game",
            batchId: "batch-3",
            status: "completed",
            gameOutcome: "win"
        }),
        expected
    );
    assert.equal(page.rows.length, 7);
    assert.ok(page.nextCursor);
    const select = fake.calls.find((url) => url.searchParams.get("query")?.includes("ORDER BY assigned_at DESC"))!;
    const sql = select.searchParams.get("query")!;
    assert.match(sql, /batch_id = \{batchId:String\}/u);
    assert.match(sql, /game_outcome = \{gameOutcome:String\}/u);
    assert.ok(sql.indexOf("batch_id =") < sql.indexOf("LIMIT"));
    assert.doesNotMatch(sql, /\bpolicy\b/u);
    assert.equal(select.searchParams.get("param_workspaceId"), "workspace-a/game");
    assert.equal(select.searchParams.get("param_batchId"), "batch-3");
});

test("of requests racing for one finding revision, one row is stored and the rest are refused", async () => {
    const clickhouse = deduplicatingClickHouse();
    const repository = new PlaytestRepository({ fetchImpl: clickhouse.fetchImpl });
    const first = finding({ version: 1 });
    const second = finding({ version: 1, evidenceRefs: [{ kind: "episode", id: "episode-2", step: 3 }] });
    const outcomes = await Promise.allSettled([
        repository.insertFinding("workspace-a/game", first),
        repository.insertFinding("workspace-a/game", second)
    ]);
    assert.equal(clickhouse.rows.size, 1, "one row per workspace, finding and revision");
    assert.deepEqual(new Set(clickhouse.tokens), new Set([JSON.stringify(["playtest_findings", "workspace-a/game", first.findingId, 1])]));
    assert.deepEqual(
        outcomes.map((outcome) => outcome.status),
        ["fulfilled", "rejected"]
    );
    const refusal = (outcomes[1] as PromiseRejectedResult).reason as PlaytestRevisionConflictError;
    assert.ok(refusal instanceof PlaytestRevisionConflictError);
    assert.deepEqual([refusal.table, refusal.id, refusal.revision], ["playtest_findings", first.findingId, 1]);

    await repository.insertFinding("workspace-a/game", first);
    assert.equal(clickhouse.rows.size, 1, "a retried insert of the stored revision is idempotent");
    await repository.insertFinding("workspace-a/game", { ...first, version: 2 });
    assert.equal(clickhouse.rows.size, 2, "the next revision has its own token");
});

test("the findings page selects only columns the findings table declares", async () => {
    const fake = makeClickHouseFetch();
    await new PlaytestRepository({ fetchImpl: fake.fetchImpl }).listFindings({ workspaceId: "workspace-a/game" });
    const create = PLAYTEST_SCHEMA_STATEMENTS.find((statement) => statement.includes("CREATE TABLE IF NOT EXISTS playtest_findings ("))!;
    const declared = new Set(create.matchAll(/^ {2}([a-z_]+) /gmu).map((match) => match[1]));
    const page = fake.calls
        .map((url) => url.searchParams.get("query") ?? "")
        .find((query) => query.includes("FROM playtest_findings") && !query.includes("count()"))!;
    const selected = /^SELECT (.+?) FROM \(/su
        .exec(page)![1]!
        .split(",")
        .map((column) => column.trim());
    assert.deepEqual(
        selected.filter((column) => !declared.has(column)),
        [],
        "a column the table lacks fails the read on a real server"
    );
});

test("revisioned tables keep a deduplication window, set once on a database that created them without it", () => {
    for (const table of ["playtest_findings", "playtest_frozen_benchmarks", "playtest_registered_experiments", "playtest_build_comparisons"]) {
        const setting = `SETTINGS non_replicated_deduplication_window = ${PLAYTEST_REVISION_DEDUPLICATION_WINDOW}`;
        const create = PLAYTEST_SCHEMA_STATEMENTS.find((statement) => statement.includes(`CREATE TABLE IF NOT EXISTS ${table} (`));
        assert.ok(create?.trimEnd().endsWith(setting), `${table} is created with the window`);
        assert.ok(
            PLAYTEST_REVISION_DEDUPLICATION_STATEMENTS.includes(
                `ALTER TABLE ${table} MODIFY SETTING non_replicated_deduplication_window = ${PLAYTEST_REVISION_DEDUPLICATION_WINDOW}`
            ),
            `an existing ${table} gets the window once`
        );
    }
});

test("a finding can be read by its own id, so a link that names it resolves", async () => {
    const fake = makeClickHouseFetch();
    const repository = new PlaytestRepository({
        clickhouseUrl: "http://clickhouse.test:8123",
        dbName: "test",
        fetchImpl: fake.fetchImpl
    });
    const named = finding();
    const otherIdentity = playtestFindingIdentity("workspace-a/game", { kind: "console-error", text: "pit-stop window closed early" });
    const otherFingerprint = createHash("sha256").update(playtestFindingIdentityHashInput(otherIdentity)).digest("hex");
    const other = finding({
        identity: otherIdentity,
        fingerprint: otherFingerprint,
        findingId: `finding-${otherFingerprint}`,
        title: "Another finding about the pit-stop window"
    });
    await repository.insertFinding("workspace-a/game", named);
    await repository.insertFinding("workspace-a/game", other);

    const page = await repository.listFindings({
        workspaceId: "workspace-a/game",
        findingId: other.findingId
    });
    assert.equal(page.total, 1);
    assert.equal(page.rows.length, 1);
    assert.equal(page.rows[0]?.findingId, other.findingId);

    // An id that names nothing reads as an empty page, not as another finding.
    const missing = await repository.listFindings({
        workspaceId: "workspace-a/game",
        findingId: `finding-${"0".repeat(64)}`
    });
    assert.equal(missing.total, 0);

    // The id is a bound parameter, not a value spliced into the statement.
    const select = fake.calls.find((url) => url.searchParams.get("query")?.includes("finding_id = {findingId:String}"))!;
    assert.equal(select.searchParams.get("param_findingId"), other.findingId);
});

test("a session's finding count is the findings whose latest revision cites it, in the order the sessions were named", async () => {
    const fake = makeClickHouseFetch();
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });
    // One finding first seen in episode-1 and reproduced by episode-2, later
    // reproduced again by episode-3: its latest revision cites all three.
    const reproduced = finding({
        version: 1,
        evidenceRefs: [
            { kind: "episode", id: "episode-1" },
            { kind: "episode", id: "episode-2" }
        ]
    });
    const extended = { ...reproduced, version: 2, evidenceRefs: [...reproduced.evidenceRefs, { kind: "episode", id: "episode-3" } as const] };
    // Another finding cites episode-2 twice in its evidence; it is still one finding.
    const otherIdentity = playtestFindingIdentity("workspace-a/game", { kind: "console-error", text: "pit-stop window closed early" });
    const otherFingerprint = createHash("sha256").update(playtestFindingIdentityHashInput(otherIdentity)).digest("hex");
    const other = finding({
        identity: otherIdentity,
        fingerprint: otherFingerprint,
        findingId: `finding-${otherFingerprint}`,
        evidenceRefs: [
            { kind: "episode", id: "episode-2", step: 1 },
            { kind: "episode", id: "episode-2", step: 4 },
            { kind: "replay-segment", id: "episode-4" }
        ]
    });
    // A finding in another workspace that cites episode-1 is not this workspace's.
    const foreignIdentity = playtestFindingIdentity("workspace-b/game", { kind: "page-error", text: "car clips through the barrier" });
    const foreignFingerprint = createHash("sha256").update(playtestFindingIdentityHashInput(foreignIdentity)).digest("hex");
    const foreign = finding({
        identity: foreignIdentity,
        fingerprint: foreignFingerprint,
        findingId: `finding-${foreignFingerprint}`,
        evidenceRefs: [{ kind: "episode", id: "episode-1" }]
    });
    await repository.insertFinding("workspace-a/game", reproduced);
    await repository.insertFinding("workspace-a/game", extended);
    await repository.insertFinding("workspace-a/game", other);
    await repository.insertFinding("workspace-b/game", foreign);

    assert.deepEqual(
        await repository.countFindingsCitingEpisodes("workspace-a/game", ["episode-3", "episode-1", "episode-2", "episode-4", "episode-1"]),
        [
            { episodeId: "episode-3", findingCount: 1 },
            { episodeId: "episode-1", findingCount: 1 },
            { episodeId: "episode-2", findingCount: 2 },
            // A replay-segment reference is not an episode the finding cites.
            { episodeId: "episode-4", findingCount: 0 }
        ]
    );

    // ClickHouse keeps only the latest revision of each finding, then only
    // those citing a named session; the workspace and every session are bound.
    const count = fake.calls.findLast((url) => url.searchParams.get("query")?.includes("FROM playtest_findings"))!;
    const query = count.searchParams.get("query")!;
    assert.match(query, /\) WHERE rn = 1 AND hasAny\(/u);
    assert.match(query, /\[\{citedEpisodeId0:String\},\{citedEpisodeId1:String\},\{citedEpisodeId2:String\},\{citedEpisodeId3:String\}\]/u);
    assert.equal(count.searchParams.get("param_workspaceId"), "workspace-a/game");
    assert.equal(count.searchParams.get("param_citedEpisodeId2"), "episode-2");

    // No session asks nothing; more than a page of sessions is refused.
    const calls = fake.calls.length;
    assert.deepEqual(await repository.countFindingsCitingEpisodes("workspace-a/game", []), []);
    assert.equal(fake.calls.length, calls);
    await assert.rejects(
        repository.countFindingsCitingEpisodes(
            "workspace-a/game",
            Array.from({ length: 501 }, (_, index) => `episode-${String(index)}`)
        ),
        /at most 500 bounded session IDs/u
    );
});

test("workspace scope and keyset cursors do not expose another workspace or repeat rows", async () => {
    const fake = makeClickHouseFetch();
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });
    for (let index = 0; index < 30; index += 1) {
        const item = episode(index, index < 20 ? "workspace-a/game" : "workspace-b/game");
        const rows = fake.tables.get("playtest_episodes") ?? [];
        rows.push(encodeEpisode(item) as unknown as Record<string, unknown>);
        fake.tables.set("playtest_episodes", rows);
    }
    const first = await repository.listEpisodes({ workspaceId: "workspace-a/game" }, { limit: 8 });
    const second = await repository.listEpisodes(
        { workspaceId: "workspace-a/game" },
        { limit: 8, ...(first.nextCursor && { cursor: first.nextCursor }) }
    );
    assert.equal(first.total, 20);
    assert.ok(second.rows.every((item) => item.identity.workspaceId === "workspace-a/game"));
    assert.equal(new Set([...first.rows, ...second.rows].map((item) => item.episodeId)).size, 16);
    await assert.rejects(repository.listEpisodes({ workspaceId: "workspace-a/game" }, { cursor: "not-a-cursor" }), PlaytestInvalidCursorError);
});

test("SQL-like workspace and filter values remain bound parameters", async () => {
    const fake = makeClickHouseFetch();
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });
    await repository.countEpisodes({
        workspaceId: "ws'; DROP TABLE playtest_episodes; --",
        batchId: "x' OR 1=1 --"
    });
    const query = fake.calls[0]!.searchParams.get("query")!;
    assert.doesNotMatch(query, /DROP TABLE|x' OR 1=1/u);
    assert.equal(fake.calls[0]!.searchParams.get("param_workspaceId"), "ws'; DROP TABLE playtest_episodes; --");
    assert.equal(fake.calls[0]!.searchParams.get("param_batchId"), "x' OR 1=1 --");
});

test("missing artifacts are distinct from malformed, unavailable, and failed ClickHouse sources", async () => {
    const missing = new PlaytestRepository({
        fetchImpl: async () => new Response("", { status: 200 })
    });
    assert.equal(await missing.getEpisode("workspace-a/game", "missing"), null);
    for (const fetchImpl of [
        (async () => new Response("not json", { status: 200 })) as typeof fetch,
        (async () =>
            Response.json(
                { total: "many" },
                {
                    status: 200
                }
            )) as typeof fetch,
        (async () => new Response("denied", { status: 503 })) as typeof fetch,
        (async () => {
            throw new Error("offline");
        }) as typeof fetch
    ]) {
        const repository = new PlaytestRepository({ fetchImpl });
        await assert.rejects(repository.listEpisodes({ workspaceId: "workspace-a/game" }), PlaytestSourceUnavailableError);
    }
});

test("idempotent schema stores complete canonical payloads but no human-response table or raw trace/frame bytes", async () => {
    const queries: string[] = [];
    const repository = new PlaytestRepository({
        fetchImpl: async (input) => {
            queries.push(new URL(String(input)).searchParams.get("query") ?? "");
            return new Response("", { status: 200 });
        }
    });
    await repository.ensureSchema();
    await repository.ensureSchema();
    // Eleven tables, each created on both calls.
    assert.equal(queries.filter((query) => query.includes("CREATE TABLE IF NOT EXISTS")).length, 22);
    assert.equal(queries.filter((query) => query.includes("ADD COLUMN IF NOT EXISTS fingerprint")).length, 2);
    assert.equal(queries.filter((query) => query.includes("MODIFY COLUMN") && query.includes("Nullable(UInt32)")).length, 8);
    assert.equal(queries.filter((query) => query.includes("playtest_launch_intents") && query.includes("DateTime64(3, 'UTC')")).length, 4);
    const createStatements = queries.filter((query) => query.includes("CREATE TABLE IF NOT EXISTS"));
    assert.ok(
        createStatements
            .filter((query) => !query.includes("playtest_launch_intents") && !query.includes("playtest_schema_migrations"))
            .every((query) => query.includes("payload_json"))
    );
    assert.ok(
        createStatements.some(
            (query) =>
                query.includes("playtest_launch_intents") &&
                query.includes("actor_id String") &&
                query.includes("launch_intent_hash String") &&
                query.includes("TTL toDate(created_at) + INTERVAL 90 DAY DELETE")
        )
    );
    assert.ok(queries.some((query) => query.includes("trace_hash_manifest")));
    assert.ok(queries.some((query) => query.includes("playtest_human_studies")));
    assert.ok(queries.some((query) => query.includes("playtest_human_summaries")));
    assert.ok(queries.every((query) => !/human_experience|participant_id|raw_trace|frame_bytes/u.test(query)));
});

test("Data persists actor/workspace-scoped launch receipts and detects conflicting request keys", async () => {
    const fake = makeClickHouseFetch();
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });
    const intent: PlaytestLaunchIntent = {
        workspaceId: "workspace-a/game",
        actorId: "operator-a",
        requestId: "request-1",
        launchIntentHash: "a".repeat(64),
        batchId: "batch-request-1",
        assignmentCount: 2,
        createdAt: "2026-10-16T12:00:00.000Z",
        expiresAt: "2026-11-15T12:00:00.000Z"
    };
    await repository.insertLaunchIntent(intent);
    const persisted = fake.tables.get("playtest_launch_intents")?.[0];
    assert.equal(persisted?.created_at, "2026-10-16 12:00:00.000");
    assert.equal(persisted?.expires_at, "2026-11-15 12:00:00.000");
    assert.deepEqual(await repository.getLaunchIntent("workspace-a/game", "operator-a", "request-1"), intent);
    const reopened = new PlaytestRepository({ fetchImpl: fake.fetchImpl });
    assert.deepEqual(
        await reopened.getLaunchIntent("workspace-a/game", "operator-a", "request-1"),
        intent,
        "the receipt remains recoverable from a new Data repository instance"
    );
    assert.equal(await repository.getLaunchIntent("workspace-a/game", "operator-b", "request-1"), null);
    assert.equal(await repository.getLaunchIntent("workspace-b/game", "operator-a", "request-1"), null);

    await repository.insertLaunchIntent({
        ...intent,
        launchIntentHash: "b".repeat(64),
        batchId: "batch-conflicting-request"
    });
    await assert.rejects(repository.getLaunchIntent("workspace-a/game", "operator-a", "request-1"), /conflicting launch-intent records/u);
});

test("latest-version lists share workspace scope, latest filtering, and keyset pagination", async () => {
    const calls: URL[] = [];
    const repository = new PlaytestRepository({
        fetchImpl: async (input) => {
            const url = new URL(String(input));
            calls.push(url);
            const query = url.searchParams.get("query") ?? "";
            return new Response(query.includes("count() AS total") ? '{"total":"0"}' : "", { status: 200 });
        }
    });
    const cursorDate = "2026-10-01T00:00:00.000Z";
    const cursor = encodePlaytestCursor({ orderedAt: cursorDate, tiebreakId: "cursor-row" });
    const pages = await Promise.all([
        repository.listFindings({ workspaceId: "workspace-a/game", investigationStatus: "new" }, { cursor }),
        repository.listReviews({ workspaceId: "workspace-a/game", episodeId: "episode-filter" }, { cursor }),
        repository.listHumanStudies({ workspaceId: "workspace-a/game", approved: true }, { cursor })
    ]);
    assert.deepEqual(
        pages.map((page) => [page.rows.length, page.total, page.nextCursor]),
        Array.from({ length: 3 }, () => [0, 0, null])
    );

    const specifications = [
        {
            table: "playtest_findings",
            partitionBy: "workspace_id, finding_id",
            idColumn: "finding_id",
            filter: "investigation_status = {investigationStatus:String}"
        },
        {
            table: "playtest_reviews",
            partitionBy: "workspace_id, review_id",
            idColumn: "review_id",
            filter: "has(episode_ids, {episodeId:String})"
        },
        {
            table: "playtest_human_studies",
            partitionBy: "workspace_id, study_id",
            idColumn: "study_id",
            filter: "approved = {approved:UInt8}"
        }
    ];

    for (const specification of specifications) {
        const isTableQuery = (query: string | null) => query?.includes(`FROM ${specification.table} WHERE`) ?? false;
        const selectCall = calls.find((url) => {
            const query = url.searchParams.get("query");
            return isTableQuery(query) && !query?.includes("count() AS total");
        });
        const countCall = calls.find((url) => {
            const query = url.searchParams.get("query");
            return isTableQuery(query) && query?.includes("count() AS total");
        });
        assert.ok(selectCall, `missing SELECT for ${specification.table}`);
        assert.ok(countCall, `missing count for ${specification.table}`);
        const selectQuery = selectCall.searchParams.get("query")!;
        const countQuery = countCall.searchParams.get("query")!;
        assert.ok(selectQuery.includes(`PARTITION BY ${specification.partitionBy}`));
        assert.ok(selectQuery.includes(`WHERE workspace_id = {workspaceId:String}) WHERE rn = 1`));
        assert.ok(selectQuery.includes(`ORDER BY created_at DESC, ${specification.idColumn} DESC LIMIT {limit:UInt32}`));
        assert.ok(selectQuery.indexOf("WHERE rn = 1") < selectQuery.indexOf(specification.filter));
        assert.ok(countQuery.includes("WHERE rn = 1 AND"));
        assert.ok(countQuery.indexOf("WHERE rn = 1") < countQuery.indexOf(specification.filter));
        assert.ok(selectQuery.includes(`AND ${specification.idColumn} < {cursorTiebreakId:String}`));
        assert.equal(selectCall.searchParams.get("param_workspaceId"), "workspace-a/game");
        assert.equal(selectCall.searchParams.get("param_cursorOrderedAt"), cursorDate);
        assert.equal(selectCall.searchParams.get("param_cursorTiebreakId"), "cursor-row");
        assert.equal(countCall.searchParams.get("param_workspaceId"), "workspace-a/game");
        assert.equal(countCall.searchParams.has("param_cursorOrderedAt"), false);
    }
});

test("human study metadata supports insertion, latest lookup, and filtered pagination", async () => {
    const fake = makeClickHouseFetch();
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });

    for (let index = 1; index <= 20; index += 1) {
        const item = humanStudy(index, index <= 12 ? "workspace-a/game" : "workspace-b/game");
        const rows = fake.tables.get("playtest_human_studies") ?? [];
        rows.push(encodeHumanStudy(item) as unknown as Record<string, unknown>);
        fake.tables.set("playtest_human_studies", rows);
    }

    const studyPage1 = await repository.listHumanStudies({ workspaceId: "workspace-a/game" }, { limit: 5 });
    assert.equal(studyPage1.total, 12);
    assert.equal(studyPage1.rows.length, 5);
    assert.ok(studyPage1.nextCursor);
    assert.ok(studyPage1.rows.every((row) => row.workspaceId === "workspace-a/game"));

    const studyPage2 = await repository.listHumanStudies({ workspaceId: "workspace-a/game" }, { limit: 5, cursor: studyPage1.nextCursor! });
    assert.equal(studyPage2.total, 12);
    assert.equal(studyPage2.rows.length, 5);
    const studyIds = new Set([...studyPage1.rows.map((r) => r.studyId), ...studyPage2.rows.map((r) => r.studyId)]);
    assert.equal(studyIds.size, 10);

    const approvedPage = await repository.listHumanStudies({
        workspaceId: "workspace-a/game",
        approved: true
    });
    assert.equal(approvedPage.total, 6);
    assert.equal(
        await repository.countHumanStudies({
            workspaceId: "workspace-a/game",
            approved: true
        }),
        6
    );

    const latestStudy = await repository.getLatestHumanStudy("workspace-a/game", "study-00001");
    assert.ok(latestStudy);
    assert.equal(latestStudy.studyId, "study-00001");
});

test("human summary suppression enforces privacy for <5 retained participants vs unsuppressed for >=5", async () => {
    const fake = makeClickHouseFetch();
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });

    // 1. Unsuppressed summary with >= 5 retained participants
    const unsuppressedSummary = humanSummary("study-5", 5);
    await repository.insertHumanSummary(unsuppressedSummary);

    const summaryResult5 = await repository.getHumanValidationSummary("workspace-a/game", "study-5");
    assert.ok(summaryResult5);
    assert.equal(summaryResult5.suppressionState, "unsuppressed");
    if (summaryResult5.suppressionState === "unsuppressed") {
        assert.equal(summaryResult5.retainedParticipants, 5);
        assert.equal(summaryResult5.items.length, 1);
        assert.equal(summaryResult5.items[0]?.itemId, "ENJ");
        assert.equal(summaryResult5.items[0]?.mean, 2.5);
        assert.equal(summaryResult5.items[0]?.respondentCount, 5);
        assert.deepEqual(summaryResult5.items[0]?.categoryCounts, {
            "-3": 0,
            "-2": 0,
            "-1": 0,
            "0": 0,
            "1": 1,
            "2": 2,
            "3": 2
        });
    }

    // 2. Suppressed summary with < 5 retained participants (small-cell response)
    const suppressedSummary = humanSummary("study-4", 4, 1, false);
    await repository.insertHumanSummary(suppressedSummary);

    const summaryResult4 = await repository.getHumanValidationSummary("workspace-a/game", "study-4");
    assert.ok(summaryResult4);
    assert.equal(summaryResult4.suppressionState, "suppressed");
    assert.equal(summaryResult4.suppressionReason, "small-cell-privacy-retained-participants-under-5");
    assert.equal("retainedParticipants" in summaryResult4, false);
    assert.equal("items" in summaryResult4, false);
    assert.equal("mean" in summaryResult4, false);
    assert.equal("distribution" in summaryResult4, false);
    assert.equal("categoryCounts" in summaryResult4, false);
    assert.equal("participantId" in summaryResult4, false);
});

test("withdrawals and tombstone revisions remove prior summary from active reads", async () => {
    const fake = makeClickHouseFetch();
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });

    // Revision 1: active unsuppressed summary with 6 retained participants
    await repository.insertHumanSummary(humanSummary("study-tombstone", 6, 1, false));

    const beforeWithdrawal = await repository.getHumanValidationSummary("workspace-a/game", "study-tombstone");
    assert.ok(beforeWithdrawal);
    assert.equal(beforeWithdrawal.suppressionState, "unsuppressed");

    // Revision 2: participant withdrawal / tombstone revision
    await repository.insertHumanSummary(humanSummary("study-tombstone", 0, 2, true));

    const afterWithdrawal = await repository.getHumanValidationSummary("workspace-a/game", "study-tombstone");
    assert.equal(afterWithdrawal, null);

    assert.equal(await repository.getLatestHumanSummary("workspace-a/game", "study-tombstone"), null);
});

test("human summary codec strictly rejects raw participant IDs, response IDs, and free text", () => {
    const base = humanSummary("study-leak", 5);

    assert.throws(
        () =>
            encodeHumanSummary({
                ...base,
                participantId: "p-12345"
            } as unknown as PlaytestHumanAggregateRecord),
        /Participant-identifying or raw response field "participantId" is prohibited/u
    );

    assert.throws(
        () =>
            encodeHumanSummary({
                ...base,
                pseudonymousParticipantId: "pseudo-12345"
            } as unknown as PlaytestHumanAggregateRecord),
        /Participant-identifying or raw response field "pseudonymousParticipantId" is prohibited/u
    );

    assert.throws(
        () =>
            encodeHumanSummary({
                ...base,
                freeText: "User said this was fun"
            } as unknown as PlaytestHumanAggregateRecord),
        /Participant-identifying or raw response field "freeText" is prohibited/u
    );

    assert.throws(
        () =>
            encodeHumanSummary({
                ...base,
                items: [
                    {
                        ...base.items[0]!,
                        participantId: "leak"
                    } as unknown as PlaytestHumanAggregateRecord["items"][number]
                ]
            }),
        /Raw participant or response fields are prohibited in human item summaries/u
    );
});

test("unavailable and malformed ClickHouse failures never appear as empty collections or zero counts across all entities", async () => {
    for (const fetchImpl of [
        (async () => new Response("not json", { status: 200 })) as typeof fetch,
        (async () => Response.json({ total: "invalid-count" }, { status: 200 })) as typeof fetch,
        (async () => new Response("service unavailable", { status: 503 })) as typeof fetch,
        (async () => {
            throw new Error("network partition");
        }) as typeof fetch
    ]) {
        const repository = new PlaytestRepository({ fetchImpl });

        await assert.rejects(repository.listHumanStudies({ workspaceId: "workspace-a/game" }), PlaytestSourceUnavailableError);
        await assert.rejects(repository.countHumanStudies({ workspaceId: "workspace-a/game" }), PlaytestSourceUnavailableError);
        await assert.rejects(repository.getLatestHumanStudy("workspace-a/game", "study-1"), PlaytestSourceUnavailableError);

        await assert.rejects(repository.getHumanValidationSummary("workspace-a/game", "study-1"), PlaytestSourceUnavailableError);
    }
});

test("a free-text session search is bound as a parameter and matches the session's own identity", async () => {
    const fake = makeClickHouseFetch();
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });
    await repository.listEpisodes({
        workspaceId: "workspace-a/game",
        query: "ep-b141d962"
    });
    const call = fake.calls[0]!;
    const query = call.searchParams.get("query") ?? "";
    // The search term is bound, never interpolated into the statement.
    assert.equal(call.searchParams.get("param_query"), "ep-b141d962");
    assert.doesNotMatch(query, /ep-b141d962/u);
    // It matches the columns that identify a session.
    assert.match(query, /positionCaseInsensitive\(episode_id/u);
    assert.match(query, /positionCaseInsensitive\(batch_id/u);
    // The count query narrows the same way, so "N matching sessions" agrees
    // with the rows on the page.
    const countCall = fake.calls.find((candidate) => (candidate.searchParams.get("query") ?? "").includes("count() AS total"));
    assert.ok(countCall);
    assert.match(countCall.searchParams.get("query") ?? "", /positionCaseInsensitive\(episode_id/u);
});

/**
Evaluate the `WHERE` clause the migration sends against one stored row, so a
predicate that matched too much would remove rows here as it would in
ClickHouse. Any clause outside this grammar fails the test.
*/
function isMatchedByWhere(where: string, row: Record<string, unknown>): boolean {
    const payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
    return where.split(" AND ").every((clause) => {
        const presence = /^JSONHas\(payload_json, '(\w+)'\)$/u.exec(clause);
        if (presence) return Object.hasOwn(payload, presence[1]!);
        const comparison = /^JSONExtractString\(payload_json, ([^)]+)\) (IN|!=) (.+)$/u.exec(clause);
        assert.ok(comparison, `unsupported migration predicate: ${clause}`);
        const strings = (text: string): string[] => Array.from(text.matchAll(/'([^']*)'/gu), (match) => match[1]!);
        const keys = strings(comparison[1]!);
        let value: unknown = payload;
        for (const key of keys) value = (value as Record<string, unknown> | undefined)?.[key];
        // JSONExtractString yields an empty string for a missing key.
        const isListed = strings(comparison[3]!).includes(typeof value === "string" ? value : "");
        return comparison[2] === "IN" ? isListed : !isListed;
    });
}

/**
In-memory ClickHouse that understands the schema warmup: every statement is
recorded and every row deletion, promotion read and insert is applied.
*/
function makeWarmupClickHouseFetch(seed: Readonly<Record<string, readonly object[]>>) {
    const tables = new Map(Object.entries(seed).map(([table, rows]) => [table, rows.map((row): Record<string, unknown> => ({ ...row }))]));
    const statements: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const query = url.searchParams.get("query") ?? String(init?.body ?? "");
        const table = /(?:INTO|FROM) (playtest_[a-z_]+)/u.exec(query)?.[1] ?? "";
        const where = query.replace(/^.* WHERE /u, "").replace(/ ORDER BY .*$/u, "");
        const rows = tables.get(table) ?? [];
        if (query.startsWith("INSERT INTO ")) {
            const inserted = String(init?.body ?? "")
                .split("\n")
                .filter(Boolean)
                .map((line) => JSON.parse(line) as Record<string, unknown>);
            tables.set(table, [...rows, ...inserted]);
        } else if (query.startsWith("SELECT migration_id FROM ")) {
            const id = url.searchParams.get("param_migrationId");
            const page = rows.filter((row) => row.migration_id === id).slice(0, 1);
            return new Response(page.map((row) => JSON.stringify(row)).join("\n"), { status: 200 });
        } else if (query.startsWith("SELECT * FROM ")) {
            const offset = Number(url.searchParams.get("param_offset"));
            const limit = Number(url.searchParams.get("param_limit"));
            const page = rows.filter((row) => isMatchedByWhere(where, row)).slice(offset, offset + limit);
            return new Response(page.map((row) => JSON.stringify(row)).join("\n"), { status: 200 });
        } else {
            statements.push(query);
            if (query.startsWith("DELETE FROM ")) {
                tables.set(
                    table,
                    rows.filter((row) => !isMatchedByWhere(where, row))
                );
            }
        }
        return new Response("", { status: 200 });
    };
    return { fetchImpl, statements, tables };
}

function storedRow(row: object, payload: Record<string, unknown>): Record<string, unknown> {
    return { ...row, payload_json: JSON.stringify(payload) };
}

/**
The assignment manifest exactly as a launch under a per-target approval froze it.
*/
function perTargetManifest(overrides: Readonly<Record<string, unknown>> = {}) {
    return hashedManifest({
        schema: "autodev-playtest-visual-assignment-manifest-v1",
        mode: "autonomous-visual",
        batchId: "visual-batch-1",
        workspaceId: "workspace-a/game",
        targetId: "target-visual-1",
        targetApprovalId: "approval-visual-1",
        targetRevision: 2,
        targetOrigin: "http://localhost:5173",
        policyId: "retired-policy",
        policyVersion: "retired-policy-v1",
        cohortId: null,
        areasOfFocus: "Explore the tutorial without submitting purchases.",
        limits: {
            episodeCount: 1,
            maxStepsPerEpisode: 40,
            wallTimeMs: 60_000,
            smartRequestsPerEpisode: 20,
            smartTokensPerEpisode: 10_000,
            screenshotCountPerEpisode: 40,
            artifactBytesPerEpisode: 10_000_000
        },
        createdAt: "2026-10-17T12:00:00.000Z",
        assignments: [{ assignmentId: "v-0001", ordinal: 0, maxSteps: 30 }],
        ...overrides
    });
}

/**
The assignment manifest exactly as a launch under a Runtime decision policy froze it.
*/
function decisionPolicyManifest(overrides: Readonly<Record<string, unknown>> = {}) {
    const { contentHash: _contentHash, player: _player, ...launch } = visualBatch().assignmentInventory.manifest;
    return hashedManifest({
        ...launch,
        schema: "autodev-playtest-visual-assignment-manifest-v2",
        policyId: "retired-policy",
        policyVersion: "retired-policy-v1",
        decisionBudget: { requestsPerEpisode: 20, tokensPerEpisode: 10_000, screenshotsPerEpisode: 40 },
        ...overrides
    });
}

/**
A visual batch exactly as the release that wrote batch v4, v5 or v6 stored it.
*/
function storedVisualBatch(version: number, manifest: object = perTargetManifest()): Record<string, unknown> {
    const batch = visualBatch(PROMOTED_LAUNCH);
    return storedRow(encodeBatch(batch), {
        ...batch,
        schema: `autodev-playtest-batch-v${String(version)}`,
        policyIds: ["retired-policy"],
        ...(version < 6 && { cohortIds: [] }),
        assignmentInventory: { status: "frozen-visual", manifest },
        ...(version === 4 && {
            scenarioIds: [],
            repository: null,
            gameBuild: null,
            configHash: null,
            rubricHash: null,
            actionSchemaHash: null,
            observationSchemaHash: null,
            eventSchemaHash: null,
            protocolVersion: null,
            coverageManifest: null,
            reviewSelection: { status: "unavailable", reason: "visual-discovery-session-level" },
            reviewPackets: [],
            reviewReceipts: [],
            provenance: { ...batch.provenance, rubricHash: null }
        })
    });
}

/**
A visual episode exactly as the release that wrote its version stored it.
*/
function storedVisualEpisode(version: number, episodeIndex = 3, targetOrigin: unknown = "http://localhost:5173"): Record<string, unknown> {
    const current = episode(episodeIndex);
    if (version === 12) {
        const { reproduction: _reproduction, ...v12 } = current;
        return storedRow(encodeEpisode(current), { ...v12, schema: "autodev-playtest-episode-v12" });
    }
    if (version === 11) {
        const { pageSignals: _pageSignals, toolCounts: _toolCounts, reproduction: _reproduction, ...v11 } = current;
        return storedRow(encodeEpisode(current), { ...v11, schema: "autodev-playtest-episode-v11" });
    }
    const {
        playerDebrief,
        launchSource,
        grant,
        persona,
        launchReceipt,
        toolTimeline: _toolTimeline,
        launchLogs: _launchLogs,
        pageSignals: _pageSignals,
        toolCounts: _toolCounts,
        reproduction: _reproduction,
        identity: { player: _player, ...identity },
        ...recorded
    } = current;
    const decisionPolicyFacts = {
        identity: { ...identity, policyId: "retired-policy", policyVersion: "retired-policy-v1" },
        strategy: "retired-visual-strategy",
        policyInferenceMs: 1
    };
    if (version === 10) {
        return storedRow(encodeEpisode(current), {
            ...recorded,
            ...decisionPolicyFacts,
            schema: "autodev-playtest-episode-v10",
            launchSource,
            grant,
            persona,
            launchReceipt,
            stuckPolicy: { minimumSteps: 4, maximumSameSteps: 3 },
            playerDebrief: { ...playerDebrief, schema: "autodev-playtest-player-debrief-v1" }
        });
    }
    const source = { ...current.executionProvenance.source, targetId: "target-visual-1", targetOrigin };
    return storedRow(encodeEpisode(current), {
        ...recorded,
        ...decisionPolicyFacts,
        schema: `autodev-playtest-episode-v${String(version)}`,
        ...(version >= 8 && { playerDebrief: { ...playerDebrief, schema: "autodev-playtest-player-debrief-v1" } }),
        executionProvenance: { ...current.executionProvenance, source, ...(version < 9 && { derivedFrom: null }) },
        ...(version < 9 && {
            branchLineage: null,
            scenarioFamily: null,
            policyCohort: null,
            metrics: [],
            identity: {
                ...decisionPolicyFacts.identity,
                scenarioId: null,
                configHash: null,
                seed: null,
                rngInitialStateHash: null,
                rngAlgorithm: null,
                rngVersion: null,
                protocolVersion: null
            }
        })
    });
}

async function warmedTables(seed: Readonly<Record<string, readonly object[]>>) {
    const fake = makeWarmupClickHouseFetch(seed);
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });
    await repository.ensureSchema();
    const oneTimeStatements = [
        ...PLAYTEST_RETIRED_EXECUTION_CLEANUP_STATEMENTS,
        ...PLAYTEST_RETIRED_DECISION_POLICY_STATEMENTS,
        ...PLAYTEST_RETIRED_FINDING_IDENTITY_STATEMENTS,
        ...PLAYTEST_REVISION_DEDUPLICATION_STATEMENTS
    ];
    for (const statement of oneTimeStatements) {
        assert.ok(fake.statements.includes(statement), `missing cleanup statement: ${statement}`);
    }
    assert.deepEqual(
        (fake.tables.get("playtest_schema_migrations") ?? []).map((row) => row.migration_id),
        [
            PLAYTEST_RETIRED_EXECUTION_MIGRATION_ID,
            PLAYTEST_RETIRED_DECISION_POLICY_MIGRATION_ID,
            PLAYTEST_RETIRED_FINDING_IDENTITY_MIGRATION_ID,
            PLAYTEST_REVISION_DEDUPLICATION_MIGRATION_ID
        ]
    );
    const afterFirstWarmup = new Map(Array.from(fake.tables, ([table, rows]) => [table, [...rows]]));
    const statementsBeforeRerun = fake.statements.length;
    await repository.ensureSchema();
    assert.deepEqual(fake.tables, afterFirstWarmup, "a rerun changes nothing");
    const rerun = fake.statements.slice(statementsBeforeRerun);
    assert.ok(
        oneTimeStatements.every((statement) => !rerun.includes(statement)),
        "a recorded migration is never reissued"
    );
    return (table: string): readonly Record<string, unknown>[] => fake.tables.get(table) ?? [];
}

test("schema warmup keeps every visual batch and removes the retired ones", async () => {
    const current = encodeBatch(visualBatch());
    const later = storedRow(current, { ...visualBatch(), schema: "autodev-playtest-batch-v8" });
    const retired = [
        ...[1, 2, 3].map((version) => ({ schema: `autodev-playtest-batch-v${String(version)}` })),
        { schema: "autodev-playtest-batch-v4", executionMode: "engine-run" }
    ].map((payload) => storedRow(current, payload));

    const rows = await warmedTables({
        playtest_batches: [current, later, storedVisualBatch(4), storedVisualBatch(5), storedVisualBatch(6, decisionPolicyManifest()), ...retired]
    });

    // A run under a per-target approval opened a running URL. It keeps every
    // fact it recorded; a budget nothing capped and the grant it never had are
    // null. A run under a Runtime decision policy keeps its launch; it had no
    // dispatched player, and the policy and its decision budget are dropped.
    const promoted = encodeBatch(visualBatch(PROMOTED_LAUNCH));
    const promotedDecisionRun = encodeBatch(visualBatch({ player: null }));
    assert.deepEqual(rows("playtest_batches"), [current, later, promoted, promoted, promotedDecisionRun]);
});

test("schema warmup keeps every visual episode and removes the retired ones", async () => {
    const current = encodeEpisode(episode(1));
    const later = storedRow(current, { ...episode(1), schema: "autodev-playtest-episode-v14" });
    const visualVersions = [5, 6, 7, 8, 9];
    const retired = [
        ...[1, 2, 3, 4].map((version) => ({ schema: `autodev-playtest-episode-v${String(version)}` })),
        ...visualVersions.slice(0, -1).map((version) => ({
            schema: `autodev-playtest-episode-v${String(version)}`,
            executionProvenance: { mode: "engine-run" }
        }))
    ].map((payload) => storedRow(current, payload));

    const rows = await warmedTables({
        playtest_episodes: [
            current,
            later,
            ...visualVersions.map((version) => storedVisualEpisode(version, version)),
            storedVisualEpisode(10, 10),
            storedVisualEpisode(11, 11),
            storedVisualEpisode(12, 12),
            ...retired
        ]
    });

    const [keptCurrent, keptLater, ...promotedRows] = rows("playtest_episodes");
    const promoted = promotedRows.slice(0, visualVersions.length);
    const [promotedDecisionEpisode, promotedPlayerEpisode, promotedObservedEpisode] = promotedRows.slice(visualVersions.length);
    assert.deepEqual([keptCurrent, keptLater], [current, later]);
    assert.deepEqual(
        promoted.map((row) => decodeEpisode(row)),
        visualVersions.map((version) => ({
            ...episode(version),
            launchSource: { kind: "url", origin: "http://localhost:5173" },
            grant: null,
            persona: null,
            launchReceipt: null,
            identity: { ...episode(version).identity, player: null }
        }))
    );
    assert.deepEqual(decodeEpisode(promotedDecisionEpisode!), { ...episode(10), identity: { ...episode(10).identity, player: null } });
    // A v11 episode keeps its player, tool timeline and launch logs; only the
    // page signals and tool counts it never recorded are unrecorded.
    assert.deepEqual(decodeEpisode(promotedPlayerEpisode!), episode(11));
    // A v12 episode keeps its page signals and tool counts; it was no reproduction.
    assert.deepEqual(decodeEpisode(promotedObservedEpisode!), episode(12));
    assert.equal(promotedRows.length, visualVersions.length + 3);
});

test("a decision policy's debrief promotes to the report it was, naming no player", async () => {
    const stored = (playerDebrief: Record<string, unknown>) => {
        const row = storedVisualEpisode(10, 10);
        return storedRow(row, { ...JSON.parse(row.payload_json as string), playerDebrief });
    };
    const rows = await warmedTables({
        playtest_episodes: [
            stored({ schema: "autodev-playtest-player-debrief-v1", status: "not-applicable", reason: "non-reflective-policy" }),
            stored({ schema: "autodev-playtest-player-debrief-v1", status: "unavailable", reason: "model-response-invalid" })
        ]
    });
    assert.deepEqual(
        rows("playtest_episodes").map((row) => decodeEpisode(row).playerDebrief),
        [
            { schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA, status: "absent", reason: "legacy-no-report" },
            { schema: PLAYTEST_PLAYER_DEBRIEF_SCHEMA, status: "unavailable", reason: "player-report-not-authored" }
        ]
    );
});

test("schema warmup keeps discovery reviews and current findings and removes the retired ones", async () => {
    const review = encodeDiscoveryReview("workspace-a/game", discoveryReview());
    const laterReview = storedRow(review, { schema: "autodev-playtest-discovery-session-review-v3" });
    const retiredReviews = [1, 2, 3, 4, 5, 6].map((version) => storedRow(review, { schema: `autodev-playtest-session-review-v${String(version)}` }));
    const currentFinding = encodeFinding("workspace-a/game", finding());
    const laterFinding = storedRow(currentFinding, { identity: { identitySchema: "autodev-playtest-finding-identity-v4" } });
    const retiredFindings = [
        {},
        ...[1, 2].map((version) => ({ identity: { identitySchema: `autodev-playtest-finding-identity-v${String(version)}` } }))
    ].map((payload) => storedRow(currentFinding, payload));

    const rows = await warmedTables({
        playtest_reviews: [review, laterReview, ...retiredReviews],
        playtest_findings: [currentFinding, laterFinding, ...retiredFindings]
    });

    assert.deepEqual(rows("playtest_reviews"), [review, laterReview]);
    assert.deepEqual(rows("playtest_findings"), [currentFinding, laterFinding]);
});

test("schema warmup promotes a review of one episode to a review of a one-episode packet", async () => {
    const current = discoveryReview();
    const { episodes: _episodes, crossSessionContext: _crossSessionContext, measures: _measures, ...rest } = current;
    const stored = encodeDiscoveryReview("workspace-a/game", current);
    // A one-episode review cited its evidence without naming the episode
    // that holds it; promotion names its only episode on every citation.
    const uncited = <T extends { readonly evidenceRefs: readonly { readonly episodeId: string }[] }>(entries: readonly T[]) =>
        entries.map((entry) => ({ ...entry, evidenceRefs: entry.evidenceRefs.map(({ episodeId: _episodeId, ...locator }) => locator) }));
    const oneEpisodeReview = {
        ...stored,
        episode_ids: [],
        payload_json: JSON.stringify({
            ...rest,
            observations: uncited(rest.observations),
            interpretations: uncited(rest.interpretations),
            alternativeExplanations: uncited(rest.alternativeExplanations),
            experiments: uncited(rest.experiments),
            schema: "autodev-playtest-discovery-session-review-v1",
            batchId: "batch-visual-1",
            episodeId: "ep-visual-1"
        })
    };
    assert.deepEqual(JSON.parse(oneEpisodeReview.payload_json).observations[0].evidenceRefs, [{ kind: "episode", id: "ep-visual-1" }]);
    const rows = await warmedTables({ playtest_reviews: [oneEpisodeReview] });
    assert.deepEqual(rows("playtest_reviews").map(decodeDiscoveryReview), [current]);
});

test("a review of sibling episodes is stored once, found from each episode and listed once", async () => {
    const fake = makeClickHouseFetch();
    const repository = new PlaytestRepository({ fetchImpl: fake.fetchImpl });
    const review: PlaytestDiscoverySessionReview = {
        ...discoveryReview(),
        episodes: [
            { batchId: "batch-visual-1", episodeId: "ep-visual-1" },
            { batchId: "batch-visual-2", episodeId: "ep-visual-2" }
        ]
    };
    await repository.insertDiscoveryReview(review);
    const [row] = fake.tables.get("playtest_reviews") ?? [];
    assert.deepEqual([row?.episode_id, row?.episode_ids], ["ep-visual-1", ["ep-visual-1", "ep-visual-2"]]);
    assert.equal(fake.tables.get("playtest_reviews")?.length, 1);
    assert.throws(() => decodeDiscoveryReview({ ...row, episode_ids: ["ep-visual-1"] }), PlaytestSourceUnavailableError);

    await repository.getLatestDiscoveryReviewForEpisode("workspace-a/game", "ep-visual-2");
    assert.match(fake.calls.at(-1)!.searchParams.get("query") ?? "", /has\(episode_ids, \{episodeId:String\}\)/u);
    const page = await repository.listReviews({ workspaceId: "workspace-a/game" });
    assert.deepEqual(
        page.rows.map((summary) => summary.episodeIds),
        [["ep-visual-1", "ep-visual-2"]]
    );
});

test("schema warmup keeps every human study, aggregate and withdrawal", async () => {
    const studies = [humanStudy(1), humanStudy(2)];
    const summaries = [humanSummary("study-00001", 6), humanSummary("study-00002", 0, 2, true)];

    const rows = await warmedTables({
        playtest_human_studies: [
            encodeHumanStudy(studies[0]!),
            storedRow(encodeHumanStudy(studies[1]!), { ...studies[1]!, benchmarkId: "benchmark-1" })
        ],
        playtest_human_summaries: [
            encodeHumanSummary(summaries[0]!),
            storedRow(encodeHumanSummary(summaries[1]!), { ...summaries[1]!, benchmarkId: "benchmark-1" })
        ]
    });

    assert.deepEqual(rows("playtest_human_studies"), studies.map(encodeHumanStudy));
    assert.deepEqual(rows("playtest_human_summaries"), summaries.map(encodeHumanSummary));
});

test("schema warmup fails closed and keeps every stored visual row when one cannot be promoted", async () => {
    const altered = { ...perTargetManifest(), targetOrigin: "http://localhost:5174" };
    const unpromotable: Readonly<Record<string, readonly Record<string, unknown>[]>> = {
        playtest_batches: [
            storedVisualBatch(5, altered),
            storedVisualBatch(5, perTargetManifest({ cohortId: "validated-first-time" })),
            storedVisualBatch(5, perTargetManifest({ unknownFact: true })),
            storedVisualBatch(5, perTargetManifest({ targetOrigin: "http://games.example.test" })),
            storedVisualBatch(6, { ...decisionPolicyManifest(), persona: "first-time-player" }),
            storedVisualBatch(6, decisionPolicyManifest({ unknownFact: true }))
        ],
        playtest_episodes: [
            storedVisualEpisode(9, 1, null),
            storedVisualEpisode(9, 1, "http://localhost:5173/private"),
            storedRow(encodeEpisode(episode(1)), {
                schema: "autodev-playtest-episode-v8",
                executionProvenance: { mode: "autonomous-visual" }
            })
        ]
    };
    for (const [table, rows] of Object.entries(unpromotable)) {
        for (const unreadable of rows) {
            const stored = [table === "playtest_batches" ? storedVisualBatch(5) : storedVisualEpisode(9), unreadable];
            const fake = makeWarmupClickHouseFetch({ [table]: stored });
            await assert.rejects(new PlaytestRepository({ fetchImpl: fake.fetchImpl }).ensureSchema(), (error: unknown) => {
                assert.ok(error instanceof PlaytestSourceUnavailableError);
                assert.match(error.message, new RegExp(`${table} row .* does not satisfy the current contract; nothing was deleted`, "u"));
                return true;
            });
            assert.deepEqual(fake.tables.get(table), stored);
        }
    }
});
