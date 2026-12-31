import type { ControlApiPlaytestingResource, HumanPlaytestStudy, WorkspaceEntry } from "@simulatorlife/autodev-core";
import type { Metadata } from "next";
import React from "react";

import { ResourceUnavailable } from "../../src/components/status/ResourceUnavailable.ts";
import {
    parsePlaytestingScope,
    PLAYTESTING_FILTERS_BY_RESOURCE,
    type PlaytestingFilterKey,
    type PlaytestingScope
} from "../../src/features/playtesting/playtesting-url.ts";
import { PlaytestingReadiness } from "../../src/features/playtesting/PlaytestingReadiness.tsx";
import type { PlaytestingRunSetup } from "../../src/features/playtesting/PlaytestingRunControls.ts";
import { PlaytestingRunDashboard } from "../../src/features/playtesting/PlaytestingRunDashboard.tsx";
import { PlaytestingSessionsWorkspace } from "../../src/features/playtesting/PlaytestingSessionsWorkspace.ts";
import {
    type PlaytestingHumanValidation,
    type PlaytestingListData,
    type PlaytestingOverviewData,
    PlaytestingView
} from "../../src/features/playtesting/PlaytestingView.ts";
import { PlaytestingWorkspacePicker } from "../../src/features/playtesting/PlaytestingWorkspacePicker.ts";
import {
    type ControlApiConfig,
    controlApiFailureCode,
    type ControlApiResult,
    fetchWorkspaces,
    PLAYTESTING_CONTROL_API_TIMEOUT_MS
} from "../../src/lib/server/control-api.ts";
import { ConsolePageShell, controlApiCredentialUnavailable, readNodeContext } from "../_console.ts";
import {
    fetchPlaytestingComparison,
    fetchPlaytestingEpisode,
    fetchPlaytestingEpisodeFindingCounts,
    fetchPlaytestingEpisodesPage,
    fetchPlaytestingFinding,
    fetchPlaytestingHumanValidation,
    fetchPlaytestingIssueDraft,
    fetchPlaytestingPage,
    fetchPlaytestingReadiness,
    fetchPlaytestingReviews,
    fetchPlaytestingRunSetup,
    type PlaytestingPageRequest,
    playtestingReadinessFailure
} from "./playtesting-server.ts";

export const dynamic = "force-dynamic";

interface PlaytestingPageProperties {
    readonly searchParams?: Promise<Record<string, string | readonly string[] | undefined>>;
}

const HUMAN_NOT_COLLECTED = "not-collected" as const;
const IMMUTABLE_BUILD_SHA_PATTERN = /^(?:[a-f\d]{40}|[a-f\d]{64})$/iu;
/**
How many analyst conclusions the overview shows.

The overview answers "what did the analyst conclude", so it shows the
newest few rather than only their number; the rest of the list is one click
away in the Findings view.
*/
const OVERVIEW_REVIEW_LIMIT = 3;

export const metadata: Metadata = {
    title: "Playtesting"
};

interface OverviewLoadSuccess {
    readonly kind: "overview";
    readonly data: PlaytestingOverviewData;
    readonly runSetup: PlaytestingRunSetup;
}

interface ListLoadSuccess {
    readonly kind: "list";
    readonly data: PlaytestingListData;
    readonly runSetup: PlaytestingRunSetup;
}

interface ViewLoadFailure {
    readonly kind: "unavailable";
    readonly result: Exclude<ControlApiResult<unknown>, { readonly kind: "ok" }>;
}

interface ViewLoadInitializing {
    readonly kind: "initializing";
}

type ViewLoadResult = OverviewLoadSuccess | ListLoadSuccess | ViewLoadFailure | ViewLoadInitializing;

function resourceUnavailable(result: Exclude<ControlApiResult<unknown>, { readonly kind: "ok" }>): React.JSX.Element {
    return React.createElement(ResourceUnavailable, {
        title: "Playtesting data is unavailable",
        code: controlApiFailureCode(result),
        message: result.message
    });
}

function pageRequest(scope: PlaytestingScope, resource: ControlApiPlaytestingResource, limit = scope.limit): PlaytestingPageRequest {
    const filters: Partial<Record<PlaytestingFilterKey, string>> = {};
    const resourceFilters = PLAYTESTING_FILTERS_BY_RESOURCE[resource];
    for (const key of resourceFilters) {
        const value = scope.filters[key];
        if (value) filters[key] = value;
    }
    return {
        workspaceId: scope.workspaceId!,
        limit,
        ...(scope.cursor !== null && { cursor: scope.cursor }),
        filters
    };
}

function firstFailure(results: readonly ControlApiResult<unknown>[]): ViewLoadFailure | null {
    const result = results.find((item) => item.kind !== "ok");
    if (result === undefined) return null;
    return { kind: "unavailable", result };
}

async function waitForPlaytestingReadiness(
    scope: PlaytestingScope,
    config: ControlApiConfig
): Promise<ViewLoadFailure | ViewLoadInitializing | null> {
    const readiness = await fetchPlaytestingReadiness(scope.workspaceId!, config);
    if (readiness.kind !== "ok") {
        return { kind: "unavailable", result: readiness };
    }
    return readiness.data.status === "ready" ? null : { kind: "initializing" };
}

async function loadOverview(scope: PlaytestingScope, config: ControlApiConfig): Promise<ViewLoadResult> {
    const readiness = await waitForPlaytestingReadiness(scope, config);
    if (readiness !== null) return readiness;
    const [batches, episodes, findings, reviews, runSetup, humanValidation] = await Promise.all([
        fetchPlaytestingPage("batches", pageRequest(scope, "batches", 5), config),
        fetchPlaytestingEpisodesPage(pageRequest(scope, "episodes", 5), config),
        fetchPlaytestingPage("findings", pageRequest(scope, "findings", 1), config),
        fetchPlaytestingReviews(scope.workspaceId!, config, {}, OVERVIEW_REVIEW_LIMIT),
        fetchPlaytestingRunSetup(scope.workspaceId!, config),
        loadHumanValidation(scope.workspaceId!, config)
    ]);
    const failure = firstFailure([batches, episodes, findings, reviews]);
    if (failure !== null) return failure;
    if (batches.kind !== "ok" || episodes.kind !== "ok" || findings.kind !== "ok" || reviews.kind !== "ok") {
        return {
            kind: "unavailable",
            result: {
                kind: "invalid-response",
                code: "autodev_control_playtesting_invalid_response",
                message: "The Playtesting overview could not validate all workspace-scoped summaries."
            }
        };
    }
    return {
        kind: "overview",
        data: {
            batches: batches.data.page.rows,
            batchCount: batches.data.page.total,
            episodeCount: episodes.data.page.total,
            findingCount: findings.data.page.total,
            reviewCount: reviews.data.total,
            latestReviews: reviews.data.rows,
            latestEpisodes: episodes.data.page.rows,
            humanValidation
        },
        runSetup
    };
}

/**
The build a study's results are read for: the candidate of its preference
plan, or else the last build it was approved to expose.
*/
function studyResultBuild(study: HumanPlaytestStudy): string | null {
    const build = study.preferencePlan?.buildB ?? study.allowedBuilds.at(-1);
    return build !== undefined && IMMUTABLE_BUILD_SHA_PATTERN.test(build.id) ? build.id : null;
}

async function loadHumanValidation(workspaceId: string, config: ControlApiConfig): Promise<PlaytestingHumanValidation | null> {
    const studies = await fetchPlaytestingPage("human-studies", { workspaceId, limit: 1, filters: { approved: "true" } }, config);
    if (studies.kind !== "ok") {
        return {
            kind: "unavailable",
            code: controlApiFailureCode(studies),
            message: studies.message
        };
    }
    const study = studies.data.page.rows[0];
    if (study === undefined) return null;
    const buildSha = studyResultBuild(study);
    if (buildSha === null) {
        return {
            kind: HUMAN_NOT_COLLECTED,
            reason: "The approved human study names no immutable build SHA to read results for."
        };
    }
    const result = await fetchPlaytestingHumanValidation(workspaceId, study.studyId, buildSha, config);
    if (result.kind !== "ok") {
        return {
            kind: "unavailable",
            code: controlApiFailureCode(result),
            message: result.message
        };
    }
    if (result.data.summary === null) {
        return {
            kind: HUMAN_NOT_COLLECTED,
            reason: "No retained responses are available for this build and study."
        };
    }
    return { kind: "available", studyId: study.studyId, data: result.data };
}

/**
The Compare view: a page of comparisons, and the one the address names or
else the newest. A named comparison is read on its own, so a shared address
resolves it whichever page of the list holds it; a failed read of it leaves
the list intact.
*/
async function loadComparisons(scope: PlaytestingScope, config: ControlApiConfig): Promise<ViewLoadResult> {
    const comparisonId = scope.selectedComparisonId;
    const [result, runSetup, named] = await Promise.all([
        fetchPlaytestingPage("comparisons", pageRequest(scope, "comparisons"), config),
        fetchPlaytestingRunSetup(scope.workspaceId!, config),
        comparisonId === null ? Promise.resolve(null) : fetchPlaytestingComparison(scope.workspaceId!, comparisonId, config)
    ]);
    if (result.kind !== "ok") return { kind: "unavailable", result };
    const { rows, total, nextCursor } = result.data.page;
    const data = { resource: "comparisons" as const, rows, total, nextCursor };
    if (named === null) return { kind: "list", runSetup, data: { ...data, selected: rows[0] ?? null, selectedReadFailure: null } };
    if (named.kind !== "ok") return { kind: "list", runSetup, data: { ...data, selected: null, selectedReadFailure: named.message } };
    return { kind: "list", runSetup, data: { ...data, selected: named.data, selectedReadFailure: null } };
}

async function loadList(scope: PlaytestingScope, config: ControlApiConfig): Promise<ViewLoadResult> {
    const readiness = await waitForPlaytestingReadiness(scope, config);
    if (readiness !== null) return readiness;
    if (scope.view === "sessions") {
        const [result, reviews, runSetup] = await Promise.all([
            fetchPlaytestingEpisodesPage(pageRequest(scope, "episodes"), config),
            fetchPlaytestingReviews(scope.workspaceId!, config),
            fetchPlaytestingRunSetup(scope.workspaceId!, config)
        ]);
        if (result.kind !== "ok") return { kind: "unavailable", result };
        const rows = result.data.page.rows;
        // The finding counts name the sessions on this page, so they are read
        // once the page is known.
        const rowIds = rows.map((episode) => episode.episodeId);
        const [findingCounts, ...selected] = await Promise.all([
            fetchPlaytestingEpisodeFindingCounts(scope.workspaceId!, rowIds, config),
            // A selection outlives the page and filters it was made under, so a
            // selected session missing from the rows is read by id.
            ...scope.selectedEpisodeIds
                .filter((episodeId) => !rowIds.includes(episodeId))
                .map((episodeId) => fetchPlaytestingEpisode(scope.workspaceId!, episodeId, config))
        ]);
        return {
            kind: "list",
            runSetup,
            data: {
                resource: "episodes",
                rows,
                total: result.data.page.total,
                nextCursor: result.data.page.nextCursor,
                // The review and finding-count reads enrich the rows; they do not
                // decide them. A failed read leaves the session list intact and the
                // rows without that line, rather than taking the list down with it.
                reviews: reviews.kind === "ok" ? reviews.data.rows : null,
                reviewTotal: reviews.kind === "ok" ? reviews.data.total : null,
                findingCounts: findingCounts.kind === "ok" ? findingCounts.data.counts : null,
                selectedElsewhere: selected.flatMap((read) => (read.kind === "ok" ? [read.data.record] : []))
            }
        };
    }
    if (scope.view === "compare") return loadComparisons(scope, config);
    const [result, reviews, runSetup, selected, issueDraft] = await Promise.all([
        fetchPlaytestingPage("findings", pageRequest(scope, "findings"), config),
        fetchPlaytestingReviews(scope.workspaceId!, config),
        fetchPlaytestingRunSetup(scope.workspaceId!, config),
        scope.selectedFindingId === null ? Promise.resolve(null) : fetchPlaytestingFinding(scope.workspaceId!, scope.selectedFindingId, config),
        scope.selectedFindingId === null ? Promise.resolve(null) : fetchPlaytestingIssueDraft(scope.workspaceId!, scope.selectedFindingId, config)
    ]);
    if (result.kind !== "ok") return { kind: "unavailable", result };
    if (reviews.kind !== "ok") return { kind: "unavailable", result: reviews };
    return {
        kind: "list",
        runSetup,
        data: {
            resource: "findings",
            rows: result.data.page.rows,
            total: result.data.page.total,
            nextCursor: result.data.page.nextCursor,
            reviews: reviews.data.rows,
            reviewTotal: reviews.data.total,
            // The open finding is read on its own so a link that names it
            // resolves even when the list is showing another page. A failed read
            // leaves the list intact rather than taking the view down with it.
            selectedFinding:
                issueDraft !== null && selected !== null && selected.kind === "ok" && selected.data !== null
                    ? { finding: selected.data, issueDraft }
                    : null
        }
    };
}

function pageResult(
    section: ReturnType<typeof readNodeContext>["section"],
    scope: PlaytestingScope,
    workspaces: readonly WorkspaceEntry[],
    loaded: ViewLoadResult
): React.JSX.Element {
    let content: React.ReactNode;
    if (loaded.kind === "initializing") {
        content = React.createElement(PlaytestingReadiness, {
            workspaceId: scope.workspaceId!,
            initialStatus: "initializing"
        });
    } else if (loaded.kind === "unavailable") {
        const readinessFailure = playtestingReadinessFailure(loaded.result);
        content = readinessFailure
            ? React.createElement(PlaytestingReadiness, {
                  workspaceId: scope.workspaceId!,
                  initialStatus: readinessFailure.status,
                  initialCode: readinessFailure.code,
                  initialMessage: readinessFailure.message
              })
            : resourceUnavailable(loaded.result);
    } else if (loaded.kind === "overview") {
        content = React.createElement(PlaytestingView, {
            scope,
            workspaces,
            overview: loaded.data,
            workspacePicker: React.createElement(PlaytestingWorkspacePicker, {
                scope,
                workspaces
            }),
            runDashboard: React.createElement(PlaytestingRunDashboard, {
                scope,
                setup: loaded.runSetup
            })
        });
    } else {
        const sessionsWorkspace =
            scope.view === "sessions" && loaded.data.resource === "episodes"
                ? React.createElement(PlaytestingSessionsWorkspace, {
                      scope,
                      rows: loaded.data.rows,
                      total: loaded.data.total,
                      nextCursor: loaded.data.nextCursor,
                      reviews: loaded.data.reviews ?? null,
                      reviewTotal: loaded.data.reviewTotal ?? null,
                      findingCounts: loaded.data.findingCounts ?? null,
                      selectedElsewhere: loaded.data.selectedElsewhere
                  })
                : undefined;
        content = React.createElement(PlaytestingView, {
            scope,
            workspaces,
            list: loaded.data,
            runDashboard: React.createElement(PlaytestingRunDashboard, {
                scope,
                setup: loaded.runSetup
            }),
            ...(sessionsWorkspace !== undefined && { sessionsWorkspace })
        });
    }
    return React.createElement(ConsolePageShell, { section }, content);
}

export default async function PlaytestingPage({ searchParams }: PlaytestingPageProperties): Promise<React.JSX.Element> {
    const parameters = searchParams ? await searchParams : {};
    const scope = parsePlaytestingScope(parameters);
    const { section, config } = readNodeContext("/playtesting");
    if (config === null) {
        return React.createElement(ConsolePageShell, { section }, controlApiCredentialUnavailable("Playtesting history"));
    }

    if (scope.workspaceId === null) {
        const workspaceResult = await fetchWorkspaces(config, {
            timeoutMs: PLAYTESTING_CONTROL_API_TIMEOUT_MS
        });
        if (workspaceResult.kind !== "ok") {
            return React.createElement(ConsolePageShell, { section }, resourceUnavailable(workspaceResult));
        }
        if (workspaceResult.data.catalogStatus !== "valid") {
            return React.createElement(
                ConsolePageShell,
                { section },
                React.createElement(ResourceUnavailable, {
                    title: "Workspace catalog is unavailable",
                    code: "autodev_control_api_workspace_catalog_unavailable",
                    message: "Playtesting requires a valid canonical workspace catalog before it can query scoped history."
                })
            );
        }
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(PlaytestingView, {
                scope,
                workspaces: workspaceResult.data.workspaces,
                workspacePicker: React.createElement(PlaytestingWorkspacePicker, {
                    scope,
                    workspaces: workspaceResult.data.workspaces
                }),
                runDashboard: React.createElement(PlaytestingRunDashboard, {
                    scope,
                    setup: {
                        kind: "unavailable",
                        code: "workspace-selection-required",
                        message: "Choose a workspace before reading playtest readiness."
                    }
                })
            })
        );
    }

    const [workspaceResult, loaded] = await Promise.all([
        // The workspace read runs beside the playtesting reads, so it shares
        // their budget: the Control API answers this page's read set as one
        // fan-out, and a shorter deadline here fails the whole page while the
        // Control API is still answering it.
        fetchWorkspaces(config, { timeoutMs: PLAYTESTING_CONTROL_API_TIMEOUT_MS }),
        scope.view === "overview" ? loadOverview(scope, config) : loadList(scope, config)
    ]);

    if (workspaceResult.kind !== "ok") {
        return React.createElement(ConsolePageShell, { section }, resourceUnavailable(workspaceResult));
    }
    if (workspaceResult.data.catalogStatus !== "valid") {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: "Workspace catalog is unavailable",
                code: "autodev_control_api_workspace_catalog_unavailable",
                message: "Playtesting requires a valid canonical workspace catalog before it can query scoped history."
            })
        );
    }

    const workspaces = workspaceResult.data.workspaces;
    if (workspaces.every((workspace) => workspace.id !== scope.workspaceId)) {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: "Workspace not found",
                code: "autodev_control_playtesting_workspace_not_found",
                message: "Choose a workspace from the canonical Workspaces catalog. No playtest data was queried."
            })
        );
    }

    return pageResult(section, scope, workspaces, loaded);
}
