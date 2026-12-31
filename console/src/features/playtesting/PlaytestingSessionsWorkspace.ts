"use client";

import {
    type ControlApiPlaytestingEpisodeFindingCount,
    type ControlApiPlaytestingReview,
    type PlaytestEpisode,
    PLAYTESTS_MAX_ANALYSIS_SESSIONS
} from "@simulatorlife/autodev-core";
import React, { useCallback, useEffect, useMemo, useState } from "react";

import { FilterBar, FilterSearchField } from "../../components/filters/FilterBar.ts";
import { SECONDARY_BUTTON_CLASS } from "../../components/forms/Button.ts";
import { Icon } from "../../components/icons/Icon.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { EmptyState } from "../../components/status/EmptyState.ts";
import { CHECKBOX_CONTROL_CLASS } from "../../components/ui/field-classes.ts";
import { ACTION_LINK_CLASS, MUTED_BODY_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import {
    executionStatusBadge,
    gameOutcomeBadge,
    NO_ANALYSIS_LABEL,
    type SessionAnalysis,
    sessionAnalysisLine,
    sessionMetaLine,
    sessionVerifiedFindings
} from "./playtesting-episode-presentation.ts";
import {
    parsePlaytestingScope,
    playtestingEpisodeHref,
    type PlaytestingLayout,
    playtestingListHref,
    playtestingPreservedFields,
    type PlaytestingScope
} from "./playtesting-url.ts";
import { PlaytestingPager } from "./PlaytestingPager.ts";
import { PlaytestingSelectionField } from "./PlaytestingSelectionField.ts";
import { PLAYTESTING_SELECTION_PANEL_ID, PlaytestingSelectionPanel } from "./PlaytestingSelectionPanel.ts";
import { chooseAddress } from "./use-chosen-address.ts";

const SESSIONS_HEADING_ID = "playtesting-episodes-heading";

function selectionFromLocation(): {
    readonly ids: readonly string[];
    readonly rejected: boolean;
    readonly layout: PlaytestingLayout;
} {
    const parameters = new URLSearchParams(globalThis.location.search);
    const scope = parsePlaytestingScope({
        ...(parameters.has("view") && { view: parameters.get("view") ?? "" }),
        ...(parameters.has("layout") && { layout: parameters.get("layout") ?? "" }),
        ...(parameters.has("workspaceId") && {
            workspaceId: parameters.get("workspaceId") ?? ""
        }),
        ...(parameters.has("sessions") && {
            sessions: parameters.getAll("sessions")
        })
    });
    return {
        ids: scope.selectedEpisodeIds,
        rejected: scope.invalidSelection,
        layout: scope.layout
    };
}

/**
The session search, above the list it narrows.

The search is a server-side filter -- the whole archive, not the page on
screen -- so it is a GET form that carries the rest of the scope, not a
control that filters what has already been loaded.

It sits above the list rather than inside the Filters panel because that is
where a reader looks for it: a search hidden behind a disclosure is a
search most readers never find.
*/
function sessionSearchBar(scope: PlaytestingScope): React.JSX.Element {
    return React.createElement(FilterBar, {
        label: "Session search",
        action: "/playtesting",
        preserved: playtestingPreservedFields(scope, ["q"]),
        submitLabel: "Search",
        submitTestId: "playtesting-session-search",
        dataAttributes: { "data-session-search": "true" },
        children: React.createElement(
            React.Fragment,
            null,
            React.createElement(FilterSearchField, {
                name: "q",
                defaultValue: scope.filters.q ?? "",
                label: "Search sessions",
                placeholder: "Session id, batch, target",
                testId: "playtesting-session-query"
            }),
            React.createElement(PlaytestingSelectionField)
        )
    });
}

export function PlaytestingSessionsWorkspace({
    scope: loadedScope,
    rows,
    selectedElsewhere = [],
    total,
    nextCursor,
    reviews = null,
    reviewTotal = null,
    findingCounts = null
}: {
    readonly scope: PlaytestingScope;
    readonly rows: readonly PlaytestEpisode[];
    /**
  Selected sessions that are not among the rows, as far as they could be read.
  */
    readonly selectedElsewhere?: readonly PlaytestEpisode[] | undefined;
    readonly total: number;
    readonly nextCursor: string | null;
    /**
  The workspace's analyst reviews, when they could be read.
  
  Null means they could not: the rows then carry no analysis line, because
  a row that said "no analyst review" when the review read failed would be
  claiming something nobody observed.
  */
    readonly reviews?: readonly ControlApiPlaytestingReview[] | null | undefined;
    /**
  How many reviews the workspace holds in all.
  */
    readonly reviewTotal?: number | null | undefined;
    /**
  How many verified findings cite each session on the page, when they could
  be read. Null leaves the rows without a verified-findings line.
  */
    readonly findingCounts?: readonly ControlApiPlaytestingEpisodeFindingCount[] | null | undefined;
}): React.JSX.Element {
    const [selectedEpisodeIds, setSelectedEpisodeIds] = useState(loadedScope.selectedEpisodeIds);
    const [rejectedSelection, setRejectedSelection] = useState(loadedScope.invalidSelection);
    const [layout, setLayout] = useState<PlaytestingLayout>(loadedScope.layout);
    // The scope this page was read with, with the choices made since: every
    // link below keeps the sessions the operator has selected.
    const scope = useMemo(() => ({ ...loadedScope, layout, selectedEpisodeIds }), [layout, loadedScope, selectedEpisodeIds]);

    /**
  What the analyst recorded about each session.
  
  A session can carry more than one review, and one review can cover several
  sessions. A session counts, from every review that covers it, the claims
  that cite its own evidence: a review of several sessions does not lend one
  session the claims it makes about another.
  */
    const analysisByEpisode = useMemo(() => {
        const byEpisode = new Map<string, SessionAnalysis>();
        if (reviews === null) return byEpisode;
        for (const review of reviews) {
            for (const counts of review.episodeCounts) {
                const current = byEpisode.get(counts.episodeId);
                byEpisode.set(
                    counts.episodeId,
                    current === undefined
                        ? {
                              hypotheses: counts.interpretationCount,
                              observations: counts.observationCount
                          }
                        : {
                              hypotheses: current.hypotheses + counts.interpretationCount,
                              observations: current.observations + counts.observationCount
                          }
                );
            }
        }
        return byEpisode;
    }, [reviews]);

    const findingCountByEpisode = useMemo(
        () => new Map((findingCounts ?? []).map((entry) => [entry.episodeId, entry.findingCount])),
        [findingCounts]
    );

    /**
  Whether every review in the workspace was read.
  
  Only then can a session with no review say so. A workspace with more
  reviews than the read returned has reviews this page never saw, and
  "no analyst review recorded" would be a claim about a gap in the read.
  */
    const isEveryReviewRead = reviews !== null && (reviewTotal === null || reviewTotal <= reviews.length);

    const changeSelection = useCallback((nextIds: readonly string[]) => {
        setSelectedEpisodeIds(nextIds);
        setRejectedSelection(false);
        const url = new URL(globalThis.location.href);
        if (nextIds.length === 0) url.searchParams.delete("sessions");
        else url.searchParams.set("sessions", nextIds.join(","));
        chooseAddress(url);
    }, []);

    useEffect(() => {
        const syncFromUrl = (): void => {
            const next = selectionFromLocation();
            setSelectedEpisodeIds(next.ids);
            setRejectedSelection(next.rejected);
            setLayout(next.layout);
        };
        globalThis.addEventListener("popstate", syncFromUrl);
        return () => globalThis.removeEventListener("popstate", syncFromUrl);
    }, []);

    const changeLayout = useCallback(
        (next: PlaytestingLayout) => {
            setLayout(next);
            chooseAddress(playtestingListHref({ ...scope, layout: next }));
        },
        [scope]
    );

    const toggle = useCallback(
        (episodeId: string) => {
            const next = selectedEpisodeIds.includes(episodeId)
                ? selectedEpisodeIds.filter((id) => id !== episodeId)
                : [...selectedEpisodeIds, episodeId];
            if (next.length > PLAYTESTS_MAX_ANALYSIS_SESSIONS) return;
            changeSelection(next);
        },
        [changeSelection, selectedEpisodeIds]
    );

    const sectionHeader = React.createElement(
        "div",
        null,
        React.createElement(
            "h2",
            {
                id: SESSIONS_HEADING_ID,
                tabIndex: -1,
                className: "text-sm font-semibold"
            },
            "Sessions"
        ),
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            "Execution status and game outcome are reported separately. Select rows only if you want a bounded analyst review."
        )
    );
    const layoutSwitcher = React.createElement(
        "div",
        {
            className: "inline-flex rounded-lg border border-border p-1",
            role: "group",
            "aria-label": "Session layout"
        },
        ...(["list", "grid"] as const).map((option) =>
            React.createElement(
                "button",
                {
                    key: option,
                    type: "button",
                    className: `min-h-9 rounded-md px-3 text-sm ${layout === option ? "bg-surface-raised text-fg" : "text-fg-muted hover:text-fg"}`,
                    "aria-label": `${option === "list" ? "List" : "Grid"} view`,
                    "aria-pressed": layout === option,
                    "data-playtesting-layout": option,
                    onClick: () => changeLayout(option)
                },
                React.createElement(
                    "span",
                    { className: "inline-flex items-center gap-1.5" },
                    React.createElement(Icon, {
                        name: option === "list" ? "list" : "grid",
                        size: 14
                    }),
                    option === "list" ? "List" : "Grid"
                )
            )
        )
    );
    const selectionCount = React.createElement(
        "p",
        {
            className: "text-sm font-medium",
            "aria-live": "polite",
            "data-testid": "playtesting-selection-count"
        },
        `${selectedEpisodeIds.length} of ${String(PLAYTESTS_MAX_ANALYSIS_SESSIONS)} selected`
    );
    const selectionControls = React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-end gap-3" },
        layoutSwitcher,
        selectionCount,
        selectedEpisodeIds.length === 0
            ? null
            : React.createElement(
                  NavigationLink,
                  { href: `${playtestingListHref(scope)}#${PLAYTESTING_SELECTION_PANEL_ID}`, className: `text-sm ${ACTION_LINK_CLASS}` },
                  "Go to review"
              )
    );
    // The read is a window. A workspace with more reviews than the read
    // returned has reviews this page never saw, so the list says which
    // window it is showing rather than implying it is showing all of them.
    const analysisWindowNote =
        reviews === null || isEveryReviewRead
            ? null
            : React.createElement(
                  "p",
                  {
                      className: `mt-3 ${MUTED_BODY_CLASS}`,
                      "data-session-analysis-note": "true"
                  },
                  `Analysis counts are shown for the ${String(reviews.length)} most recent of ${String(reviewTotal ?? reviews.length)} analyst reviews.`
              );
    const sessionList =
        rows.length === 0
            ? React.createElement(EmptyState, {
                  variant: "inline",
                  message:
                      total === 0
                          ? "No sessions match these filters. Clear or adjust filters, or start a playtest from Run."
                          : "No sessions are on this page. Return to the previous page or review the active filters."
              })
            : React.createElement(
                  "ul",
                  {
                      className: `mt-4 grid gap-3 ${layout === "grid" ? "sm:grid-cols-2 xl:grid-cols-3" : "grid-cols-1"}`,
                      "aria-label": "Playtest sessions"
                  },
                  ...rows.map((episode) => {
                      const checked = selectedEpisodeIds.includes(episode.episodeId);
                      const isAtLimit = !checked && selectedEpisodeIds.length >= PLAYTESTS_MAX_ANALYSIS_SESSIONS;
                      const primaryHighlight = episode.highlightClips?.[0] ?? null;
                      const highlightSource =
                          primaryHighlight === null
                              ? null
                              : `/api/playtesting/episodes/${encodeURIComponent(episode.episodeId)}/media/${encodeURIComponent(primaryHighlight.id)}?workspaceId=${encodeURIComponent(episode.identity.workspaceId)}`;
                      const modeLabel = React.createElement("span", { className: "font-medium" }, "Visual exploration");
                      const statusBadge = executionStatusBadge(episode.status, episode.termination.reason);
                      const outcomeBadge = gameOutcomeBadge(episode.outcome);
                      const analysisLine =
                          sessionAnalysisLine(analysisByEpisode.get(episode.episodeId) ?? null) ?? (isEveryReviewRead ? NO_ANALYSIS_LABEL : "");
                      const verifiedFindings = sessionVerifiedFindings(episode, findingCountByEpisode.get(episode.episodeId) ?? null);
                      const metaLine = sessionMetaLine(episode);
                      return React.createElement(
                          "li",
                          {
                              key: episode.episodeId,
                              className: `${
                                  layout === "grid"
                                      ? "flex min-w-0 flex-col items-start gap-4 rounded-xl border p-4"
                                      : "flex min-w-0 flex-wrap items-center gap-3 rounded-lg border p-3 sm:flex-nowrap"
                              } ${checked ? "border-accent bg-accent/10" : "border-border bg-surface"}`,
                              "data-session-row": episode.episodeId
                          },
                          React.createElement("input", {
                              type: "checkbox",
                              checked,
                              disabled: isAtLimit,
                              onChange: () => toggle(episode.episodeId),
                              className: CHECKBOX_CONTROL_CLASS,
                              "aria-label": `Include session ${episode.episodeId} in analyst review`,
                              "data-playtesting-session-select": episode.episodeId
                          }),
                          highlightSource === null || primaryHighlight === null
                              ? null
                              : React.createElement(
                                    NavigationLink,
                                    {
                                        href: playtestingEpisodeHref(scope, episode.episodeId, null),
                                        className:
                                            layout === "grid"
                                                ? "block w-full overflow-hidden rounded border border-border bg-surface-raised"
                                                : "block shrink-0 overflow-hidden rounded border border-border bg-surface-raised",
                                        "aria-label": `View highlight GIF for session ${episode.episodeId}`
                                    },
                                    React.createElement("img", {
                                        src: highlightSource,
                                        alt: `${primaryHighlight.title} thumbnail`,
                                        loading: "lazy",
                                        decoding: "async",
                                        className: layout === "grid" ? "h-36 w-full object-cover" : "h-12 w-20 object-cover",
                                        "data-playtest-highlight-thumb": primaryHighlight.id
                                    })
                                ),
                          React.createElement(
                              "div",
                              // The facts keep a readable width in the list, so on a narrow
                              // screen the session link moves below them.
                              { className: layout === "grid" ? "min-w-0 flex-1 break-words" : "min-w-0 flex-1 basis-48 break-words" },
                              React.createElement("div", { className: "flex flex-wrap items-center gap-2" }, modeLabel, statusBadge, outcomeBadge),
                              // The game's outcome is the badge above. It used to be stated
                              // a second time in a line of its own, so every row said the
                              // same thing twice: "Not observed" beside "No game outcome
                              // observed". One statement per row, and the badge says
                              // which observation it is about.
                              React.createElement(
                                  "p",
                                  {
                                      className: "mt-2 break-all font-mono text-xs text-fg-muted",
                                      title: episode.episodeId
                                  },
                                  episode.episodeId
                              ),
                              // What the analyst found comes before the provenance
                              // facts. The meta line carries facts every row repeats, such
                              // as "Commit not applicable", and those read as noise
                              // while they lead the row, because none of them says what
                              // happened in this session. The analysis line answers
                              // that, so it is the line the eye reaches first.
                              React.createElement(
                                  "p",
                                  {
                                      className: MUTED_META_CLASS,
                                      "data-session-analysis": episode.episodeId
                                  },
                                  analysisLine
                              ),
                              // Verified findings are counted apart from the analyst's
                              // hypotheses: a hypothesis is what the analyst suspects, a
                              // finding is a symptom a reproduction showed again.
                              verifiedFindings === null
                                  ? null
                                  : React.createElement(
                                        "p",
                                        {
                                            className: MUTED_META_CLASS,
                                            "data-session-findings": episode.episodeId,
                                            "data-session-findings-availability": verifiedFindings.availability
                                        },
                                        verifiedFindings.label
                                    ),
                              React.createElement("p", { className: MUTED_META_CLASS }, metaLine)
                          ),
                          React.createElement(
                              NavigationLink,
                              {
                                  href: playtestingEpisodeHref(scope, episode.episodeId, null),
                                  // This link acts as a control -- "Watch" opens a session the
                                  // operator then drives -- so it wears the secondary button
                                  // chrome, the same as the run controls beside it. The form
                                  // input chrome it used to wear reserved 32px of right
                                  // padding for a select chevron it never drew, and left the
                                  // link without the pointer its button-shaped chrome
                                  // promised.
                                  className: `${SECONDARY_BUTTON_CLASS} shrink-0`,
                                  dataAttributes: {
                                      "data-playtest-episode-link": episode.episodeId
                                  }
                              },
                              episode.status === "assigned" || episode.status === "started" ? "Watch" : "Open session"
                          )
                      );
                  })
              );
    return React.createElement(
        React.Fragment,
        null,
        sessionSearchBar(scope),
        React.createElement(
            "section",
            {
                className: LIST_PANEL_CLASS,
                "aria-labelledby": SESSIONS_HEADING_ID
            },
            React.createElement("div", { className: "flex flex-wrap items-end justify-between gap-3" }, sectionHeader, selectionControls),
            analysisWindowNote,
            sessionList,
            React.createElement(PlaytestingPager, {
                scope,
                noun: "sessions",
                visible: rows.length,
                total,
                nextCursor,
                headingId: SESSIONS_HEADING_ID
            })
        ),
        React.createElement(PlaytestingSelectionPanel, {
            scope,
            selectedEpisodeIds,
            episodes: [...rows, ...selectedElsewhere],
            rejectedSelection,
            onSelectionChange: changeSelection
        })
    );
}
