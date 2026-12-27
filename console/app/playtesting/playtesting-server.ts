/**
Server-only authenticated Playtesting reads for the Console resource.

Console requests use generated OpenAPI operation types for canonical operations
and owning Core contracts for the remaining Control API projections.
*/
import {
    CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_EPISODE_REVIEW_STATUSES,
    CONTROL_API_PLAYTESTING_HUMAN_VALIDATION_SCHEMA_ID,
    CONTROL_API_PLAYTESTING_READINESS_SCHEMA,
    type ControlApiPlaytestingEpisodeDetailResponse,
    type ControlApiPlaytestingEpisodeFindingCountsResponse,
    type ControlApiPlaytestingHumanValidationResponse,
    controlApiPlaytestingHumanValidationResponseSchema,
    type ControlApiPlaytestingPageResponse,
    type ControlApiPlaytestingReadinessResponse,
    controlApiPlaytestingReadinessResponseSchema,
    type ControlApiPlaytestingResource,
    type ControlApiPlaytestingReviewsResponse,
    PLAYTEST_ENTITY_ID_PATTERN,
    PLAYTEST_SHA_PATTERN,
    PLAYTEST_WORKSPACE_ID_PATTERN,
    type PlaytestComparison,
    type PlaytestFinding,
    type PlaytestingReadWindowOutput,
    PLAYTESTS_EPISODE_STATES,
    PLAYTESTS_GAME_OUTCOMES
} from "@simulatorlife/autodev-core";

import type { PlaytestingFilterKey } from "../../src/features/playtesting/playtesting-url.ts";
import type { PlaytestingIssueDraftState } from "../../src/features/playtesting/PlaytestingFindingDetail.ts";
import type { PlaytestingRunSetup } from "../../src/features/playtesting/PlaytestingRunControls.ts";
import {
    CONTROL_API_PATHS,
    type ControlApiBinaryData,
    type ControlApiConfig,
    controlApiFailureCode,
    type ControlApiResult,
    draftPlaytestingIssue,
    fetchControlApiBinary,
    type FetchControlApiOptions,
    fetchPlaytestingBatches,
    fetchPlaytestingCapabilities,
    fetchPlaytestingComparison as fetchPlaytestingComparisonOperation,
    fetchPlaytestingComparisonRecords,
    fetchPlaytestingDataReadinessOperation,
    fetchPlaytestingEpisodeDetail,
    fetchPlaytestingEpisodeFindingCounts as fetchPlaytestingEpisodeFindingCountsOperation,
    fetchPlaytestingEpisodes,
    fetchPlaytestingFindings,
    fetchPlaytestingHumanStudies,
    fetchPlaytestingHumanValidationSummaryOperation,
    fetchPlaytestingReviews as fetchPlaytestingReviewsOperation,
    fetchPlaytestingWindow as fetchPlaytestingWindowOperation,
    PLAYTESTING_CONTROL_API_TIMEOUT_MS,
    type PlaytestingBatchesQuery,
    type PlaytestingEpisodesQuery,
    type PlaytestingFindingsQuery,
    type PlaytestingHumanStudiesQuery,
    type PlaytestingReadWindowQuery,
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

export type PlaytestingPageResource = Exclude<ControlApiPlaytestingResource, "episodes">;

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
): Promise<ControlApiResult<ControlApiPlaytestingPageResponse<R>>> {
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
            return (await fetchPlaytestingBatches(query, config, operationOptions)) as ControlApiResult<ControlApiPlaytestingPageResponse<R>>;
        }
        case "findings": {
            const query: PlaytestingFindingsQuery = {
                ...operationPageQuery(request),
                ...(request.filters?.severity && {
                    severity: request.filters.severity as NonNullable<PlaytestingFindingsQuery["severity"]>
                }),
                ...(request.filters?.investigationStatus && {
                    investigationStatus: request.filters.investigationStatus as NonNullable<PlaytestingFindingsQuery["investigationStatus"]>
                }),
                ...(request.filters?.verificationStage && {
                    verificationStage: request.filters.verificationStage as NonNullable<PlaytestingFindingsQuery["verificationStage"]>
                }),
                ...(request.filters?.evidenceStatus && {
                    evidenceStatus: request.filters.evidenceStatus as NonNullable<PlaytestingFindingsQuery["evidenceStatus"]>
                }),
                ...(request.findingId && { findingId: request.findingId })
            };
            return (await fetchPlaytestingFindings(query, config, operationOptions)) as ControlApiResult<ControlApiPlaytestingPageResponse<R>>;
        }
        case "human-studies": {
            const query: PlaytestingHumanStudiesQuery = {
                ...operationPageQuery(request),
                ...(request.filters?.instrument && {
                    instrument: request.filters.instrument as NonNullable<PlaytestingHumanStudiesQuery["instrument"]>
                }),
                ...(request.filters?.approved && {
                    approved: request.filters.approved as NonNullable<PlaytestingHumanStudiesQuery["approved"]>
                })
            };
            return (await fetchPlaytestingHumanStudies(query, config, operationOptions)) as ControlApiResult<ControlApiPlaytestingPageResponse<R>>;
        }
        case "benchmarks":
        case "experiments":
        case "comparisons": {
            return (await fetchPlaytestingComparisonRecords(resource, operationPageQuery(request), config, operationOptions)) as ControlApiResult<
                ControlApiPlaytestingPageResponse<R>
            >;
        }
    }
    // Every playtesting page resource is a case above, so a resource the
    // type does not allow has no page to read.
    return {
        kind: "http-error",
        status: 400,
        code: "autodev_control_api_validation_error",
        message: `The playtesting page resource ${String(resource)} is not supported.`
    };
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

function invalidEpisodeFilterResult(filter: string): ControlApiResult<ControlApiPlaytestingPageResponse<"episodes">> {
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
): Promise<ControlApiResult<ControlApiPlaytestingPageResponse<"episodes">>> {
    const parsedFilters = parseEpisodeEnumFilters(request.filters);
    if (!parsedFilters.valid) return Promise.resolve(invalidEpisodeFilterResult(parsedFilters.filter));

    const query: PlaytestingEpisodesQuery = {
        workspaceId: request.workspaceId,
        limit: request.limit,
        ...(request.cursor && { cursor: request.cursor }),
        ...(request.filters?.q && { q: request.filters.q }),
        ...(request.filters?.batchId && { batchId: request.filters.batchId }),
        ...(request.filters?.buildSha && { buildSha: request.filters.buildSha }),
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

/**
One build comparison, read by id.

The Compare view's address names a comparison by id, and a shared address
must resolve it whichever page of the list holds it. A comparison that does
not exist reads as null, not as a failed read.
*/
export async function fetchPlaytestingComparison(
    workspaceId: string,
    comparisonId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestComparison | null>> {
    const result = await fetchPlaytestingComparisonOperation({ workspaceId, comparisonId }, config, playtestingControlApiOptions(options));
    if (result.kind === "ok") return result as ControlApiResult<PlaytestComparison>;
    return controlApiFailureCode(result) === "autodev_control_playtesting_comparison_not_found" ? { kind: "ok", data: null } : result;
}

/**
Runtime's answer for a finding's issue draft. A refusal (409) is the grant's
answer and is shown as such; any other failure says the draft could not be
read, never that the grant refused it.
*/
export async function fetchPlaytestingIssueDraft(
    workspaceId: string,
    findingId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<PlaytestingIssueDraftState> {
    const result = await draftPlaytestingIssue({ workspaceId, findingId }, config, playtestingControlApiOptions(options));
    if (result.kind === "ok") return { kind: "draft", draft: result.data };
    if (result.kind === "http-error" && result.status === 409) return { kind: "refused", reason: result.message };
    return { kind: "unavailable", reason: result.message };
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

export function fetchPlaytestingWindow(
    request: PlaytestingReadWindowQuery,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<PlaytestingReadWindowOutput>> {
    return fetchPlaytestingWindowOperation(request, config, playtestingControlApiOptions(options));
}

/**
The workspace's persisted analyst reviews.

The reviews are the analyst's durable record: they are stored, so they
outlive the Runtime process that produced them.
*/
export function fetchPlaytestingReviews(
    workspaceId: string,
    config: ControlApiConfig,
    options: FetchControlApiOptions = {},
    limit?: number
): Promise<ControlApiResult<ControlApiPlaytestingReviewsResponse>> {
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(workspaceId)) {
        return Promise.resolve(invalidResponse("Playtesting reviews", CANONICAL_WORKSPACE_REQUIREMENT));
    }
    const query: PlaytestingReviewsQuery = {
        workspaceId,
        ...(limit !== undefined && { limit })
    };
    return fetchPlaytestingReviewsOperation(query, config, playtestingControlApiOptions(options));
}

/**
How many verified findings cite each session on a page of sessions.

The read is bounded by the page: it names the sessions shown, and the
findings that cite none of them never leave Data. A page with no sessions
asks nothing.
*/
export function fetchPlaytestingEpisodeFindingCounts(
    workspaceId: string,
    episodeIds: readonly string[],
    config: ControlApiConfig,
    options: FetchControlApiOptions = {}
): Promise<ControlApiResult<ControlApiPlaytestingEpisodeFindingCountsResponse>> {
    if (!PLAYTEST_WORKSPACE_ID_PATTERN.test(workspaceId)) {
        return Promise.resolve(invalidResponse("Playtesting finding counts", CANONICAL_WORKSPACE_REQUIREMENT));
    }
    if (episodeIds.length === 0) {
        return Promise.resolve({
            kind: "ok",
            data: { schema: CONTROL_API_PLAYTESTING_EPISODE_FINDING_COUNTS_SCHEMA_ID, workspaceId, counts: [] }
        });
    }
    return fetchPlaytestingEpisodeFindingCountsOperation({ workspaceId, episodeIds: [...episodeIds] }, config, playtestingControlApiOptions(options));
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
    const result = await fetchPlaytestingHumanValidationSummaryOperation(
        { workspaceId, studyId, buildSha },
        config,
        playtestingControlApiOptions(options)
    );
    if (result.kind !== "ok") return result;
    return parsePlaytestingResponse(
        controlApiPlaytestingHumanValidationResponseSchema,
        result.data,
        "Playtesting human validation",
        CONTROL_API_PLAYTESTING_HUMAN_VALIDATION_SCHEMA_ID,
        (data) => data.workspaceId === workspaceId && data.studyId === studyId && data.buildSha === buildSha
    );
}

/**
What an operator may launch in this workspace, read from Runtime: the
capabilities a launch is built from, or why none can be started.
*/
export async function fetchPlaytestingRunSetup(workspaceId: string, config: ControlApiConfig): Promise<PlaytestingRunSetup> {
    const result = await fetchPlaytestingCapabilities(workspaceId, config);
    return result.kind === "ok"
        ? { kind: "available", capabilities: result.data }
        : { kind: "unavailable", code: controlApiFailureCode(result), message: result.message };
}
