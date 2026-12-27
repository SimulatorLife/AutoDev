import type { Metadata } from "next";
import React from "react";

import { NavigationLink } from "../../../../src/components/navigation/NavigationLink.ts";
import { LoadingSpinner } from "../../../../src/components/status/LoadingSpinner.ts";
import { ResourceUnavailable } from "../../../../src/components/status/ResourceUnavailable.ts";
import { ACTION_LINK_CLASS, MUTED_BODY_CLASS } from "../../../../src/components/ui/text-classes.ts";
import { doesActiveRunOwnEpisode } from "../../../../src/features/playtesting/active-runs/index.ts";
import { defaultEpisodeInspectionStep, planEpisodeTraceWindow } from "../../../../src/features/playtesting/playtesting-episode-presentation.ts";
import { playtestingSessionFailureHint, playtestingSessionFailureTitle } from "../../../../src/features/playtesting/playtesting-labels.ts";
import { parsePlaytestingScope, playtestingInspectorBackHref, type PlaytestingScope } from "../../../../src/features/playtesting/playtesting-url.ts";
import { PlaytestingReadiness } from "../../../../src/features/playtesting/PlaytestingReadiness.tsx";
import { PlaytestingSessionLiveWatch } from "../../../../src/features/playtesting/PlaytestingSessionLiveWatch.ts";
import { PlaytestingSessionView } from "../../../../src/features/playtesting/PlaytestingSessionView.ts";
import {
    type ControlApiConfig,
    controlApiFailureCode,
    type ControlApiResult,
    fetchPlaytestingActiveRuns,
    fetchWorkspaces
} from "../../../../src/lib/server/control-api.ts";
import { ConsolePageShell, controlApiCredentialUnavailable, readNodeContext } from "../../../_console.ts";
import { fetchPlaytestingEpisode, fetchPlaytestingRunSetup, fetchPlaytestingWindow, playtestingReadinessFailure } from "../../playtesting-server.ts";

export const dynamic = "force-dynamic";

/**
Whether an in-flight run owns the episode this page is asking for.

A missing episode is only "pending" when a live run owns it. Any other
missing episode is missing for good, and saying "initializing" for it would
leave the operator waiting for something that will never arrive.
*/
async function doesLiveRunOwnSession(workspaceId: string, episodeId: string, config: ControlApiConfig): Promise<boolean> {
    const activeRuns = await fetchPlaytestingActiveRuns(workspaceId, config);
    if (activeRuns.kind !== "ok") return false;
    return activeRuns.data.runs.some((run) =>
        doesActiveRunOwnEpisode(
            {
                batchId: run.batchId,
                assignmentCount: run.assignmentCount,
                createdAt: run.createdAt,
                sessions: run.sessions,
                record: run.status
            },
            episodeId
        )
    );
}

/**
The page's answer while the episode's first frames are still being written.
*/
function sessionPendingContent(episodeId: string): React.JSX.Element {
    const heading = React.createElement("h2", { className: "text-lg font-semibold text-fg" }, "Session Initializing");
    const description = React.createElement(
        "p",
        { className: MUTED_BODY_CLASS },
        React.createElement(LoadingSpinner, { label: "Waiting for initial frames and telemetry", size: 16 }),
        " Episode " + episodeId
    );
    return React.createElement(
        "section",
        {
            className: "space-y-4 rounded-xl border border-border bg-surface-raised p-6 shadow-sm",
            "data-testid": "session-pending-state"
        },
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center justify-between gap-4" },
            React.createElement("div", null, heading, description),
            React.createElement(PlaytestingSessionLiveWatch, { isLive: true })
        )
    );
}

/**
The page's answer when the episode could not be read.

A session id this workspace never recorded is not a server fault. The
shared failure shell's default hint tells the operator to configure a
server-side integration and restart the Console, which sends them to fix
something that is not broken. Say what is actually true instead, and give
them the way back to the list they came from.
*/
function sessionFailureContent(
    result: Exclude<ControlApiResult<unknown>, { readonly kind: "ok" }>,
    scope: PlaytestingScope,
    workspaceId: string
): React.JSX.Element {
    const readinessFailure = playtestingReadinessFailure(result);
    if (readinessFailure) {
        return React.createElement(PlaytestingReadiness, {
            workspaceId,
            initialStatus: readinessFailure.status,
            initialCode: readinessFailure.code,
            initialMessage: readinessFailure.message
        });
    }
    const failure = {
        code: controlApiFailureCode(result),
        message: result.message,
        notFound: result.kind === "http-error" && result.status === 404
    };
    const hint = playtestingSessionFailureHint(failure);
    return React.createElement(
        "div",
        { className: "grid gap-4" },
        React.createElement(ResourceUnavailable, {
            title: playtestingSessionFailureTitle(failure),
            code: failure.code,
            message: failure.message,
            ...(hint !== null && { hint })
        }),
        React.createElement(
            NavigationLink,
            {
                href: playtestingInspectorBackHref(scope),
                className: `text-sm ${ACTION_LINK_CLASS}`,
                dataAttributes: { "data-playtesting-back": "true" }
            },
            "← Back to sessions"
        )
    );
}

interface PlaytestingSessionPageProperties {
    readonly params: Promise<{ readonly id: string }>;
    readonly searchParams?: Promise<Record<string, string | readonly string[] | undefined>>;
}

/**
The title of the tab this session is open in.

Every other detail page names the item it is about: "default · Agents",
"claude · Providers", "lsp · MCPs". This one said "Playtesting session" for
every session, so an operator with two sessions open could not tell the tabs
apart -- and the tab is what you read when you have many of them.

The route's own id is the name, and it is the name the page shows too: the
episode's heading reads the same id. The metadata function does not fetch the
episode to learn more, because a metadata function that fetched would double
every session request.
*/
export async function generateMetadata({ params }: { readonly params: Promise<{ readonly id: string }> }): Promise<Metadata> {
    const { id } = await params;
    return { title: `${id} · Playtesting` };
}

export default async function PlaytestingSessionPage({ params, searchParams }: PlaytestingSessionPageProperties): Promise<React.JSX.Element> {
    const [{ id }, query] = await Promise.all([params, searchParams ?? Promise.resolve({})]);
    const scope = parsePlaytestingScope(query);
    const { section, config } = readNodeContext("/playtesting");
    if (!config) {
        return React.createElement(ConsolePageShell, { section }, controlApiCredentialUnavailable("Playtesting session evidence"));
    }
    if (!scope.workspaceId || scope.invalidQuery) {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: "Session workspace or URL state is invalid",
                code: "autodev_control_playtesting_invalid_query",
                message: "Open this episode from a workspace-scoped Playtesting list so its source and filters remain explicit."
            })
        );
    }

    const [workspaces, result, setup] = await Promise.all([
        fetchWorkspaces(config),
        fetchPlaytestingEpisode(scope.workspaceId, id, config),
        fetchPlaytestingRunSetup(scope.workspaceId, config)
    ]);
    if (workspaces.kind !== "ok") {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: "Workspace catalog is unavailable",
                code: controlApiFailureCode(workspaces),
                message: workspaces.message
            })
        );
    }
    if (workspaces.data.catalogStatus !== "valid" || workspaces.data.workspaces.every((workspace) => workspace.id !== scope.workspaceId)) {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: "Workspace is unavailable",
                code: "autodev_control_playtesting_workspace_not_found",
                message: "The selected workspace is not present in the canonical Workspaces catalog."
            })
        );
    }

    if (result.kind !== "ok") {
        const isPending =
            result.kind === "http-error" &&
            result.status === 404 &&
            result.code === "autodev_control_playtesting_episode_not_found" &&
            (await doesLiveRunOwnSession(scope.workspaceId, id, config));
        return React.createElement(
            ConsolePageShell,
            { section, breadcrumbs: [{ label: section, href: playtestingInspectorBackHref(scope) }, { label: id }] },
            isPending ? sessionPendingContent(id) : sessionFailureContent(result, scope, scope.workspaceId)
        );
    }

    const detail = result.data;
    const requestedStep = scope.step ?? defaultEpisodeInspectionStep(detail.record) ?? 0;
    const traceWindowPlan = planEpisodeTraceWindow(detail.record, requestedStep);
    let window: Awaited<ReturnType<typeof fetchPlaytestingWindow>> | null = null;
    let windowUnavailable: string | undefined;
    if (traceWindowPlan.kind === "outside-range") {
        windowUnavailable = `Step ${requestedStep} is outside this episode's recorded range.`;
    } else if (traceWindowPlan.kind === "window") {
        const windowResult = await fetchPlaytestingWindow(
            {
                workspaceId: scope.workspaceId,
                episodeId: id,
                artifactId: traceWindowPlan.artifactId,
                fromStep: traceWindowPlan.startStep,
                toStep: traceWindowPlan.endStep
            },
            config
        );
        if (windowResult.kind === "ok") window = windowResult;
        else windowUnavailable = `${controlApiFailureCode(windowResult)}: ${windowResult.message}`;
    }

    return React.createElement(
        ConsolePageShell,
        { section, breadcrumbs: [{ label: section, href: playtestingInspectorBackHref(scope) }, { label: id }] },
        React.createElement(PlaytestingSessionView, {
            detail,
            scope,
            window: window?.kind === "ok" ? window.data : null,
            setup,
            ...(windowUnavailable !== undefined && { windowUnavailable })
        })
    );
}
