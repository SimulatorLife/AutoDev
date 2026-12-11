import type { ControlApiPlaytestingResource, PlaytestComparison, WorkspaceEntry } from "@simulatorlife/autodev-core";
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
import type { PlaytestingRunSetup } from "../../src/features/playtesting/PlaytestingRunControls.tsx";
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
    fetchPlaytestingFinding,
    fetchPlaytestingHumanValidation,
    fetchPlaytestingEpisodesPage,
    fetchPlaytestingPage,
    fetchPlaytestingReadiness,
    fetchPlaytestingReviews,
    fetchPlaytestingRunCapabilities,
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

function runSetupFrom(result: Awaited<ReturnType<typeof fetchPlaytestingRunCapabilities>>): PlaytestingRunSetup {
    return result.kind === "ok"
        ? { kind: "available", capabilities: result.data }
        : {
              kind: "unavailable",
              code: controlApiFailureCode(result),
              message: result.message
          };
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
    const [batches, episodes, findings, reviews, capabilities] = await Promise.all([
        fetchPlaytestingPage("batches", pageRequest(scope, "batches", 5), config),
        fetchPlaytestingEpisodesPage(pageRequest(scope, "episodes", 5), config),
        fetchPlaytestingPage("findings", pageRequest(scope, "findings", 1), config),
        fetchPlaytestingReviews(scope.workspaceId!, config, {}, OVERVIEW_REVIEW_LIMIT),
        fetchPlaytestingRunCapabilities(scope.workspaceId!, config)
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
            latestEpisodes: episodes.data.page.rows
        },
        runSetup: runSetupFrom(capabilities)
    };
}

async function loadHumanValidation(
    scope: PlaytestingScope,
    comparisons: readonly PlaytestComparison[],
    config: ControlApiConfig
): Promise<PlaytestingHumanValidation> {
    const comparison = comparisons[0];
    if (!comparison) {
        return {
            kind: HUMAN_NOT_COLLECTED,
            reason: "Human validation is available when a comparison selects a candidate build."
        };
    }
    const benchmarkId = scope.filters.benchmarkId ?? comparison.benchmarkId;
    const studies = await fetchPlaytestingPage(
        "human-studies",
        {
            workspaceId: scope.workspaceId!,
            limit: 50,
            filters: { benchmarkId, approved: "true" }
        },
        config
    );
    if (studies.kind !== "ok") {
        return {
            kind: "unavailable",
            code: controlApiFailureCode(studies),
            message: studies.message
        };
    }
    const study = studies.data.page.rows.find((candidate) => candidate.approved && candidate.benchmarkId === benchmarkId);
    if (!study) {
        return {
            kind: HUMAN_NOT_COLLECTED,
            reason: "No approved, consent-scoped human study is registered for this benchmark."
        };
    }
    if (!IMMUTABLE_BUILD_SHA_PATTERN.test(comparison.candidate.id)) {
        return {
            kind: HUMAN_NOT_COLLECTED,
            reason: "The comparison candidate has no immutable build SHA for human-label linkage."
        };
    }
    const result = await fetchPlaytestingHumanValidation(scope.workspaceId!, study.studyId, comparison.candidate.id, config);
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

async function loadList(scope: PlaytestingScope, config: ControlApiConfig): Promise<ViewLoadResult> {
    const readiness = await waitForPlaytestingReadiness(scope, config);
    if (readiness !== null) return readiness;
    if (scope.view === "sessions") {
        const [result, reviews, capabilities] = await Promise.all([
            fetchPlaytestingEpisodesPage(pageRequest(scope, "episodes"), config),
            fetchPlaytestingReviews(scope.workspaceId!, config),
            fetchPlaytestingRunCapabilities(scope.workspaceId!, config)
        ]);
        if (result.kind !== "ok") return { kind: "unavailable", result };
        return {
            kind: "list",
            runSetup: runSetupFrom(capabilities),
            data: {
                resource: "episodes",
                rows: result.data.page.rows,
                total: result.data.page.total,
                nextCursor: result.data.page.nextCursor,
                // The review read enriches the rows; it does not decide them. A
                // failed read leaves the session list intact and the rows without an
                // analysis line, rather than taking the list down with it.
                reviews: reviews.kind === "ok" ? reviews.data.rows : null,
                reviewTotal: reviews.kind === "ok" ? reviews.data.total : null
            }
        };
    }
    if (scope.view === "findings") {
        const [result, reviews, capabilities, selected] = await Promise.all([
            fetchPlaytestingPage("findings", pageRequest(scope, "findings"), config),
            fetchPlaytestingReviews(scope.workspaceId!, config),
            fetchPlaytestingRunCapabilities(scope.workspaceId!, config),
            scope.selectedFindingId === null ? Promise.resolve(null) : fetchPlaytestingFinding(scope.workspaceId!, scope.selectedFindingId, config)
        ]);
        if (result.kind !== "ok") return { kind: "unavailable", result };
        if (reviews.kind !== "ok") return { kind: "unavailable", result: reviews };
        return {
            kind: "list",
            runSetup: runSetupFrom(capabilities),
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
                selectedFinding: selected !== null && selected.kind === "ok" ? selected.data : null
            }
        };
    }
    const [result, capabilities] = await Promise.all([
        fetchPlaytestingPage("comparisons", pageRequest(scope, "comparisons"), config),
        fetchPlaytestingRunCapabilities(scope.workspaceId!, config)
    ]);
    if (result.kind !== "ok") return { kind: "unavailable", result };
    const humanValidation = await loadHumanValidation(scope, result.data.page.rows, config);
    return {
        kind: "list",
        runSetup: runSetupFrom(capabilities),
        data: {
            resource: "comparisons",
            rows: result.data.page.rows,
            total: result.data.page.total,
            nextCursor: result.data.page.nextCursor,
            ownerActionsAvailable: capabilities.kind === "ok" && capabilities.data.operatorActionsAvailable,
            humanValidation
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
            currentBuildSha: loaded.runSetup.kind === "available" ? loaded.runSetup.capabilities.buildSha : null,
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
                      reviewTotal: loaded.data.reviewTotal ?? null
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
