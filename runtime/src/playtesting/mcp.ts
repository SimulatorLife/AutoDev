/**
Runtime-hosted Playtesting MCP server implementation.
*/
import { createHash } from "node:crypto";

import {
    assertPlaytestDiscoveryReviewDraft,
    assertPlaytestDiscoverySessionReview,
    canonicalPlaytestJson,
    computePlaytestObservationalMeasures,
    CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_MAX_EPISODES,
    CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_EPISODE_REVIEW_STATUSES,
    CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_READINESS_SCHEMA,
    CONTROL_API_PLAYTESTING_REVIEWS_SCHEMA_ID,
    controlApiPlaytestingAnalysesResponseSchema,
    controlApiPlaytestingAnalysisDispatchResponseSchema,
    controlApiPlaytestingEpisodeFindingCountsResponseSchema,
    type ControlApiPlaytestingPageResponse,
    controlApiPlaytestingPageResponseSchema,
    controlApiPlaytestingReadinessResponseSchema,
    type ControlApiPlaytestingResource,
    controlApiPlaytestingReviewsResponseSchema,
    controlApiPlaytestingSessionReferenceSchema,
    controlApiPlaytestingWindowReadOutputSchema,
    groundPlaytestDiscoveryReviewInPacket,
    hasControlCharacters,
    isPlaytestFindingId,
    jsonDocumentInput,
    PLAYTEST_BENCHMARK_MEASURE_ROLES,
    PLAYTEST_COMPARISON_DISPOSITIONS,
    PLAYTEST_COMPARISON_MEASURE_IDS,
    PLAYTEST_MEASURE_DIRECTIONS,
    PLAYTEST_SHA_PATTERN,
    PLAYTEST_WORKSPACE_ID_PATTERN,
    type PlaytestDiscoveryReviewDraft,
    type PlaytestDiscoverySessionReview,
    type PlaytestEpisode,
    type PlaytestEvidenceLocator,
    type PlaytestGroundedDiscoveryReviewClaims,
    playtestLaunchRequestSchema,
    PLAYTESTS_BATCH_STATES,
    PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
    PLAYTESTS_EPISODE_STATES,
    PLAYTESTS_FINDING_EVIDENCE_STATUSES,
    PLAYTESTS_FINDING_INVESTIGATION_STATUSES,
    PLAYTESTS_GAME_OUTCOMES,
    PLAYTESTS_HUMAN_INSTRUMENTS,
    PLAYTESTS_MAX_ANALYSIS_SESSIONS,
    PLAYTESTS_SEVERITIES,
    PLAYTESTS_VERIFICATION_STAGES,
    SHA256_PATTERN,
    triagePlaytestFindings
} from "@simulatorlife/autodev-core";
import { PlaytestInvalidCursorError, PlaytestRepository, PlaytestSourceUnavailableError } from "@simulatorlife/autodev-data/playtesting";
import { WorkspacePlaytestingGrantRepository } from "@simulatorlife/autodev-data/workspaces";
import { RuntimePlaytestStatAnalysis } from "@simulatorlife/autodev-runtime/playtesting/statistics";
import { Cli, z } from "incur";

import {
    defaultPlaytestingRepositoryReadiness,
    doesWorkspaceExist,
    startDefaultPlaytestingRepositoryWarmup,
    startDefaultPlaytestingRepositoryWarmupIfIdle
} from "../control-api/playtesting.ts";
import { registerAutoDevelopmentOperationPolicy } from "../operations/policy-metadata.ts";
import { writeErrorLine } from "../shared/output.ts";
import { type PlaytestArtifactWindowReadResult } from "./artifact-store.ts";
import {
    createPlaytestBenchmark,
    decidePlaytestComparison,
    PLAYTEST_COMPARISON_HTTP_ERROR_STATUSES,
    type PlaytestComparisonRepository,
    type PlaytestComparisonStatistics,
    registerPlaytestExperiment,
    runPlaytestComparison
} from "./comparisons.ts";
import { readPlaytestingEpisodeDetail } from "./episode-detail.ts";
import {
    createPlaytestFindingFromReproduction,
    draftPlaytestIssue,
    PLAYTEST_FINDING_HTTP_ERROR_STATUSES,
    PLAYTEST_ISSUE_DRAFT_HTTP_ERROR_STATUSES
} from "./findings.ts";
import {
    type PlaytestingHumanStudyOperationOptions,
    type PlaytestingHumanStudyRepository,
    registerPlaytestingHumanStudyOperations
} from "./human-study-operations.ts";
import {
    playtestActiveRunsOutputSchema,
    playtestBenchmarkOutputSchema,
    playtestCapabilitiesOutputSchema,
    playtestComparisonOutputSchema,
    playtestDiscoverySessionReviewOutputSchema,
    playtestEpisodePageOutputSchema,
    playtestEpisodeReadOutputSchema,
    playtestEvidencePacketPreparationOutputSchema,
    playtestExperimentOutputSchema,
    playtestFindingOutputSchema,
    playtestFindingTriageOutputSchema,
    playtestIssueDraftOutputSchema,
    playtestRunCancellationOutputSchema,
    playtestRunRequestLookupOutputSchema,
    playtestRunStartedOutputSchema,
    playtestRunStatusOutputSchema
} from "./operation-output-schemas.ts";
import {
    assertPlaytestToolRole,
    authorizeWorkspace,
    LAUNCH_INTENT_REQUEST_ID_PATTERN,
    PLAYTEST_LAUNCH_REFUSAL_STATUSES,
    PLAYTEST_OWNER_ROLES,
    PLAYTEST_REPLAY_SEGMENT_KIND,
    type PlaytestAnalystPacketReference,
    type PlaytestAnalystReviewDispatch,
    type PlaytestAnalystReviewDispatchPacket,
    type PlaytestingRepositoryOps,
    PlaytestMcpAuthorizationError,
    PlaytestMcpConflictError,
    playtestMcpErrorDetails,
    type PlaytestMcpSession,
    PlaytestMcpUnavailableError,
    PlaytestMcpValidationError,
    PlaytestReviewNarrativeValidationError,
    type PlaytestRunControl,
    type PlaytestRunControlOptions,
    PlaytestSessionContextError,
    readPreparedReviewPacket,
    REVIEWER_ROLE,
    RUN_STATUS_READER_ROLES,
    RUNTIME_VERSION
} from "./run-control.ts";

const PLAYTEST_READ_ONLY_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false } as const;
const PLAYTEST_MUTATION_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false } as const;
const PLAYTEST_CANCELLATION_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true } as const;
const EPISODE_FILTER_MAX_LENGTH = 256;
const PLAYTESTING_PAGE_LIMIT_PATTERN = /^[1-9]\d{0,2}$/u;
const EPISODE_FILTER_DATE_PATTERN = /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/u;
const episodeFilterTextSchema = z
    .string()
    .trim()
    .min(1)
    .max(EPISODE_FILTER_MAX_LENGTH)
    .refine((value) => !hasControlCharacters(value), "Filter contains control characters.");
const episodeFilterDateSchema = episodeFilterTextSchema.refine(
    (value) => EPISODE_FILTER_DATE_PATTERN.test(value) && Number.isFinite(Date.parse(value)),
    "Filter must be an ISO date-time with a timezone."
);
const playtestEpisodeListInputSchema = z
    .strictObject({
        workspaceId: z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN).optional(),
        q: episodeFilterTextSchema.optional(),
        batchId: episodeFilterTextSchema.optional(),
        buildSha: z.string().regex(PLAYTEST_SHA_PATTERN).optional(),
        status: z.enum([...PLAYTESTS_EPISODE_STATES]).optional(),
        gameOutcome: z.enum([...PLAYTESTS_GAME_OUTCOMES]).optional(),
        reviewStatus: z.enum([...CONTROL_API_PLAYTESTING_EPISODE_REVIEW_STATUSES]).optional(),
        startedAtFrom: episodeFilterDateSchema.optional(),
        startedAtTo: episodeFilterDateSchema.optional(),
        cursor: z.string().min(1).max(2048).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(50)
    })
    .superRefine(({ startedAtFrom, startedAtTo }, context) => {
        if (startedAtFrom && startedAtTo && Date.parse(startedAtFrom) > Date.parse(startedAtTo)) {
            context.addIssue({ code: "custom", message: "'startedAtFrom' must not be after 'startedAtTo'." });
        }
    });

export interface PlaytestMcpSessionProvider {
    current(request?: Request, workspaceId?: string): Promise<PlaytestMcpSession> | PlaytestMcpSession;
}

export interface PlaytestMcpOptions extends PlaytestRunControlOptions {
    readonly sessionProvider: PlaytestMcpSessionProvider;
    /**
    Process-shared Runtime owner; the MCP facade never creates another
    scheduler. Analyst status and operator dispatch use its scoped review methods.
    */
    readonly playtestRunControl: (PlaytestRunControl & Partial<PlaytestAnalystReviewDispatch<PlaytestAnalystReviewDispatchPacket>>) | null;
    readonly playtestingHumanStudyRepository?: PlaytestingHumanStudyRepository;
    readonly restrictedHumanResponseRepository?: PlaytestingHumanStudyOperationOptions["responses"];
    readonly humanStudyPreferenceStatistics?: PlaytestingHumanStudyOperationOptions["preferenceStatistics"];
    /**
  Benchmarks, experiments and comparisons; defaults to the Data repository.
  */
    readonly playtestComparisonRepository?: PlaytestComparisonRepository;
    /**
  The pinned statistics worker comparisons take their intervals from.
  */
    readonly playtestComparisonStatistics?: PlaytestComparisonStatistics;
    /**
  The time benchmarks, experiments, comparisons and dispositions are stamped
  with; defaults to the system clock.
  */
    readonly playtestComparisonClock?: () => Date;
    readonly playtestingDataReadiness?: {
        readonly status: () => "initializing" | "ready" | "unavailable";
        readonly startIfIdle: () => void;
        readonly retry: () => void;
    };
}

/**
The session of an MCP call. Whoever's credential carries it, a tool call is
an agent's and never the Console operator's own choice.
*/
function withoutOperatorAuthority({ operatorAuthenticated: _operatorAuthenticated, ...session }: PlaytestMcpSession): PlaytestMcpSession {
    return session;
}

function requirePlaytestRunControl(control: PlaytestRunControl | null): PlaytestRunControl {
    if (!control) {
        throw new PlaytestMcpUnavailableError("The Runtime Playtesting run owner is unavailable to this MCP role.");
    }
    return control;
}

function analystPacketReferences(packets: readonly PlaytestAnalystReviewDispatchPacket[]): readonly PlaytestAnalystPacketReference[] {
    return packets.map((packet) =>
        "packetId" in packet ? packet : { episodeId: packet.episodeId, batchId: packet.batchId, packetId: packet.packet.packetId }
    );
}

function requirePlaytestAnalystReviewDispatch(
    control: (PlaytestRunControl & Partial<PlaytestAnalystReviewDispatch<PlaytestAnalystReviewDispatchPacket>>) | null
): PlaytestRunControl & PlaytestAnalystReviewDispatch<PlaytestAnalystReviewDispatchPacket> {
    if (!control?.dispatchAnalystReview || !control.listAnalystReviewRuns) {
        throw new PlaytestMcpUnavailableError("The Runtime analyst review owner is unavailable to this MCP role.");
    }
    return control as PlaytestRunControl & PlaytestAnalystReviewDispatch<PlaytestAnalystReviewDispatchPacket>;
}

function assertPlaytestRepositoryAvailable<T extends object>(
    repository: T | null | undefined,
    workspaceId: string | undefined,
    session: PlaytestMcpSession,
    message: string
): asserts repository is T {
    if (repository) return;
    authorizeWorkspace(workspaceId, session);
    throw new PlaytestMcpUnavailableError(message);
}

function mapPlaytestingPageReadError(error: unknown): unknown {
    if (error instanceof PlaytestInvalidCursorError) {
        return new PlaytestSessionContextError(400, "autodev_control_playtesting_invalid_cursor", error.message);
    }
    if (error instanceof PlaytestSourceUnavailableError) {
        return new PlaytestSessionContextError(503, "autodev_control_playtesting_source_unavailable", "The Playtesting data source is unavailable.");
    }
    return error;
}

function authorizeReadinessWorkspace(
    workspaceId: string,
    session: PlaytestMcpSession,
    readWorkspaceCatalog: PlaytestRunControlOptions["readWorkspaceCatalog"]
): string {
    const targetWorkspaceId = authorizeWorkspace(workspaceId, session);
    const catalog = readWorkspaceCatalog?.();
    if (!catalog || catalog.status !== "valid") {
        throw new PlaytestSessionContextError(
            503,
            "autodev_control_playtesting_workspace_catalog_unavailable",
            "The canonical workspace catalog is unavailable."
        );
    }
    if (!doesWorkspaceExist(targetWorkspaceId, catalog)) {
        throw new PlaytestSessionContextError(404, "autodev_control_playtesting_workspace_not_found", "The requested workspace was not found.");
    }
    return targetWorkspaceId;
}

function playtestingPageEnvelope<R extends ControlApiPlaytestingResource>(
    resource: R,
    workspaceId: string,
    page: ControlApiPlaytestingPageResponse<R>["page"]
): ControlApiPlaytestingPageResponse<R> {
    return controlApiPlaytestingPageResponseSchema(resource).parse({
        schema: CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID,
        workspaceId,
        resource,
        readOnly: true,
        page
    });
}

function assertPlaytestRepositoryCapability<T extends object, K extends keyof T>(
    repository: T | null | undefined,
    capability: K,
    workspaceId: string | undefined,
    session: PlaytestMcpSession,
    message: string
): asserts repository is T & { [Property in K]-?: NonNullable<T[Property]> } {
    // The capability is a repository method, so it lives on the prototype and
    // `Object.hasOwn` would report it as absent. The value itself is what
    // decides whether the capability is bound.
    const capabilityValue = repository?.[capability];
    if (capabilityValue) return;
    authorizeWorkspace(workspaceId, session);
    throw new PlaytestMcpUnavailableError(message);
}

function assertPlaytestStepRange(fromStep: number, toStep: number): void {
    if (toStep < fromStep || toStep - fromStep > 4095 || toStep >= 100_000) {
        throw new PlaytestMcpValidationError("The requested step range must be ordered and bounded to at most 4096 steps.");
    }
}
const FINDING_READER_ROLES = new Set(["root", "orchestrator", "validator", "operator"]);
const PLAYTEST_PAGE_READER_ROLES = new Set([...FINDING_READER_ROLES, "control-viewer"]);
const PLAYTEST_PAGE_HTTP_ERROR_STATUSES = {
    autodev_control_playtesting_session_required: 401,
    autodev_control_playtesting_workspace_catalog_unavailable: 503,
    autodev_control_playtesting_workspace_not_found: 404,
    autodev_control_playtesting_invalid_cursor: 400,
    autodev_control_playtesting_source_initializing: 503,
    autodev_control_playtesting_source_unavailable: 503,
    autodev_control_playtesting_unavailable: 503,
    playtest_forbidden: 403,
    playtest_invalid_request: 400,
    playtest_data_source_unavailable: 503,
    playtest_unavailable: 503
} as const;
/**
How the run operations answer a caller they refuse.
*/
const PLAYTEST_RUN_HTTP_ERROR_STATUSES = {
    autodev_control_playtesting_session_required: 401,
    autodev_control_playtesting_invalid_session: 400,
    autodev_control_playtesting_invalid_request: 400,
    autodev_control_playtesting_forbidden: 403,
    autodev_control_playtesting_workspace_catalog_unavailable: 503,
    autodev_control_playtesting_workspace_not_found: 404,
    playtest_forbidden: 403,
    playtest_invalid_request: 400,
    playtest_request_id_conflict: 409,
    playtest_data_source_unavailable: 503,
    playtest_unavailable: 503
} as const;
const REVIEW_NARRATIVE_WORD_SEPARATOR_PATTERN = /\s+/u;

function isReviewerRole(role: string): role is typeof REVIEWER_ROLE {
    return role === REVIEWER_ROLE;
}

/**
The sessions a packet covers, each in the authorized workspace.
*/
function readPacketEpisodes(
    repository: Pick<PlaytestingRepositoryOps, "getEpisode">,
    workspaceId: string,
    episodeIds: readonly string[]
): Promise<readonly PlaytestEpisode[]> {
    return Promise.all(
        episodeIds.map(async (episodeId) => {
            const episode = await repository.getEpisode(workspaceId, episodeId);
            if (!episode) throw new PlaytestMcpValidationError("A requested session does not exist in the authorized workspace.");
            return episode;
        })
    );
}

function assertAnalystEpisodeSelected(session: PlaytestMcpSession, episodeId: string, toolName: string): void {
    if (!isReviewerRole(session.role)) return;
    if (!session.selectedEpisodeIds?.includes(episodeId)) {
        throw new PlaytestMcpAuthorizationError(`${toolName} is limited to the sessions selected by Runtime for this analyst task.`);
    }
}

const evidenceLocatorSchema = z.strictObject({
    kind: z.enum(["episode", "event", "frame", "review", "finding", PLAYTEST_REPLAY_SEGMENT_KIND]),
    id: z.string().min(1).max(256),
    step: z.number().int().min(0).optional(),
    revision: z.number().int().min(0).optional(),
    frameIndex: z.number().int().min(0).optional(),
    phaseId: z.string().max(256).optional()
});
const requiredPlaytestText256Schema = z.string().min(1).max(256);
const requiredPlaytestText1024Schema = z.string().min(1).max(1024);
const requiredPlaytestText4096Schema = z.string().min(1).max(4096);
const evidenceLocatorListSchema = z.array(evidenceLocatorSchema).min(1).max(64);
const discoveryControlListSchema = z.array(requiredPlaytestText1024Schema).min(1).max(16);

const discoveryExperimentSchema = z.strictObject({
    hypothesis: requiredPlaytestText4096Schema,
    falsifier: requiredPlaytestText4096Schema,
    controls: discoveryControlListSchema,
    budget: requiredPlaytestText1024Schema,
    evidenceRefs: evidenceLocatorListSchema
});
const discoveryExperimentListSchema = z.array(discoveryExperimentSchema).max(32);

const findingOverrideSchema = z.object({
    findingId: requiredPlaytestText256Schema,
    author: requiredPlaytestText256Schema,
    reason: requiredPlaytestText1024Schema,
    forcedSeverity: z.enum([...PLAYTESTS_SEVERITIES])
});
const findingOverridesSchema = z.array(findingOverrideSchema).max(200).optional();
function selectWindowRange(input: {
    readonly result: PlaytestArtifactWindowReadResult;
    readonly fromStep: number;
    readonly toStep: number;
    readonly maxBytes: number | undefined;
}): { readonly bytes: Uint8Array; readonly lineCount: number } {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(input.result.bytes);
    const matchedLines: string[] = [];
    const seenSteps = new Set<number>();
    for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            throw new PlaytestMcpValidationError("The linked episode trace contains malformed JSON evidence.");
        }
        const step = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { step?: unknown }).step : undefined;
        if (typeof step !== "number" || !Number.isSafeInteger(step) || step < 0) {
            throw new PlaytestMcpValidationError("The linked episode trace contains an invalid step record.");
        }
        if (seenSteps.has(step)) {
            throw new PlaytestMcpValidationError("The linked episode trace contains duplicate step records.");
        }
        seenSteps.add(step);
        if (step >= input.fromStep && step <= input.toStep) {
            matchedLines.push(trimmed);
        }
    }
    if (matchedLines.length !== input.toStep - input.fromStep + 1) {
        throw new PlaytestMcpValidationError("The linked episode trace does not contain the exact requested step range.");
    }
    const bytes = new TextEncoder().encode(matchedLines.join("\n") + "\n");
    if (input.maxBytes !== undefined && bytes.byteLength > input.maxBytes) {
        throw new PlaytestMcpValidationError("The requested step range exceeds maxBytes.");
    }
    return { bytes, lineCount: matchedLines.length };
}

function normalizeEvidenceReferences(locators: readonly z.infer<typeof evidenceLocatorSchema>[]): readonly PlaytestEvidenceLocator[] {
    // Strip zod-output `undefined`s from optional numeric fields so the
    // resulting objects satisfy PlaytestEvidenceLocator under
    // exactOptionalPropertyTypes. Anything not actually set is dropped.
    return locators.map((locator) => {
        const out: PlaytestEvidenceLocator = {
            kind: locator.kind,
            id: locator.id
        };
        if ("step" in locator && typeof locator.step === "number") {
            (out as { step?: number }).step = locator.step;
        }
        if ("revision" in locator && typeof locator.revision === "number") {
            (out as { revision?: number }).revision = locator.revision;
        }
        if ("frameIndex" in locator && typeof locator.frameIndex === "number") {
            (out as { frameIndex?: number }).frameIndex = locator.frameIndex;
        }
        if ("phaseId" in locator && typeof locator.phaseId === "string") {
            (out as { phaseId?: string }).phaseId = locator.phaseId;
        }
        return out;
    });
}

/**
The command input schemas are named constants: the policy wrapper and the
command registration are calls, and a schema defined inside them would nest
its field definitions one level too deep to read.
*/
const playtestingReadinessInputShape = {
    workspaceId: z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN)
};
const readDataReadinessOptionsSchema = z.strictObject(playtestingReadinessInputShape);
const initializeDataOptionsSchema = z.strictObject(playtestingReadinessInputShape);
const capabilitiesOptionsSchema = z.object({
    workspaceId: z.string().min(1).max(256).optional()
});
const activeRunsOptionsSchema = z.object({
    workspaceId: z.string().min(1).max(256).optional()
});
const lookupRequestOptionsSchema = z.strictObject({
    workspaceId: z.string().min(1).max(256).optional(),
    requestId: z.string().regex(LAUNCH_INTENT_REQUEST_ID_PATTERN)
});
const cancelOptionsSchema = z.strictObject({
    workspaceId: z.string().min(1).max(256).optional(),
    batchId: z.string().min(1).max(256)
});
const waitOptionsSchema = z.strictObject({
    workspaceId: z.string().min(1).max(256).optional(),
    batchId: z.string().min(1).max(256),
    waitMs: z.number().int().min(0).max(30_000).default(0)
});
const readEpisodeOptionsSchema = z.object({
    episodeId: z.string().min(1).max(256),
    workspaceId: z.string().min(1).max(256).optional()
});
/**
The sessions of one discovery packet: the ones Runtime selected for this
analyst task, in any order.
*/
const packetEpisodeIdsSchema = z
    .array(z.string().min(1).max(256))
    .min(1)
    .max(PLAYTESTS_MAX_ANALYSIS_SESSIONS)
    .refine((episodeIds) => new Set(episodeIds).size === episodeIds.length, "Packet sessions must be distinct.");
const prepareReviewOptionsSchema = z.object({
    workspaceId: z.string().min(1).max(256).optional(),
    episodeIds: packetEpisodeIdsSchema
});
const listAnalystReviewRunsOptionsSchema = z.strictObject({
    workspaceId: z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN)
});
/**
The sessions one analyst dispatch names. Their count and distinctness are
the run owner's to check, after it has authorized the caller and the
workspace; the schema checks only that each is a session identifier.
*/
const analystDispatchEpisodeIdsSchema = z.array(controlApiPlaytestingSessionReferenceSchema.unwrap().shape.episodeId);
const dispatchAnalystReviewOptionsSchema = z.strictObject({
    workspaceId: z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN),
    episodeIds: analystDispatchEpisodeIdsSchema
});
const playtestingPageInputShape = {
    workspaceId: z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN),
    cursor: z
        .string()
        .trim()
        .min(1)
        .max(2048)
        .refine((value) => !hasControlCharacters(value))
        .optional(),
    limit: z.union([z.number().int().min(1).max(500), z.string().regex(PLAYTESTING_PAGE_LIMIT_PATTERN).transform(Number)]).default(50)
};
const listBatchesOptionsSchema = z.strictObject({
    ...playtestingPageInputShape,
    buildSha: z.string().regex(PLAYTEST_SHA_PATTERN).optional(),
    status: z.enum([...PLAYTESTS_BATCH_STATES]).optional()
});
const listHumanStudiesOptionsSchema = z.strictObject({
    ...playtestingPageInputShape,
    instrument: z.enum([...PLAYTESTS_HUMAN_INSTRUMENTS]).optional(),
    approved: z.enum(["true", "false"]).optional()
});
const listReviewsOptionsSchema = z.strictObject({
    ...playtestingPageInputShape,
    episodeId: episodeFilterTextSchema.optional()
});
const findingsOptionsSchema = z.strictObject({
    workspaceId: z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN).optional(),
    severity: z.enum([...PLAYTESTS_SEVERITIES]).optional(),
    investigationStatus: z.enum([...PLAYTESTS_FINDING_INVESTIGATION_STATUSES]).optional(),
    verificationStage: z.enum([...PLAYTESTS_VERIFICATION_STAGES]).optional(),
    evidenceStatus: z.enum([...PLAYTESTS_FINDING_EVIDENCE_STATUSES]).optional(),
    findingId: z.string().refine(isPlaytestFindingId, "Invalid finding id.").optional(),
    cursor: z
        .string()
        .min(1)
        .max(2048)
        .refine((value) => !hasControlCharacters(value))
        .optional(),
    limit: z.coerce.number().int().min(1).max(500).default(50)
});
/**
The sessions one finding-count read names: a page of sessions at most, each
once.
*/
const countFindingsByEpisodeOptionsSchema = z.strictObject({
    workspaceId: z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN),
    episodeIds: z
        .array(z.string().min(1).max(256))
        .min(1)
        .max(CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_MAX_EPISODES)
        .refine((episodeIds) => new Set(episodeIds).size === episodeIds.length, "Counted sessions must be distinct.")
});
type PlaytestFindingQuery = Parameters<PlaytestingRepositoryOps["listFindings"]>[0];
type PlaytestFindingListOptions = {
    readonly severity?: PlaytestFindingQuery["severity"] | undefined;
    readonly investigationStatus?: PlaytestFindingQuery["investigationStatus"] | undefined;
    readonly verificationStage?: PlaytestFindingQuery["verificationStage"] | undefined;
    readonly evidenceStatus?: PlaytestFindingQuery["evidenceStatus"] | undefined;
    readonly findingId?: PlaytestFindingQuery["findingId"] | undefined;
    readonly limit: number;
    readonly cursor?: string | undefined;
};

function listPlaytestFindings(
    repository: PlaytestingRepositoryOps,
    workspaceId: string,
    options: PlaytestFindingListOptions
): ReturnType<PlaytestingRepositoryOps["listFindings"]> {
    return repository.listFindings(
        {
            workspaceId,
            ...(options.severity && { severity: options.severity }),
            ...(options.investigationStatus && { investigationStatus: options.investigationStatus }),
            ...(options.verificationStage && { verificationStage: options.verificationStage }),
            ...(options.evidenceStatus && { evidenceStatus: options.evidenceStatus }),
            ...(options.findingId && { findingId: options.findingId })
        },
        {
            limit: options.limit,
            ...(options.cursor && { cursor: options.cursor })
        }
    );
}
const createFindingOptionsSchema = z.strictObject({
    workspaceId: z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN),
    episodeId: z.string().min(1).max(EPISODE_FILTER_MAX_LENGTH)
});
const draftIssueOptionsSchema = z.strictObject({
    workspaceId: z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN),
    findingId: z.string().refine(isPlaytestFindingId, "Invalid finding id.")
});
const comparisonEntityIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/u);
const comparisonBatchIdsSchema = z
    .array(z.string().regex(/^batch-[A-Za-z0-9._:-]{1,128}$/u))
    .min(1)
    .max(32);
const comparisonPositiveIntegerSchema = z.union([
    z.number().int().min(1),
    z
        .string()
        .regex(/^[1-9]\d{0,8}$/u)
        .transform(Number)
]);
const benchmarkMeasureInputSchema = z.strictObject({
    measureId: z.enum([...PLAYTEST_COMPARISON_MEASURE_IDS]),
    role: z.enum([...PLAYTEST_BENCHMARK_MEASURE_ROLES]),
    direction: z.enum([...PLAYTEST_MEASURE_DIRECTIONS]),
    margin: z.number().gt(0).max(1)
});
const benchmarkPrecisionInputSchema = z.strictObject({
    confidenceLevel: z.number().gt(0).lt(1),
    resamples: z.number().int().min(1).max(1_000_000),
    seed: z.number().int().min(0)
});
const benchmarkDocumentSchema = z.strictObject({
    benchmarkId: comparisonEntityIdSchema,
    referenceBatchIds: comparisonBatchIdsSchema,
    measures: z.array(benchmarkMeasureInputSchema).min(1).max(16),
    batchWindowMs: z.number().int().min(1),
    missingnessBound: z.number().min(0).lt(1),
    precision: benchmarkPrecisionInputSchema
});
const createBenchmarkOptionsSchema = z.strictObject({
    workspaceId: z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN),
    benchmark: jsonDocumentInput(benchmarkDocumentSchema).describe(
        "JSON document naming the benchmark id, its reference batches, measures, batch window, missingness bound and precision plan."
    )
});
const registerExperimentOptionsSchema = z.strictObject({
    workspaceId: z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN),
    experimentId: comparisonEntityIdSchema,
    benchmarkId: comparisonEntityIdSchema,
    benchmarkVersion: comparisonPositiveIntegerSchema,
    candidateBuild: z.string().regex(PLAYTEST_SHA_PATTERN),
    hypothesis: z
        .string()
        .min(1)
        .max(2000)
        .refine((value) => !hasControlCharacters(value))
});
const comparisonArmsDocumentSchema = z.strictObject({
    referenceBatchIds: comparisonBatchIdsSchema.optional(),
    candidateBatchIds: comparisonBatchIdsSchema
});
const runComparisonOptionsSchema = z.strictObject({
    workspaceId: z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN),
    experimentId: comparisonEntityIdSchema,
    arms: jsonDocumentInput(comparisonArmsDocumentSchema).describe(
        "JSON document naming the candidate batches and, optionally, reference batches other than the benchmark's own."
    )
});
const comparisonIdSchema = z.string().regex(/^comparison-[A-Za-z0-9._:-]{1,128}$/u);
const decideComparisonOptionsSchema = z.strictObject({
    workspaceId: z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN),
    comparisonId: comparisonIdSchema,
    expectedRevision: comparisonPositiveIntegerSchema,
    disposition: z.enum([...PLAYTEST_COMPARISON_DISPOSITIONS]),
    reason: z
        .string()
        .min(1)
        .max(2000)
        .refine((value) => !hasControlCharacters(value))
});
const listComparisonRecordsOptionsSchema = z.strictObject({ ...playtestingPageInputShape });
const readComparisonOptionsSchema = z.strictObject({
    workspaceId: z.string().regex(PLAYTEST_WORKSPACE_ID_PATTERN),
    comparisonId: comparisonIdSchema
});

function comparisonAudit(action: string, resource: string) {
    return {
        action,
        resource: () => resource,
        workspaceId: (input: unknown) =>
            typeof input === "object" && input !== null && "workspaceId" in input && typeof input.workspaceId === "string"
                ? input.workspaceId
                : undefined,
        changes: null,
        failureReason: (status: number, code: string | undefined) =>
            status === 403 || code === "playtest_forbidden"
                ? "forbidden"
                : status >= 500
                  ? "runtime_unavailable"
                  : status >= 400
                    ? "invalid_request"
                    : null,
        transportFailureReason: "runtime_unavailable"
    } as const;
}

const triageFindingsOptionsSchema = z.object({
    workspaceId: z.string().min(1).max(256).optional(),
    severity: z.enum([...PLAYTESTS_SEVERITIES]).optional(),
    investigationStatus: z.enum([...PLAYTESTS_FINDING_INVESTIGATION_STATUSES]).optional(),
    verificationStage: z.enum([...PLAYTESTS_VERIFICATION_STAGES]).optional(),
    overrides: findingOverridesSchema,
    cursor: z.string().max(2048).optional(),
    limit: z.number().int().min(1).max(500).default(50)
});

export function createPlaytestingOperationsCli(options: PlaytestMcpOptions) {
    const cli = Cli.create("playtesting", {
        description: "Runtime-hosted Playtesting operations.",
        version: RUNTIME_VERSION,
        mcp: { name: "playtest", stateless: true, tools: { discovery: "direct" } }
    });

    const { sessionProvider, artifactStoreForWorkspace, playtestRepository, playtestRunControl } = options;
    const grantRepository = options.grantRepository ?? new WorkspacePlaytestingGrantRepository();
    const comparisonRepository = options.playtestComparisonRepository ?? new PlaytestRepository();
    const playtestingDataReadiness = options.playtestingDataReadiness ?? {
        status: defaultPlaytestingRepositoryReadiness,
        startIfIdle: startDefaultPlaytestingRepositoryWarmupIfIdle,
        retry: startDefaultPlaytestingRepositoryWarmup
    };

    cli.command("readDataReadiness", {
        description: "Read whether the Playtesting Data schema is ready for an existing workspace.",
        options: registerAutoDevelopmentOperationPolicy(readDataReadinessOptionsSchema, {
            readOnly: true,
            httpErrorStatuses: { autodev_control_playtesting_source_unavailable: 503 }
        }),
        mcp: { name: "playtest.readDataReadiness", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: controlApiPlaytestingReadinessResponseSchema,
        run: ({ options: { workspaceId }, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                assertPlaytestToolRole(session.role, RUN_STATUS_READER_ROLES, "playtest.readDataReadiness");
                const targetWorkspaceId = authorizeReadinessWorkspace(workspaceId, session, options.readWorkspaceCatalog);
                playtestingDataReadiness.startIfIdle();
                const status = playtestingDataReadiness.status();
                if (status === "unavailable") {
                    throw new PlaytestSessionContextError(
                        503,
                        "autodev_control_playtesting_source_unavailable",
                        "The Playtesting Data source could not initialize its schema. An operator can retry initialization."
                    );
                }
                return controlApiPlaytestingReadinessResponseSchema.parse({
                    schema: CONTROL_API_PLAYTESTING_READINESS_SCHEMA,
                    workspaceId: targetWorkspaceId,
                    status
                });
            })
    });

    cli.command("initializeData", {
        description: "Start or retry Playtesting Data schema initialization for an existing workspace. Requires an operator.",
        options: registerAutoDevelopmentOperationPolicy(initializeDataOptionsSchema, {
            requiredRole: "operator",
            maxRequestBodyBytes: 32 * 1024,
            httpErrorStatuses: { autodev_control_playtesting_source_unavailable: 503 },
            audit: {
                action: "initialize_playtesting_data",
                resource: (input) =>
                    typeof input === "object" && input !== null && "workspaceId" in input && typeof input.workspaceId === "string"
                        ? `/control/playtesting/schema/${input.workspaceId}`
                        : "/control/playtesting/schema",
                workspaceId: (input) =>
                    typeof input === "object" && input !== null && "workspaceId" in input && typeof input.workspaceId === "string"
                        ? input.workspaceId
                        : undefined,
                changes: null
            }
        }),
        mcp: { name: "playtest.initializeData", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: controlApiPlaytestingReadinessResponseSchema,
        run: ({ options: { workspaceId }, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                assertPlaytestToolRole(session.role, PLAYTEST_OWNER_ROLES, "playtest.initializeData");
                const targetWorkspaceId = authorizeReadinessWorkspace(workspaceId, session, options.readWorkspaceCatalog);
                playtestingDataReadiness.retry();
                const status = playtestingDataReadiness.status();
                if (status === "unavailable") {
                    throw new PlaytestSessionContextError(
                        503,
                        "autodev_control_playtesting_source_unavailable",
                        "The Playtesting Data source could not initialize its schema."
                    );
                }
                return controlApiPlaytestingReadinessResponseSchema.parse({
                    schema: CONTROL_API_PLAYTESTING_READINESS_SCHEMA,
                    workspaceId: targetWorkspaceId,
                    status
                });
            })
    });

    // 1. playtest.capabilities
    cli.command("capabilities", {
        description:
            "Read what may be launched in a workspace now: its Playtesting grant and limits, which launch sources are available, and the reason for anything that is not.",
        options: registerAutoDevelopmentOperationPolicy(capabilitiesOptionsSchema, {
            readOnly: true,
            httpErrorStatuses: PLAYTEST_RUN_HTTP_ERROR_STATUSES
        }),
        mcp: { name: "playtest.capabilities", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: playtestCapabilitiesOutputSchema,
        run: ({ options: { workspaceId }, error, request, mcp }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                const targetWorkspaceId = authorizeWorkspace(workspaceId, session);
                const capabilities = await requirePlaytestRunControl(playtestRunControl).getCapabilities(
                    mcp === undefined ? session : withoutOperatorAuthority(session),
                    targetWorkspaceId
                );
                return playtestCapabilitiesOutputSchema.parse(capabilities);
            })
    });

    // 2. playtest.run
    cli.command("run", {
        description:
            "Start one versioned PlaytestLaunchRequest with a capabilityRevision from playtest.capabilities and a unique client requestId that remains stable across uncertain retries. The launch runs under the workspace's Playtesting grant, and its limits may only lower the grant's. Only a Console operator may launch a URL source. A request whose reproduction names an episode and a symptom its record shows plays one reproduction episode: Runtime replays that episode's admitted launch and browser calls on a fresh launch of the same snapshot kind and records whether the symptom appeared again on the same snapshot.",
        options: registerAutoDevelopmentOperationPolicy(
            z.strictObject({
                launchRequest: playtestLaunchRequestSchema
            }),
            { httpErrorStatuses: { ...PLAYTEST_RUN_HTTP_ERROR_STATUSES, ...PLAYTEST_LAUNCH_REFUSAL_STATUSES } }
        ),
        mcp: { name: "playtest.run", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: playtestRunStartedOutputSchema,
        run: ({ options: { launchRequest }, error, request, mcp }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, launchRequest.workspaceId);
                return requirePlaytestRunControl(playtestRunControl).startRun(
                    mcp === undefined ? session : withoutOperatorAuthority(session),
                    launchRequest
                );
            })
    });

    // The run tool returns the server-generated batch ID as soon as the active
    // operation is registered; these tools poll, wait for, or cancel that run.
    cli.command("activeRuns", {
        description: "List active run identifiers in the caller's authorized workspace.",
        options: registerAutoDevelopmentOperationPolicy(activeRunsOptionsSchema, {
            readOnly: true,
            httpErrorStatuses: PLAYTEST_RUN_HTTP_ERROR_STATUSES
        }),
        mcp: { name: "playtest.activeRuns", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: playtestActiveRunsOutputSchema,
        run: ({ options: { workspaceId }, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                const targetWorkspaceId = authorizeWorkspace(workspaceId, session);
                return {
                    runs: await requirePlaytestRunControl(playtestRunControl).listActiveRuns(session, targetWorkspaceId)
                };
            })
    });

    cli.command("lookupRequest", {
        description:
            "Recover a launch with its original requestId after an uncertain POST; lookup is scoped to the trusted actor and workspace and never starts a new run.",
        options: registerAutoDevelopmentOperationPolicy(lookupRequestOptionsSchema, {
            readOnly: true,
            httpErrorStatuses: PLAYTEST_RUN_HTTP_ERROR_STATUSES
        }),
        mcp: { name: "playtest.lookupRequest", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: playtestRunRequestLookupOutputSchema,
        run: ({ options: { workspaceId, requestId }, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                const targetWorkspaceId = authorizeWorkspace(workspaceId, session);
                return requirePlaytestRunControl(playtestRunControl).lookupRunByRequest(session, targetWorkspaceId, requestId);
            })
    });

    cli.command("wait", {
        description: "Read run status immediately or wait a bounded duration for its result.",
        options: registerAutoDevelopmentOperationPolicy(waitOptionsSchema, { readOnly: true, httpErrorStatuses: PLAYTEST_RUN_HTTP_ERROR_STATUSES }),
        mcp: { name: "playtest.wait", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: playtestRunStatusOutputSchema,
        run: ({ options: { workspaceId, batchId, waitMs }, error, request, mcp }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                const targetWorkspaceId = authorizeWorkspace(workspaceId, session);
                return requirePlaytestRunControl(playtestRunControl).waitForRun(
                    session,
                    targetWorkspaceId,
                    batchId,
                    waitMs,
                    mcp?.signal ?? request?.signal
                );
            })
    });

    cli.command("cancel", {
        description: "Cancel one active batch by its server-generated immutable batch id; every in-flight assignment stops.",
        options: registerAutoDevelopmentOperationPolicy(cancelOptionsSchema, { httpErrorStatuses: PLAYTEST_RUN_HTTP_ERROR_STATUSES }),
        mcp: { name: "playtest.cancel", annotations: PLAYTEST_CANCELLATION_ANNOTATIONS },
        output: playtestRunCancellationOutputSchema,
        run: ({ options: { workspaceId, batchId }, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                const targetWorkspaceId = authorizeWorkspace(workspaceId, session);
                return requirePlaytestRunControl(playtestRunControl).cancelRun(session, targetWorkspaceId, batchId);
            })
    });

    // 3. Playtesting workspace pages
    cli.command("listBatches", {
        description: "List workspace Playtesting batches with validated filters and keyset pagination.",
        options: registerAutoDevelopmentOperationPolicy(listBatchesOptionsSchema, {
            readOnly: true,
            httpErrorStatuses: PLAYTEST_PAGE_HTTP_ERROR_STATUSES
        }),
        mcp: { name: "playtest.listBatches", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: controlApiPlaytestingPageResponseSchema("batches"),
        run: ({ options: arguments_, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, arguments_.workspaceId);
                assertPlaytestToolRole(session.role, PLAYTEST_PAGE_READER_ROLES, "playtest.listBatches");
                const targetWorkspaceId = authorizeReadinessWorkspace(arguments_.workspaceId, session, options.readWorkspaceCatalog);
                assertPlaytestRepositoryAvailable(
                    playtestRepository,
                    targetWorkspaceId,
                    session,
                    "Playtest data repository is not configured for batch listing."
                );
                const page = await playtestRepository.listBatches(
                    {
                        workspaceId: targetWorkspaceId,
                        ...(arguments_.buildSha && { buildSha: arguments_.buildSha }),
                        ...(arguments_.status && { status: arguments_.status })
                    },
                    {
                        limit: arguments_.limit,
                        ...(arguments_.cursor && { cursor: arguments_.cursor })
                    }
                );
                return playtestingPageEnvelope("batches", targetWorkspaceId, page);
            })
    });

    // Canonical page reads used by both the CLI and Console.
    cli.command("listHumanStudies", {
        description: "List workspace human studies with validated filters and keyset pagination.",
        options: registerAutoDevelopmentOperationPolicy(listHumanStudiesOptionsSchema, {
            readOnly: true,
            httpErrorStatuses: PLAYTEST_PAGE_HTTP_ERROR_STATUSES
        }),
        mcp: { name: "playtest.listHumanStudies", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: controlApiPlaytestingPageResponseSchema("human-studies"),
        run: ({ options: arguments_, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, arguments_.workspaceId);
                assertPlaytestToolRole(session.role, PLAYTEST_PAGE_READER_ROLES, "playtest.listHumanStudies");
                const targetWorkspaceId = authorizeReadinessWorkspace(arguments_.workspaceId, session, options.readWorkspaceCatalog);
                assertPlaytestRepositoryAvailable(
                    playtestRepository,
                    targetWorkspaceId,
                    session,
                    "Playtest data repository is not configured for human-study listing."
                );
                let page: Awaited<ReturnType<PlaytestingRepositoryOps["listHumanStudies"]>>;
                try {
                    page = await playtestRepository.listHumanStudies(
                        {
                            workspaceId: targetWorkspaceId,
                            ...(arguments_.instrument && { instrument: arguments_.instrument }),
                            ...(arguments_.approved !== undefined && { approved: arguments_.approved === "true" })
                        },
                        {
                            limit: arguments_.limit,
                            ...(arguments_.cursor && { cursor: arguments_.cursor })
                        }
                    );
                } catch (readError) {
                    throw mapPlaytestingPageReadError(readError);
                }
                return playtestingPageEnvelope("human-studies", targetWorkspaceId, page);
            })
    });

    cli.command("listReviews", {
        description: "List persisted analyst reviews with validated filters and keyset pagination.",
        options: registerAutoDevelopmentOperationPolicy(listReviewsOptionsSchema, {
            readOnly: true,
            httpErrorStatuses: PLAYTEST_PAGE_HTTP_ERROR_STATUSES
        }),
        mcp: { name: "playtest.listReviews", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: controlApiPlaytestingReviewsResponseSchema,
        run: ({ options: arguments_, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, arguments_.workspaceId);
                assertPlaytestToolRole(session.role, PLAYTEST_PAGE_READER_ROLES, "playtest.listReviews");
                const targetWorkspaceId = authorizeReadinessWorkspace(arguments_.workspaceId, session, options.readWorkspaceCatalog);
                assertPlaytestRepositoryAvailable(
                    playtestRepository,
                    targetWorkspaceId,
                    session,
                    "Playtest data repository is not configured for review listing."
                );
                const reviewRepository = playtestRepository as PlaytestingRepositoryOps & Pick<PlaytestRepository, "listReviews">;
                let page: Awaited<ReturnType<PlaytestRepository["listReviews"]>>;
                try {
                    page = await reviewRepository.listReviews(
                        {
                            workspaceId: targetWorkspaceId,
                            ...(arguments_.episodeId && { episodeId: arguments_.episodeId })
                        },
                        {
                            limit: arguments_.limit,
                            ...(arguments_.cursor && { cursor: arguments_.cursor })
                        }
                    );
                } catch (readError) {
                    throw mapPlaytestingPageReadError(readError);
                }
                return controlApiPlaytestingReviewsResponseSchema.parse({
                    schema: CONTROL_API_PLAYTESTING_REVIEWS_SCHEMA_ID,
                    workspaceId: targetWorkspaceId,
                    total: page.total,
                    rows: page.rows,
                    nextCursor: page.nextCursor
                });
            })
    });

    cli.command("listEpisodes", {
        description: "List indexed playtest episodes with validated filtering and keyset pagination.",
        options: playtestEpisodeListInputSchema,
        mcp: { name: "playtest.listEpisodes", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: playtestEpisodePageOutputSchema,
        run: ({ options: arguments_, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, arguments_.workspaceId);
                assertPlaytestToolRole(session.role, RUN_STATUS_READER_ROLES, "playtest.listEpisodes");
                assertPlaytestRepositoryAvailable(
                    playtestRepository,
                    arguments_.workspaceId,
                    session,
                    "Playtest data repository is not configured for episode listing."
                );
                const targetWorkspaceId = authorizeWorkspace(arguments_.workspaceId, session);

                const page = await playtestRepository.listEpisodes(
                    {
                        workspaceId: targetWorkspaceId,
                        ...(arguments_.q && { query: arguments_.q }),
                        ...(arguments_.batchId && { batchId: arguments_.batchId }),
                        ...(arguments_.buildSha && { buildSha: arguments_.buildSha }),
                        ...(arguments_.status && { status: arguments_.status }),
                        ...(arguments_.gameOutcome && {
                            gameOutcome: arguments_.gameOutcome
                        }),
                        ...(arguments_.reviewStatus && {
                            reviewStatus: arguments_.reviewStatus
                        }),
                        ...(arguments_.startedAtFrom && { startedAtFrom: arguments_.startedAtFrom }),
                        ...(arguments_.startedAtTo && { startedAtTo: arguments_.startedAtTo })
                    },
                    {
                        limit: arguments_.limit,
                        ...(arguments_.cursor && { cursor: arguments_.cursor })
                    }
                );

                const output: z.output<typeof playtestEpisodePageOutputSchema> = {
                    schema: CONTROL_API_PLAYTESTING_PAGE_SCHEMA_ID,
                    workspaceId: targetWorkspaceId,
                    resource: "episodes",
                    readOnly: true,
                    page: {
                        rows: page.rows,
                        total: page.total,
                        nextCursor: page.nextCursor
                    }
                };
                return output;
            })
    });

    // 4. playtest.readEpisode
    cli.command("readEpisode", {
        description: "Read an indexed playtest episode, its latest discovery review, and its validated visual assignment.",
        options: registerAutoDevelopmentOperationPolicy(readEpisodeOptionsSchema, {
            readOnly: true,
            httpErrorStatuses: {
                autodev_control_playtesting_episode_not_found: 404,
                autodev_control_playtesting_episode_launch_unavailable: 503,
                autodev_control_playtesting_episode_launch_mismatch: 500,
                playtest_data_source_unavailable: 503,
                playtest_unavailable: 503
            }
        }),
        mcp: { name: "playtest.readEpisode", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: playtestEpisodeReadOutputSchema,
        run: ({ options: { episodeId, workspaceId }, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                assertPlaytestToolRole(session.role, RUN_STATUS_READER_ROLES, "playtest.readEpisode");
                assertPlaytestRepositoryAvailable(
                    playtestRepository,
                    workspaceId,
                    session,
                    "Playtest data repository is not configured for reading episodes."
                );
                const targetWorkspaceId = authorizeWorkspace(workspaceId, session);

                const detail = await readPlaytestingEpisodeDetail(playtestRepository, targetWorkspaceId, episodeId);
                if (detail === null) {
                    throw new PlaytestSessionContextError(
                        404,
                        "autodev_control_playtesting_episode_not_found",
                        "The requested episode was not found."
                    );
                }
                return detail;
            })
    });

    // 5. playtest.readWindow
    const playtestStepIndexSchema = z.preprocess(
        (value) => (typeof value === "number" || (typeof value === "string" && value.trim().length > 0) ? value : NaN),
        z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
    );
    cli.command("readWindow", {
        description: "Read a bounded step window from an episode artifact, filtered to the requested step range.",
        options: z.object({
            episodeId: z.string().min(1).max(256),
            artifactId: z.string().min(1).max(256),
            fromStep: playtestStepIndexSchema,
            toStep: playtestStepIndexSchema,
            maxBytes: z.number().int().min(1).max(10_000_000).optional(),
            workspaceId: z.string().min(1).max(256).optional()
        }),
        mcp: { name: "playtest.readWindow", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: controlApiPlaytestingWindowReadOutputSchema,
        run: ({ options: { episodeId, artifactId, fromStep, toStep, maxBytes, workspaceId }, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                assertPlaytestToolRole(session.role, RUN_STATUS_READER_ROLES, "playtest.readWindow");
                const targetWorkspaceId = authorizeWorkspace(workspaceId, session);
                assertPlaytestStepRange(fromStep, toStep);
                const artifacts = artifactStoreForWorkspace(targetWorkspaceId);
                if (artifacts.boundWorkspaceId() !== targetWorkspaceId) {
                    throw new PlaytestMcpAuthorizationError("The artifact store is not bound to the authorized workspace.");
                }
                if (!playtestRepository) {
                    throw new PlaytestMcpUnavailableError("Playtest Data storage is unavailable for episode ownership checks.");
                }
                const episode = await playtestRepository.getEpisode(targetWorkspaceId, episodeId);
                if (!episode) {
                    throw new PlaytestMcpValidationError("The requested episode does not exist in the authorized workspace.");
                }
                if (toStep >= episode.stepCount) {
                    throw new PlaytestMcpValidationError("The requested step range extends beyond the episode.");
                }
                if (episode.trace?.id !== artifactId) {
                    throw new PlaytestMcpAuthorizationError("The requested window artifact is not linked to this episode.");
                }
                const reference = artifacts.referenceForId(artifactId);
                if (!reference) {
                    throw new PlaytestMcpValidationError("The linked episode trace is unavailable in the artifact store.");
                }
                const windowResult: PlaytestArtifactWindowReadResult = artifacts.readWindow(reference);

                const filtered = selectWindowRange({
                    result: windowResult,
                    fromStep,
                    toStep,
                    maxBytes
                });

                return {
                    artifactId: windowResult.reference.artifactId,
                    sourceSha256: windowResult.reference.sha256,
                    contentSha256: createHash("sha256").update(filtered.bytes).digest("hex"),
                    bytes: filtered.bytes.byteLength,
                    fromStep,
                    toStep,
                    lineCount: filtered.lineCount,
                    bytesBase64: Buffer.from(filtered.bytes).toString("base64")
                };
            })
    });

    // 8. playtest.prepareReview
    cli.command("prepareReview", {
        description:
            "Return the frozen, prebuilt and bounded evidence packet over the completed sessions selected for this review: each session's evidence and the observational measures over all of them. The packet's omitted-window reasons and artifact hashes are authoritative; do not substitute ad hoc trace reads.",
        options: registerAutoDevelopmentOperationPolicy(prepareReviewOptionsSchema, { readOnly: true }),
        mcp: { name: "playtest.prepareReview", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: playtestEvidencePacketPreparationOutputSchema,
        run: ({ options: { workspaceId, episodeIds }, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                if (!isReviewerRole(session.role)) {
                    throw new PlaytestMcpAuthorizationError("playtest.prepareReview requires the read-only playtest analyst role.");
                }
                for (const episodeId of episodeIds) assertAnalystEpisodeSelected(session, episodeId, "playtest.prepareReview");
                assertPlaytestRepositoryAvailable(
                    playtestRepository,
                    workspaceId,
                    session,
                    "Playtest Data storage is unavailable for analyst packet retrieval."
                );
                const targetWorkspaceId = authorizeWorkspace(workspaceId, session);
                const episodes = await readPacketEpisodes(playtestRepository, targetWorkspaceId, episodeIds);
                const packet = await readPreparedReviewPacket({
                    workspaceId: targetWorkspaceId,
                    episodes,
                    repository: playtestRepository,
                    artifacts: artifactStoreForWorkspace(targetWorkspaceId)
                });
                return playtestEvidencePacketPreparationOutputSchema.parse({
                    packet: packet.packet,
                    packetArtifact: packet.artifact
                });
            })
    });

    cli.command("listAnalystReviewRuns", {
        description: "List active and recent Runtime analyst runs in one authorized workspace.",
        options: registerAutoDevelopmentOperationPolicy(listAnalystReviewRunsOptionsSchema, {
            readOnly: true,
            httpErrorStatuses: {
                autodev_control_playtesting_session_required: 401,
                autodev_control_playtesting_workspace_catalog_unavailable: 503,
                autodev_control_playtesting_workspace_not_found: 404,
                autodev_control_playtesting_unavailable: 503,
                playtest_forbidden: 403,
                playtest_invalid_request: 400,
                playtest_data_source_unavailable: 503,
                playtest_unavailable: 503
            }
        }),
        mcp: { name: "playtest.listAnalystReviewRuns", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: controlApiPlaytestingAnalysesResponseSchema,
        run: ({ options: { workspaceId }, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                const targetWorkspaceId = authorizeReadinessWorkspace(workspaceId, session, options.readWorkspaceCatalog);
                const status = await requirePlaytestAnalystReviewDispatch(playtestRunControl).listAnalystReviewRuns(session, targetWorkspaceId);
                return controlApiPlaytestingAnalysesResponseSchema.parse({
                    schema: CONTROL_API_PLAYTESTING_ANALYSES_SCHEMA_ID,
                    workspaceId: targetWorkspaceId,
                    runs: status.runs
                });
            })
    });

    cli.command("dispatchAnalystReview", {
        description: `Dispatch one bounded analyst review of 1 to ${String(PLAYTESTS_MAX_ANALYSIS_SESSIONS)} distinct persisted sessions over one packet. Runtime authorizes the caller and workspace first, then owns the selection's limits, packet eligibility, budget reservation, analyst process lifecycle and cancellation; requires an operator.`,
        options: registerAutoDevelopmentOperationPolicy(dispatchAnalystReviewOptionsSchema, {
            requiredRole: "operator",
            maxRequestBodyBytes: 65_536,
            httpErrorStatuses: {
                autodev_control_playtesting_session_required: 401,
                autodev_control_playtesting_workspace_catalog_unavailable: 503,
                autodev_control_playtesting_workspace_not_found: 404,
                playtest_forbidden: 403,
                playtest_invalid_request: 400,
                playtest_analysis_selection_invalid: 400,
                autodev_control_playtesting_unavailable: 503,
                playtest_data_source_unavailable: 503,
                playtest_unavailable: 503
            },
            audit: {
                action: "request_playtest_analysis",
                resource: (input) =>
                    typeof input === "object" && input !== null && "workspaceId" in input && typeof input.workspaceId === "string"
                        ? `/control/playtesting/runs/${input.workspaceId}`
                        : "/control/playtesting/runs",
                workspaceId: (input) =>
                    typeof input === "object" && input !== null && "workspaceId" in input && typeof input.workspaceId === "string"
                        ? input.workspaceId
                        : undefined,
                changes: null,
                failureReason: (status, code) =>
                    status === 403 || code === "playtest_forbidden"
                        ? "forbidden"
                        : status >= 500
                          ? "runtime_unavailable"
                          : status >= 400
                            ? "invalid_request"
                            : null,
                transportFailureReason: "runtime_unavailable"
            }
        }),
        mcp: { name: "playtest.dispatchAnalystReview", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: controlApiPlaytestingAnalysisDispatchResponseSchema,
        run: ({ options: { workspaceId, episodeIds }, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                const targetWorkspaceId = authorizeReadinessWorkspace(workspaceId, session, options.readWorkspaceCatalog);
                const result = await requirePlaytestAnalystReviewDispatch(playtestRunControl).dispatchAnalystReview(
                    session,
                    targetWorkspaceId,
                    episodeIds
                );
                return controlApiPlaytestingAnalysisDispatchResponseSchema.parse({
                    schema: CONTROL_API_PLAYTESTING_ANALYSIS_SCHEMA_ID,
                    operation: "dispatch",
                    workspaceId: targetWorkspaceId,
                    requested: episodeIds.length,
                    packets: analystPacketReferences(result.packets),
                    receipts: result.receipts,
                    budget: result.budget,
                    analysis: result.run
                });
            })
    });

    const discoveryHypothesisSchema = z.strictObject({
        hypothesisId: z.string().min(1).max(256),
        status: z.enum(["hypothesis", "not-observed"]),
        text: z.string().min(1).max(4096),
        evidenceRefs: z.array(evidenceLocatorSchema).min(1).max(64)
    });

    cli.command("submitDiscoveryReview", {
        description:
            "Persist one unscored, evidence-cited hypothesis review for an autonomous visual discovery packet over one or more sessions. Cross-session context claims each cite evidence from at least two of the packet's sessions. This tool cannot score a session, assert a verified bug, or produce a finding.",
        options: z.strictObject({
            workspaceId: z.string().min(1).max(256).optional(),
            episodeIds: packetEpisodeIdsSchema,
            packetId: z.string().min(1).max(128),
            packetArtifactId: z.string().min(1).max(128),
            packetSha256: z.string().regex(SHA256_PATTERN),
            chronologicalSummary: z.string().min(1).max(4096),
            observations: z.array(discoveryHypothesisSchema).min(1).max(64),
            interpretations: z.array(discoveryHypothesisSchema).min(1).max(64),
            alternativeExplanations: z.array(discoveryHypothesisSchema).max(32),
            crossSessionContext: z.array(discoveryHypothesisSchema).max(32),
            experiments: discoveryExperimentListSchema
        }),
        mcp: { name: "playtest.submitDiscoveryReview", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: playtestDiscoverySessionReviewOutputSchema,
        run: ({ options: arguments_, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, arguments_.workspaceId);
                if (!isReviewerRole(session.role)) {
                    throw new PlaytestMcpAuthorizationError("playtest.submitDiscoveryReview requires the read-only playtest analyst role.");
                }
                for (const episodeId of arguments_.episodeIds) assertAnalystEpisodeSelected(session, episodeId, "playtest.submitDiscoveryReview");
                assertPlaytestRepositoryCapability(
                    playtestRepository,
                    "insertDiscoveryReview",
                    arguments_.workspaceId,
                    session,
                    "Playtest Data storage does not support discovery review persistence."
                );
                const workspaceId = authorizeWorkspace(arguments_.workspaceId, session);
                const episodes = await readPacketEpisodes(playtestRepository, workspaceId, arguments_.episodeIds);
                const prepared = await readPreparedReviewPacket({
                    workspaceId,
                    episodes,
                    repository: playtestRepository,
                    artifacts: artifactStoreForWorkspace(workspaceId)
                });
                if (
                    prepared.packet.packetId !== arguments_.packetId ||
                    prepared.artifact.artifactId !== arguments_.packetArtifactId ||
                    prepared.artifact.sha256.toLowerCase() !== arguments_.packetSha256.toLowerCase()
                ) {
                    throw new PlaytestMcpValidationError("The submitted discovery review does not match the exact persisted packet artifact.");
                }
                const observations: PlaytestDiscoveryReviewDraft["observations"] = arguments_.observations.map((claim) => ({
                    hypothesisId: claim.hypothesisId,
                    status: claim.status,
                    text: claim.text,
                    evidenceRefs: normalizeEvidenceReferences(claim.evidenceRefs)
                }));
                const interpretations: PlaytestDiscoveryReviewDraft["interpretations"] = arguments_.interpretations.map((claim) => ({
                    hypothesisId: claim.hypothesisId,
                    status: claim.status,
                    text: claim.text,
                    evidenceRefs: normalizeEvidenceReferences(claim.evidenceRefs)
                }));
                const alternativeExplanations: PlaytestDiscoveryReviewDraft["alternativeExplanations"] = arguments_.alternativeExplanations.map(
                    (claim) => ({
                        hypothesisId: claim.hypothesisId,
                        status: claim.status,
                        text: claim.text,
                        evidenceRefs: normalizeEvidenceReferences(claim.evidenceRefs)
                    })
                );
                const crossSessionContext: PlaytestDiscoveryReviewDraft["crossSessionContext"] = arguments_.crossSessionContext.map((claim) => ({
                    hypothesisId: claim.hypothesisId,
                    status: claim.status,
                    text: claim.text,
                    evidenceRefs: normalizeEvidenceReferences(claim.evidenceRefs)
                }));
                const experiments: PlaytestDiscoveryReviewDraft["experiments"] = arguments_.experiments.map((experiment) => ({
                    ...experiment,
                    evidenceRefs: normalizeEvidenceReferences(experiment.evidenceRefs)
                }));
                const draftCore: PlaytestDiscoveryReviewDraft = {
                    reviewId: "discovery-pending",
                    packetId: prepared.packet.packetId,
                    chronologicalSummary: arguments_.chronologicalSummary,
                    observations,
                    interpretations,
                    alternativeExplanations,
                    crossSessionContext,
                    experiments,
                    authorRole: "playtest-analyst"
                };
                let grounded: PlaytestGroundedDiscoveryReviewClaims;
                try {
                    assertPlaytestDiscoveryReviewDraft(draftCore);
                    grounded = groundPlaytestDiscoveryReviewInPacket(draftCore, prepared.packet);
                } catch (validationError) {
                    throw new PlaytestMcpValidationError(
                        validationError instanceof Error
                            ? "The discovery review is not grounded in its exact packet: " + validationError.message
                            : "The discovery review is not grounded in its exact packet."
                    );
                }
                const allClaims = [...observations, ...interpretations, ...alternativeExplanations, ...crossSessionContext];
                const allWords = [
                    arguments_.chronologicalSummary,
                    ...allClaims.map((claim) => claim.text),
                    ...alternativeExplanations.map((claim) => claim.text),
                    ...experiments.flatMap((experiment) => [experiment.hypothesis, experiment.falsifier])
                ];
                if (allWords.some((text) => text.trim().split(REVIEW_NARRATIVE_WORD_SEPARATOR_PATTERN).filter(Boolean).length < 5)) {
                    throw new PlaytestReviewNarrativeValidationError();
                }
                const evidenceReferences = new Map(
                    [...allClaims.flatMap((claim) => claim.evidenceRefs), ...experiments.flatMap((experiment) => experiment.evidenceRefs)].map(
                        (reference) => [JSON.stringify(reference), reference]
                    )
                )
                    .values()
                    .toArray() as PlaytestEvidenceLocator[];
                const status = allClaims.some((claim) => claim.status === "hypothesis") ? "hypothesis" : "not observed";
                const reviewedEpisodes = prepared.packet.episodes.map((packetEpisode) => ({
                    batchId: packetEpisode.batchId,
                    episodeId: packetEpisode.episodeId
                }));
                const reviewId =
                    "discovery-review-" +
                    createHash("sha256")
                        .update(
                            canonicalPlaytestJson({
                                workspaceId,
                                episodeIds: reviewedEpisodes.map((reviewed) => reviewed.episodeId),
                                packetId: prepared.packet.packetId,
                                packetSha256: prepared.artifact.sha256,
                                chronologicalSummary: arguments_.chronologicalSummary,
                                observations,
                                interpretations,
                                alternativeExplanations,
                                crossSessionContext,
                                experiments
                            })
                        )
                        .digest("hex");
                const existingReviews = await Promise.all(
                    reviewedEpisodes.map((reviewed) => playtestRepository.getLatestDiscoveryReviewForEpisode(workspaceId, reviewed.episodeId))
                );
                const existing = existingReviews.find((review) => review !== null) ?? null;
                if (existing) {
                    if (
                        existingReviews.every((review) => review?.reviewId === reviewId) &&
                        existing.evidencePacket.packetId === prepared.packet.packetId &&
                        existing.evidencePacket.artifact.sha256 === prepared.artifact.sha256
                    ) {
                        return existing;
                    }
                    throw new PlaytestMcpConflictError("A session of this packet already has a persisted analyst review.");
                }
                const record: PlaytestDiscoverySessionReview = {
                    schema: PLAYTESTS_DISCOVERY_SESSION_REVIEW_SCHEMA,
                    analysisKind: "discovery",
                    reviewId,
                    version: 1,
                    workspaceId,
                    episodes: reviewedEpisodes,
                    supersedes: null,
                    evidencePacket: {
                        packetId: prepared.packet.packetId,
                        artifact: prepared.artifact
                    },
                    authorRole: "playtest-analyst",
                    authorId: session.actor,
                    measurementVersion: prepared.packet.measurementVersion,
                    chronologicalSummary: arguments_.chronologicalSummary,
                    ...grounded,
                    measures: computePlaytestObservationalMeasures(episodes),
                    evidenceRefs: evidenceReferences,
                    createdAt: new Date().toISOString(),
                    status
                };
                assertPlaytestDiscoverySessionReview(record);
                await playtestRepository.insertDiscoveryReview(record);
                return record;
            })
    });

    // 9. playtest.findings
    cli.command("findings", {
        description: "List verified or hypothesized playtest findings with filter and pagination.",
        options: registerAutoDevelopmentOperationPolicy(findingsOptionsSchema, {
            readOnly: true,
            httpErrorStatuses: PLAYTEST_PAGE_HTTP_ERROR_STATUSES
        }),
        mcp: { name: "playtest.findings", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: controlApiPlaytestingPageResponseSchema("findings"),
        run: ({ options: arguments_, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, arguments_.workspaceId);
                assertPlaytestToolRole(session.role, PLAYTEST_PAGE_READER_ROLES, "playtest.findings");
                const authorizedWorkspaceId = authorizeWorkspace(arguments_.workspaceId, session);
                const targetWorkspaceId = authorizeReadinessWorkspace(authorizedWorkspaceId, session, options.readWorkspaceCatalog);
                assertPlaytestRepositoryAvailable(
                    playtestRepository,
                    targetWorkspaceId,
                    session,
                    "Playtest data repository is not configured for listing findings."
                );

                const page = await listPlaytestFindings(playtestRepository, targetWorkspaceId, arguments_);

                return playtestingPageEnvelope("findings", targetWorkspaceId, page);
            })
    });

    // 9b. playtest.countFindingsByEpisode
    cli.command("countFindingsByEpisode", {
        description:
            "Count, for each named session, the verified findings whose latest revision cites that session's episode as evidence: the source episode that showed the symptom or a reproduction episode that showed it again. Answers in the order the sessions were named, so a session list reads its rows' counts without loading the workspace's findings.",
        options: registerAutoDevelopmentOperationPolicy(countFindingsByEpisodeOptionsSchema, {
            readOnly: true,
            httpErrorStatuses: PLAYTEST_PAGE_HTTP_ERROR_STATUSES
        }),
        mcp: { name: "playtest.countFindingsByEpisode", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: controlApiPlaytestingEpisodeFindingCountsResponseSchema,
        run: ({ options: { workspaceId, episodeIds }, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                assertPlaytestToolRole(session.role, PLAYTEST_PAGE_READER_ROLES, "playtest.countFindingsByEpisode");
                const targetWorkspaceId = authorizeReadinessWorkspace(workspaceId, session, options.readWorkspaceCatalog);
                assertPlaytestRepositoryAvailable(
                    playtestRepository,
                    targetWorkspaceId,
                    session,
                    "Playtest data repository is not configured for counting findings."
                );
                const findingRepository = playtestRepository as PlaytestingRepositoryOps & Pick<PlaytestRepository, "countFindingsCitingEpisodes">;
                let counts: Awaited<ReturnType<PlaytestRepository["countFindingsCitingEpisodes"]>>;
                try {
                    counts = await findingRepository.countFindingsCitingEpisodes(targetWorkspaceId, episodeIds);
                } catch (readError) {
                    throw mapPlaytestingPageReadError(readError);
                }
                return controlApiPlaytestingEpisodeFindingCountsResponseSchema.parse({
                    schema: CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_SCHEMA_ID,
                    workspaceId: targetWorkspaceId,
                    counts
                });
            })
    });

    // 10b. playtest.createFinding
    cli.command("createFinding", {
        description:
            "Create the finding a reproduction episode supports, or add that episode's evidence to the finding with the same identity. Runtime derives the finding from the reproduction's own record: it must have shown the source episode's symptom again on the same snapshot. The caller names only the episode, never an identity, title or severity; requires an operator.",
        options: registerAutoDevelopmentOperationPolicy(createFindingOptionsSchema, {
            requiredRole: "operator",
            httpErrorStatuses: { ...PLAYTEST_PAGE_HTTP_ERROR_STATUSES, ...PLAYTEST_FINDING_HTTP_ERROR_STATUSES },
            audit: {
                action: "create_playtest_finding",
                resource: (input) =>
                    typeof input === "object" && input !== null && "episodeId" in input && typeof input.episodeId === "string"
                        ? `/control/playtesting/episodes/${input.episodeId}`
                        : "/control/playtesting/findings",
                workspaceId: (input) =>
                    typeof input === "object" && input !== null && "workspaceId" in input && typeof input.workspaceId === "string"
                        ? input.workspaceId
                        : undefined,
                changes: null,
                failureReason: (status, code) =>
                    status === 403 || code === "playtest_forbidden"
                        ? "forbidden"
                        : status >= 500
                          ? "runtime_unavailable"
                          : status >= 400
                            ? "invalid_request"
                            : null,
                transportFailureReason: "runtime_unavailable"
            }
        }),
        mcp: { name: "playtest.createFinding", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: playtestFindingOutputSchema,
        run: ({ options: { workspaceId, episodeId }, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                assertPlaytestToolRole(session.role, PLAYTEST_OWNER_ROLES, "playtest.createFinding");
                assertPlaytestRepositoryAvailable(
                    playtestRepository,
                    workspaceId,
                    session,
                    "Playtest data repository is not configured for creating findings."
                );
                const targetWorkspaceId = authorizeReadinessWorkspace(
                    authorizeWorkspace(workspaceId, session),
                    session,
                    options.readWorkspaceCatalog
                );
                return createPlaytestFindingFromReproduction(playtestRepository, targetWorkspaceId, episodeId);
            })
    });

    // 10b'. playtest.draftIssue
    cli.command("draftIssue", {
        description:
            "Write a finding's latest revision as a GitHub issue draft for an operator to review before filing. Runtime drafts only when the workspace's Playtesting grant is in force with issue reporting set to review, and only a reproducible or corroborated finding; it files, edits and reopens nothing, and stores no draft. Requires an operator.",
        options: registerAutoDevelopmentOperationPolicy(draftIssueOptionsSchema, {
            requiredRole: "operator",
            readOnly: true,
            httpErrorStatuses: { ...PLAYTEST_PAGE_HTTP_ERROR_STATUSES, ...PLAYTEST_ISSUE_DRAFT_HTTP_ERROR_STATUSES }
        }),
        mcp: { name: "playtest.draftIssue", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: playtestIssueDraftOutputSchema,
        run: ({ options: { workspaceId, findingId }, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                assertPlaytestToolRole(session.role, PLAYTEST_OWNER_ROLES, "playtest.draftIssue");
                assertPlaytestRepositoryAvailable(
                    playtestRepository,
                    workspaceId,
                    session,
                    "Playtest data repository is not configured for drafting issues."
                );
                const targetWorkspaceId = authorizeReadinessWorkspace(
                    authorizeWorkspace(workspaceId, session),
                    session,
                    options.readWorkspaceCatalog
                );
                return draftPlaytestIssue(playtestRepository, grantRepository, targetWorkspaceId, findingId);
            })
    });

    // 10b. Benchmarks, experiments and comparisons (measurement §4, §5)
    const comparisonStatistics = (): PlaytestComparisonStatistics => options.playtestComparisonStatistics ?? new RuntimePlaytestStatAnalysis();
    const comparisonNow = (): string => (options.playtestComparisonClock?.() ?? new Date()).toISOString();
    const comparisonErrorStatuses = { ...PLAYTEST_PAGE_HTTP_ERROR_STATUSES, ...PLAYTEST_COMPARISON_HTTP_ERROR_STATUSES };
    const authorizeComparisonOwner = async (request: Request | undefined, workspaceId: string, toolName: string) => {
        const session = await sessionProvider.current(request, workspaceId);
        assertPlaytestToolRole(session.role, PLAYTEST_OWNER_ROLES, toolName);
        return { session, workspaceId: authorizeReadinessWorkspace(workspaceId, session, options.readWorkspaceCatalog) };
    };
    const comparisonPage = (resource: "benchmarks" | "experiments" | "comparisons") => {
        const toolName = `playtest.list${resource[0]!.toUpperCase()}${resource.slice(1)}`;
        return async ({ workspaceId, limit, cursor }: z.output<typeof listComparisonRecordsOptionsSchema>, request: Request | undefined) => {
            const session = await sessionProvider.current(request, workspaceId);
            assertPlaytestToolRole(session.role, PLAYTEST_PAGE_READER_ROLES, toolName);
            const targetWorkspaceId = authorizeReadinessWorkspace(workspaceId, session, options.readWorkspaceCatalog);
            const listOptions = { limit, ...(cursor && { cursor }) };
            try {
                if (resource === "benchmarks") {
                    return playtestingPageEnvelope(
                        resource,
                        targetWorkspaceId,
                        await comparisonRepository.listBenchmarks(targetWorkspaceId, listOptions)
                    );
                }
                if (resource === "experiments") {
                    return playtestingPageEnvelope(
                        resource,
                        targetWorkspaceId,
                        await comparisonRepository.listExperiments(targetWorkspaceId, listOptions)
                    );
                }
                return playtestingPageEnvelope(
                    resource,
                    targetWorkspaceId,
                    await comparisonRepository.listComparisons(targetWorkspaceId, listOptions)
                );
            } catch (error) {
                throw mapPlaytestingPageReadError(error);
            }
        };
    };

    cli.command("createBenchmark", {
        description:
            "Freeze the next version of a benchmark from reference batches that already ran on one build. Runtime reads the launch kind, player, model route, limits and measurement version from the batches and their episodes and refuses batches that differ; the caller names only the batches, the measures with their direction and margin, the batch window, the missingness bound and the precision plan. Requires an operator.",
        options: registerAutoDevelopmentOperationPolicy(createBenchmarkOptionsSchema, {
            requiredRole: "operator",
            httpErrorStatuses: comparisonErrorStatuses,
            audit: comparisonAudit("create_playtest_benchmark", "/control/playtesting/benchmarks")
        }),
        mcp: { name: "playtest.createBenchmark", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: playtestBenchmarkOutputSchema,
        run: ({ options: { workspaceId, benchmark }, error, request }) =>
            safely(error, async () => {
                const owner = await authorizeComparisonOwner(request, workspaceId, "playtest.createBenchmark");
                const { referenceBatchIds, ...terms } = benchmark;
                return createPlaytestBenchmark(comparisonRepository, {
                    workspaceId: owner.workspaceId,
                    terms,
                    referenceBatchIds,
                    actor: owner.session.actor,
                    now: comparisonNow()
                });
            })
    });

    cli.command("registerExperiment", {
        description:
            "Register an experiment before its confirming episodes run: one candidate build and the hypothesis it tests, against one benchmark version. Candidate batches created before the registration are spent and make the comparison not comparable. Requires an operator.",
        options: registerAutoDevelopmentOperationPolicy(registerExperimentOptionsSchema, {
            requiredRole: "operator",
            httpErrorStatuses: comparisonErrorStatuses,
            audit: comparisonAudit("register_playtest_experiment", "/control/playtesting/experiments")
        }),
        mcp: { name: "playtest.registerExperiment", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: playtestExperimentOutputSchema,
        run: ({ options: arguments_, error, request }) =>
            safely(error, async () => {
                const owner = await authorizeComparisonOwner(request, arguments_.workspaceId, "playtest.registerExperiment");
                return registerPlaytestExperiment(comparisonRepository, {
                    ...arguments_,
                    workspaceId: owner.workspaceId,
                    actor: owner.session.actor,
                    now: comparisonNow()
                });
            })
    });

    cli.command("runComparison", {
        description:
            "Run an experiment's one comparison over batches that already ran on its reference and candidate builds. Runtime checks the launch conditions against the frozen benchmark, pairs each cell's episodes in start order, takes each measure's interval from the pinned statistics worker and applies the §4 verdict and decision rules. A second comparison for the same experiment is refused. Requires an operator.",
        options: registerAutoDevelopmentOperationPolicy(runComparisonOptionsSchema, {
            requiredRole: "operator",
            httpErrorStatuses: comparisonErrorStatuses,
            audit: comparisonAudit("run_playtest_comparison", "/control/playtesting/comparisons")
        }),
        mcp: { name: "playtest.runComparison", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: playtestComparisonOutputSchema,
        run: ({ options: { workspaceId, experimentId, arms }, error, request }) =>
            safely(error, async () => {
                const owner = await authorizeComparisonOwner(request, workspaceId, "playtest.runComparison");
                return runPlaytestComparison(comparisonRepository, comparisonStatistics(), {
                    workspaceId: owner.workspaceId,
                    experimentId,
                    ...(arms.referenceBatchIds && { referenceBatchIds: arms.referenceBatchIds }),
                    candidateBatchIds: arms.candidateBatchIds,
                    actor: owner.session.actor,
                    now: comparisonNow()
                });
            })
    });

    cli.command("decideComparison", {
        description:
            "Record the owner's immutable disposition on a comparison's current revision: promote only a comparison eligible for owner promotion, or hold. The disposition is a decision record; Runtime never deploys a build. Requires root or an operator.",
        options: registerAutoDevelopmentOperationPolicy(decideComparisonOptionsSchema, {
            requiredRole: "operator",
            httpErrorStatuses: comparisonErrorStatuses,
            audit: comparisonAudit("decide_playtest_comparison", "/control/playtesting/comparisons")
        }),
        mcp: { name: "playtest.decideComparison", annotations: PLAYTEST_MUTATION_ANNOTATIONS },
        output: playtestComparisonOutputSchema,
        run: ({ options: arguments_, error, request }) =>
            safely(error, async () => {
                const owner = await authorizeComparisonOwner(request, arguments_.workspaceId, "playtest.decideComparison");
                return decidePlaytestComparison(comparisonRepository, {
                    ...arguments_,
                    workspaceId: owner.workspaceId,
                    actor: owner.session.actor,
                    now: comparisonNow()
                });
            })
    });

    for (const [command, resource, description] of [
        ["listBenchmarks", "benchmarks", "List a workspace's frozen benchmark versions, newest first, with keyset pagination."],
        ["listExperiments", "experiments", "List a workspace's registered experiments, newest first, with keyset pagination."],
        ["listComparisons", "comparisons", "List a workspace's build comparisons at their latest revision, newest first, with keyset pagination."]
    ] as const) {
        const page = comparisonPage(resource);
        cli.command(command, {
            description,
            options: registerAutoDevelopmentOperationPolicy(listComparisonRecordsOptionsSchema, {
                readOnly: true,
                httpErrorStatuses: PLAYTEST_PAGE_HTTP_ERROR_STATUSES
            }),
            mcp: { name: `playtest.${command}`, annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
            output: controlApiPlaytestingPageResponseSchema(resource),
            run: ({ options: arguments_, error, request }) => safely(error, () => page(arguments_, request))
        });
    }

    cli.command("readComparison", {
        description:
            "Read one build comparison at its latest revision by id, so an address that names a comparison resolves whichever page of the list holds it.",
        options: registerAutoDevelopmentOperationPolicy(readComparisonOptionsSchema, {
            readOnly: true,
            httpErrorStatuses: { ...PLAYTEST_PAGE_HTTP_ERROR_STATUSES, autodev_control_playtesting_comparison_not_found: 404 }
        }),
        mcp: { name: "playtest.readComparison", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: playtestComparisonOutputSchema,
        run: ({ options: { workspaceId, comparisonId }, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, workspaceId);
                assertPlaytestToolRole(session.role, PLAYTEST_PAGE_READER_ROLES, "playtest.readComparison");
                const targetWorkspaceId = authorizeReadinessWorkspace(workspaceId, session, options.readWorkspaceCatalog);
                let comparison;
                try {
                    comparison = await comparisonRepository.getComparison(targetWorkspaceId, comparisonId);
                } catch (error_) {
                    throw mapPlaytestingPageReadError(error_);
                }
                if (comparison === null) {
                    throw new PlaytestSessionContextError(404, "autodev_control_playtesting_comparison_not_found", "The comparison was not found.");
                }
                return comparison;
            })
    });

    // 10c. playtest.triageFindings
    cli.command("triageFindings", {
        description:
            "Rank a workspace's findings by the measurement contract §9 triage order and say why each one landed where it did. Findings whose exposure was never measured are reported as unmeasured rather than as zero exposure. Operator overrides are supplied per call, are carried with their author and reason, and are never persisted here.",
        options: registerAutoDevelopmentOperationPolicy(triageFindingsOptionsSchema, { readOnly: true }),
        mcp: { name: "playtest.triageFindings", annotations: PLAYTEST_READ_ONLY_ANNOTATIONS },
        output: playtestFindingTriageOutputSchema,
        run: ({ options: arguments_, error, request }) =>
            safely(error, async () => {
                const session = await sessionProvider.current(request, arguments_.workspaceId);
                assertPlaytestToolRole(session.role, FINDING_READER_ROLES, "playtest.triageFindings");
                assertPlaytestRepositoryAvailable(
                    playtestRepository,
                    arguments_.workspaceId,
                    session,
                    "Playtest data repository is not configured for triage."
                );
                const targetWorkspaceId = authorizeWorkspace(arguments_.workspaceId, session);
                const page = await listPlaytestFindings(playtestRepository, targetWorkspaceId, arguments_);
                const overrides = arguments_.overrides ?? [];
                const ranked = triagePlaytestFindings(page.rows, overrides);
                const examined = new Set(page.rows.map((finding) => finding.findingId));
                return {
                    ranked,
                    // A truncated page must not read as "these are the findings worth
                    // working on": the ranking is exactly as complete as the page.
                    examinedFindings: page.total,
                    rankedFindings: ranked.length,
                    nextCursor: page.nextCursor,
                    // An override naming a finding that is not in the examined page is
                    // inert. Naming it beats applying it silently or failing the call.
                    overridesNotInPage: overrides.filter((override) => !examined.has(override.findingId)).map((override) => override.findingId),
                    // Overrides rank a reading; this tool records nothing.
                    persisted: false as const
                };
            })
    });

    registerPlaytestingHumanStudyOperations(cli, {
        sessionProvider,
        ...(options.playtestingHumanStudyRepository && { repository: options.playtestingHumanStudyRepository }),
        ...(options.restrictedHumanResponseRepository && { responses: options.restrictedHumanResponseRepository }),
        ...(options.humanStudyPreferenceStatistics && { preferenceStatistics: options.humanStudyPreferenceStatistics }),
        ...(options.readWorkspaceCatalog && { readWorkspaceCatalog: options.readWorkspaceCatalog })
    });

    return Object.assign(cli, { playtestRunControl });
}

type PlaytestOperationError = (input: { readonly code: string; readonly message: string; readonly retryable?: boolean }) => never;

async function safely<T>(errorHandler: PlaytestOperationError, operation: () => Promise<T>): Promise<T> {
    try {
        return await operation();
    } catch (error) {
        const safeError = playtestMcpErrorDetails(error);
        if (safeError.code === "playtest_internal_error") {
            // Keep a breadcrumb without serializing stacks that can contain
            // checkout paths or untrusted Data error text.
            writeErrorLine("playtest-mcp: internal operation failure.");
        }
        return errorHandler({
            code: safeError.code,
            message: JSON.stringify({ error: safeError }),
            ...(safeError.retryable !== undefined && { retryable: safeError.retryable })
        });
    }
}
