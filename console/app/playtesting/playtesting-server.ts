/**
Server-only authenticated Playtesting reads for the Console resource.

Every Control API payload is validated against its owning Zod schema from
`@simulatorlife/autodev-core` rather than re-spelled in local guards.
*/
import {
    CONTROL_API_PLAYTESTING_EPISODE_REVIEW_STATUSES,
    CONTROL_API_PLAYTESTING_HUMAN_VALIDATION_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_READINESS_SCHEMA,
    CONTROL_API_PLAYTESTING_WINDOW_SCHEMA_ID,
    type ControlApiPlaytestingEntityMap,
    type ControlApiPlaytestingEpisodeDetailResponse,
    type ControlApiPlaytestingHumanValidationResponse,
    controlApiPlaytestingHumanValidationResponseSchema,
    type ControlApiPlaytestingPageResponse,
    type ControlApiPlaytestingReadinessResponse,
    controlApiPlaytestingReadinessResponseSchema,
    type ControlApiPlaytestingResource,
    type ControlApiPlaytestingReviewsResponse,
    type ControlApiPlaytestingWindowResponse,
    controlApiPlaytestingWindowResponseSchema,
    PLAYTEST_ENTITY_ID_PATTERN,
    PLAYTEST_SHA_PATTERN,
    PLAYTEST_WORKSPACE_ID_PATTERN,
    type PlaytestFinding,
    PLAYTESTS_EPISODE_STATES,
    PLAYTESTS_GAME_OUTCOMES
} from "@simulatorlife/autodev-core";

import type { PlaytestingFilterKey } from "../../src/features/playtesting/playtesting-url.ts";
import {
    CONTROL_API_PATHS,
    type ControlApiBinaryData,
    type ControlApiConfig,
    controlApiFailureCode,
    type ControlApiResult,
    fetchControlApi,
    fetchControlApiBinary,
    type FetchControlApiOptions,
    fetchPlaytestingEpisodeDetail,
    fetchPlaytestingEpisodes,
    fetchPlaytestingBatches,
    fetchPlaytestingComparisons,
    fetchPlaytestingBenchmarks,
    fetchPlaytestingExperiments,
    fetchPlaytestingFindings,
    fetchPlaytestingHumanStudies,
    fetchPlaytestingReviews as fetchPlaytestingReviewsOperation,
    fetchPlaytestingDataReadinessOperation,
    PLAYTESTING_CONTROL_API_TIMEOUT_MS,
    type PlaytestingEpisodesQuery,
    type PlaytestingBatchesQuery,
    type PlaytestingComparisonsQuery,
    type PlaytestingBenchmarksQuery,
    type PlaytestingExperimentsQuery,
    type PlaytestingFindingsQuery,
    type PlaytestingHumanStudiesQuery,
    type PlaytestingReviewsQuery
} from "../../src/lib/server/control-api.ts";

/**
Give every playtesting Control API call the playtesting budget. The
playtesting store is ClickHouse-backed and answers one read in seconds,
while the playtesting page fans several reads out in parallel, so the
generic Control API deadline would expire against a service that is
answering normally.
*/
function playtestingControlApiOptions(options: FetchControlApiOptions): FetchControlApiOptions {
    return {
        ...options,
        timeoutMs: options.timeoutMs ?? PLAYTESTING_CONTROL_API_TIMEOUT_MS
    };
}

const CANONICAL_WORKSPACE_REQUIREMENT = "a canonical workspaceId";

function invalidResponse<T>(subject: string, schema: string): ControlApiResult<T> {
    return {
        kind: "invalid-response",
        code: "autodev_control_playtesting_invalid_response",
        message: `AutoDev Control API returned an incompatible ${subject} response; the Console requires ${schema}.`
    };
}

function parsePlaytestingResponse<T>(
    schema: {
        readonly safeParse: (value: unknown) => { readonly success: true; readonly data: T } | { readonly success: false };
    },
    value: unknown,
    subject: string,
    schemaId: string,
    isAllowed?: (data: T) => boolean
): ControlApiResult<T> {
    const parsed = schema.safeParse(value);
    if (!parsed.success || (isAllowed !== undefined && !isAllowed(parsed.data))) {
        return invalidResponse(subject, schemaId);
    }
    return { kind: "ok", data: parsed.data };
}

export async function fetchPlaytestingReadiness(
    workspaceId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions & { readonly retry?: boolean } = {}
): Promise<ControlApiResult<ControlApiPlaytestingReadinessResponse>> {
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(workspaceId)) {
        return invalidResponse("Playtesting readiness", CANONICAL_WORKSPACE_REQUIREMENT);
    }
    const result = await fetchPlaytestingDataReadinessOperation(workspaceId, config, {
        ...playtestingControlApiOptions(options),
        ...(options.retry !== undefined && { retry: options.retry })
    });
    if (result.kind !== "ok") return result;
    return parsePlaytestingResponse(
        controlApiPlaytestingReadinessResponseSchema,
        result.data,
        "Playtesting readiness",
        CONTROL_API_PLAYTESTING_READINESS_SCHEMA,
        (data) => data.workspaceId === workspaceId
    );
}

export interface PlaytestingReadinessFailure {
    readonly status: "initializing" | "unavailable";
    readonly code: string;
    readonly message: string;
}

export function playtestingReadinessFailure(result: Exclude<ControlApiResult<unknown>, { readonly kind: "ok" }>): PlaytestingReadinessFailure | null {
    const code = controlApiFailureCode(result);
    if (code !== "autodev_control_playtesting_source_initializing" && code !== "autodev_control_playtesting_source_unavailable") {
        return null;
    }
    return {
        status: code === "autodev_control_playtesting_source_initializing" ? "initializing" : "unavailable",
        code,
        message: result.message
    };
}

export interface PlaytestingPageRequest {
    readonly workspaceId: string;
    readonly limit: number;
    readonly cursor?: string | null;
    readonly filters?: Readonly<Partial<Record<PlaytestingFilterKey, string>>>;
    /**
    e finding by id, for the findings resource.
   It is a request field rather than a filter because it is a selection, not
  a narrowing: a finding is opened by id from a link that names it, and the
  list's own filters are the reader's, not the selection's.
  */
    readonly findingId?: string | null | undefined;
}

export interface PlaytestingWindowRequest {
    readonly workspaceId: string;
    readonly episodeId: string;
    readonly artifactId: string;
    readonly startStep: number;
    readonly endStep: number;
}

type PlaytestingPageResource = Exclude<ControlApiPlaytestingResource, "episodes">;

function operationPageQuery(request: PlaytestingPageRequest) {
    return {
        workspaceId: request.workspaceId,
        limit: request.limit,
        ...(request.cursor && { cursor: request.cursor })
    };
}

export async function fetchPlaytestingPage<R extends PlaytestingPageResource>(
    resource: R,
    request: PlaytestingPageRequest,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPlaytestingPageResponse<ControlApiPlaytestingEntityMap[R]>>> {
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(request.workspaceId)) {
        return invalidResponse("Playtesting page", CANONICAL_WORKSPACE_REQUIREMENT);
    }

    const operationOptions = playtestingControlApiOptions(options);
    switch (resource) {
        case "batches": {
            const query: PlaytestingBatchesQuery = {
                ...operationPageQuery(request),
                ...(request.filters?.buildSha && { buildSha: request.filters.buildSha }),
                ...(request.filters?.status && {
                    status: request.filters.status as NonNullable<PlaytestingBatchesQuery["status"]>
                })
            };
            return (await fetchPlaytestingBatches(query, config, operationOptions)) as ControlApiResult<
                ControlApiPlaytestingPageResponse<ControlApiPlaytestingEntityMap[R]>
            >;
        }
        case "findings": {
            const query: PlaytestingFindingsQuery = {
                ...operationPageQuery(request),
                ...(request.filters?.severity && {
                    severity: request.filters.severity as NonNullable<PlaytestingFindingsQuery["severity"]>
                }),
                ...(request.filters?.status && {
                    status: request.filters.status as NonNullable<PlaytestingFindingsQuery["status"]>
                }),
                ...(request.filters?.verificationStage && {
                    verificationStage: request.filters.verificationStage as NonNullable<PlaytestingFindingsQuery["verificationStage"]>
                }),
                ...(request.filters?.evidenceStatus && {
                    evidenceStatus: request.filters.evidenceStatus as NonNullable<PlaytestingFindingsQuery["evidenceStatus"]>
                }),
                ...(request.findingId && { findingId: request.findingId })
            };
            return (await fetchPlaytestingFindings(query, config, operationOptions)) as ControlApiResult<
                ControlApiPlaytestingPageResponse<ControlApiPlaytestingEntityMap[R]>
            >;
        }
        case "comparisons": {
            const query: PlaytestingComparisonsQuery = {
                ...operationPageQuery(request),
                ...(request.filters?.benchmarkId && { benchmarkId: request.filters.benchmarkId }),
                ...(request.filters?.experimentId && { experimentId: request.filters.experimentId }),
                ...(request.filters?.decision && {
                    decision: request.filters.decision as NonNullable<PlaytestingComparisonsQuery["decision"]>
                })
            };
            return (await fetchPlaytestingComparisons(query, config, operationOptions)) as ControlApiResult<
                ControlApiPlaytestingPageResponse<ControlApiPlaytestingEntityMap[R]>
            >;
        }
        case "benchmarks": {
            const query: PlaytestingBenchmarksQuery = {
                ...operationPageQuery(request),
                ...(request.filters?.referenceBuildSha && { referenceBuildSha: request.filters.referenceBuildSha }),
                ...(request.filters?.measurementVersion && { measurementVersion: request.filters.measurementVersion })
            };
            return (await fetchPlaytestingBenchmarks(query, config, operationOptions)) as ControlApiResult<
                ControlApiPlaytestingPageResponse<ControlApiPlaytestingEntityMap[R]>
            >;
        }
        case "experiments": {
            const query: PlaytestingExperimentsQuery = {
                ...operationPageQuery(request),
                ...(request.filters?.benchmarkId && { benchmarkId: request.filters.benchmarkId }),
                ...(request.filters?.state && {
                    state: request.filters.state as NonNullable<PlaytestingExperimentsQuery["state"]>
                })
            };
            return (await fetchPlaytestingExperiments(query, config, operationOptions)) as ControlApiResult<
                ControlApiPlaytestingPageResponse<ControlApiPlaytestingEntityMap[R]>
            >;
        }
        case "human-studies": {
            const query: PlaytestingHumanStudiesQuery = {
                ...operationPageQuery(request),
                ...(request.filters?.benchmarkId && { benchmarkId: request.filters.benchmarkId }),
                ...(request.filters?.instrument && {
                    instrument: request.filters.instrument as NonNullable<PlaytestingHumanStudiesQuery["instrument"]>
                }),
                ...(request.filters?.approved && {
                    approved: request.filters.approved as NonNullable<PlaytestingHumanStudiesQuery["approved"]>
                })
            };
            return (await fetchPlaytestingHumanStudies(query, config, operationOptions)) as ControlApiResult<
                ControlApiPlaytestingPageResponse<ControlApiPlaytestingEntityMap[R]>
            >;
        }
    }
}

function episodeFilterValue<const Values extends readonly string[]>(values: Values, value: string): Values[number] | undefined {
    return values.find((candidate) => candidate === value);
}

type EpisodeEnumFilters = Pick<PlaytestingEpisodesQuery, "status" | "gameOutcome" | "reviewStatus">;
type EpisodeEnumFilterResult =
    | { readonly valid: true; readonly filters: EpisodeEnumFilters }
    | { readonly valid: false; readonly filter: "status" | "gameOutcome" | "reviewStatus" };

function parseEpisodeEnumFilters(filters: PlaytestingPageRequest["filters"]): EpisodeEnumFilterResult {
    const statusValue = filters?.status;
    const status = statusValue === undefined ? undefined : episodeFilterValue(PLAYTESTS_EPISODE_STATES, statusValue);
    if (statusValue !== undefined && status === undefined) return { valid: false, filter: "status" };

    const gameOutcomeValue = filters?.gameOutcome;
    const gameOutcome = gameOutcomeValue === undefined ? undefined : episodeFilterValue(PLAYTESTS_GAME_OUTCOMES, gameOutcomeValue);
    if (gameOutcomeValue !== undefined && gameOutcome === undefined) return { valid: false, filter: "gameOutcome" };

    const reviewStatusValue = filters?.reviewStatus;
    const reviewStatus =
        reviewStatusValue === undefined ? undefined : episodeFilterValue(CONTROL_API_PLAYTESTING_EPISODE_REVIEW_STATUSES, reviewStatusValue);
    if (reviewStatusValue !== undefined && reviewStatus === undefined) return { valid: false, filter: "reviewStatus" };

    return {
        valid: true,
        filters: {
            ...(status && { status }),
            ...(gameOutcome && { gameOutcome }),
            ...(reviewStatus && { reviewStatus })
        }
    };
}

function invalidEpisodeFilterResult(filter: string): ControlApiResult<ControlApiPlaytestingPageResponse<ControlApiPlaytestingEntityMap["episodes"]>> {
    return {
        kind: "http-error",
        status: 400,
        code: "autodev_control_api_validation_error",
        message: `The episode ${filter} filter is invalid.`
    };
}

export function fetchPlaytestingEpisodesPage(
    request: PlaytestingPageRequest,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPlaytestingPageResponse<ControlApiPlaytestingEntityMap["episodes"]>>> {
    const parsedFilters = parseEpisodeEnumFilters(request.filters);
    if (!parsedFilters.valid) return Promise.resolve(invalidEpisodeFilterResult(parsedFilters.filter));

    const query: PlaytestingEpisodesQuery = {
        workspaceId: request.workspaceId,
        limit: request.limit,
        ...(request.cursor && { cursor: request.cursor }),
        ...(request.filters?.q && { q: request.filters.q }),
        ...(request.filters?.batchId && { batchId: request.filters.batchId }),
        ...(request.filters?.buildSha && { buildSha: request.filters.buildSha }),
        ...(request.filters?.scenario && { scenario: request.filters.scenario }),
        ...(request.filters?.policy && { policy: request.filters.policy }),
        ...(request.filters?.cohort && { cohort: request.filters.cohort }),
        ...parsedFilters.filters,
        ...(request.filters?.startedAtFrom && { startedAtFrom: request.filters.startedAtFrom }),
        ...(request.filters?.startedAtTo && { startedAtTo: request.filters.startedAtTo })
    };
    return fetchPlaytestingEpisodes(query, config, playtestingControlApiOptions(options));
}

/**
One finding, read by id.

A finding is opened by id from the links that name it -- a review that
raised it, a shared address -- so the read has to resolve that one finding
rather than the first page of the list, which may not hold it. A finding
that does not exist reads as "no such finding" rather than as an empty
page: the list and the detail are different questions.
*/
export async function fetchPlaytestingFinding(
    workspaceId: string,
    findingId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestFinding | null>> {
    const result = await fetchPlaytestingPage("findings", { workspaceId, limit: 1, findingId }, config, options);
    if (result.kind !== "ok") return result;
    return { kind: "ok", data: result.data.page.rows[0] ?? null };
}

export function fetchPlaytestingEpisode(
    workspaceId: string,
    episodeId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPlaytestingEpisodeDetailResponse>> {
    return fetchPlaytestingEpisodeDetail({ workspaceId, episodeId }, config, playtestingControlApiOptions(options));
}

export function fetchPlaytestingFrame(
    workspaceId: string,
    episodeId: string,
    artifactId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiBinaryData>> {
    const path = `${CONTROL_API_PATHS.playtesting}/episodes/${encodeURIComponent(
        episodeId
    )}/media/${encodeURIComponent(artifactId)}?workspaceId=${encodeURIComponent(workspaceId)}`;
    return fetchControlApiBinary(path, config, playtestingControlApiOptions(options));
}

export async function fetchPlaytestingWindow(
    request: PlaytestingWindowRequest,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPlaytestingWindowResponse>> {
    const path = `${CONTROL_API_PATHS.playtesting}/episodes/${encodeURIComponent(request.episodeId)}/windows/${encodeURIComponent(request.artifactId)}?workspaceId=${encodeURIComponent(request.workspaceId)}&startStep=${request.startStep}&endStep=${request.endStep}`;
    const result = await fetchControlApi<unknown>(path, config, playtestingControlApiOptions(options));
    if (result.kind !== "ok") return result;
    return parsePlaytestingResponse(
        controlApiPlaytestingWindowResponseSchema,
        result.data,
        "Playtesting evidence window",
        CONTROL_API_PLAYTESTING_WINDOW_SCHEMA_ID,
        (data) =>
            data.workspaceId === request.workspaceId &&
            data.episodeId === request.episodeId &&
            data.artifactId === request.artifactId &&
            data.startStep === request.startStep &&
            data.endStep === request.endStep
    );
}

/**
The workspace's persisted analyst reviews.

The reviews are the analyst's durable record: they are stored, so they
outlive the Runtime process that produced them.
*/
export async function fetchPlaytestingReviews(
    workspaceId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {},
    limit?: number
): Promise<ControlApiResult<ControlApiPlaytestingReviewsResponse>> {
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(workspaceId)) {
        return invalidResponse("Playtesting reviews", CANONICAL_WORKSPACE_REQUIREMENT);
    }
    const query: PlaytestingReviewsQuery = {
        workspaceId,
        ...(limit !== undefined && { limit })
    };
    return fetchPlaytestingReviewsOperation(query, config, playtestingControlApiOptions(options));
}

/**
Reads only suppression-aware aggregates; no response or participant IDs enter the Console.
*/
export async function fetchPlaytestingHumanValidation(
    workspaceId: string,
    studyId: string,
    buildSha: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPlaytestingHumanValidationResponse>> {
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(workspaceId) || !PLAYTEST_ENTITY_ID_PATTERN.test(studyId) || !PLAYTEST_SHA_PATTERN.test(buildSha)) {
        return invalidResponse("Playtesting human validation", "a workspace, study, and build identity");
    }
    const parameters = new URLSearchParams({ workspaceId, buildSha });
    const path = `${CONTROL_API_PATHS.playtesting}/human-studies/${encodeURIComponent(studyId)}/validation?${parameters}`;
    const result = await fetchControlApi<unknown>(path, config, playtestingControlApiOptions(options));
    if (result.kind !== "ok") return result;
    return parsePlaytestingResponse(
        controlApiPlaytestingHumanValidationResponseSchema,
        result.data,
        "Playtesting human validation",
        CONTROL_API_PLAYTESTING_HUMAN_VALIDATION_SCHEMA_ID,
        (data) => data.workspaceId === workspaceId && data.studyId === studyId && data.buildSha === buildSha
    );
}
