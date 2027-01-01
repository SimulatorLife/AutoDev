/**
Shared file-change and commit attribution panel for Usage, Session, Task, and Goal views.

Renders source-confirmed commit counts, distinct files touched/changed,
added/modified/deleted/renamed breakdowns, available line-change totals with
explicit partial/unavailable/not-observed semantics, committed vs uncommitted
summaries, direct vs inclusive/delegated lineage, and bounded paginated evidence.
*/

import {
    type ChangeAttributionEvidenceItem,
    type ChangeAttributionScopeCounts,
    commitActor,
    type SessionChangeAttributionReport,
    type UsageCustomRange
} from "@simulatorlife/autodev-core";
import { type ColumnDef } from "@tanstack/react-table";
import React from "react";

import { StatCard } from "../../components/cards/StatCard.ts";
import { CALLOUT_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { LIST_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { Pagination } from "../../components/navigation/Pagination.ts";
import { StatGrid } from "../../components/panels/DetailGrid.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_VALUE } from "../../components/status/StatusBadge.ts";
import { Tag } from "../../components/status/Tag.ts";
import { DataTable, type DataTableFeatures } from "../../components/tables/DataTable.ts";
import { PathText } from "../../components/tables/PathText.ts";
import { CopyTextButton } from "../../components/ui/CopyTextButton.ts";
import { DiffCounts } from "../../components/ui/DiffCounts.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { ACTION_LINK_CLASS, MUTED_BODY_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { agentDetailHref, modelPath, providerPath } from "../../lib/routes.ts";

const COUNT_FORMATTER = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const PANEL_STACK_CLASS = "flex flex-col gap-3";
const MONO_XS_CLASS = "font-mono text-xs";

export interface ChangeAttributionPanelProperties {
    readonly report: SessionChangeAttributionReport | null;
    readonly title?: string | undefined;
    readonly unavailableMessage?: string | null | undefined;
    readonly showLineageBreakdown?: boolean | undefined;
    readonly showEvidenceTable?: boolean | undefined;
    readonly pageHrefFor?: ((offset: number) => string) | undefined;
    readonly range?: string | undefined;
    readonly customRange?: UsageCustomRange | undefined;
}

function formatCount(value: number): string {
    return COUNT_FORMATTER.format(value);
}

function formatCoverageCount(value: number, isPartial: boolean): string {
    return `${isPartial ? "≥ " : ""}${formatCount(value)}`;
}

function withCoverageLowerBound(value: React.ReactNode, isPartial: boolean): React.ReactNode {
    return isPartial ? React.createElement("span", null, "≥ ", value) : value;
}

/**
The line totals, in the colours a diff's lines are read in.
*/
function formatLineTotals(counts: ChangeAttributionScopeCounts, isPartial: boolean): { readonly value: React.ReactNode; readonly detail: string } {
    if (counts.lineMeasurementStatus === "complete" && counts.linesAdded !== null && counts.linesRemoved !== null) {
        return {
            value: withCoverageLowerBound(
                React.createElement(DiffCounts, {
                    parts: [
                        { value: counts.linesAdded, tone: "added", label: "Added lines" },
                        { value: counts.linesRemoved, tone: "removed", label: "Removed lines" }
                    ],
                    separator: " / "
                }),
                isPartial
            ),
            detail: "Complete text line measurement"
        };
    }
    if (counts.lineMeasurementStatus === "partial") {
        return {
            value: "Unavailable (partial)",
            detail: "Includes binary or unmeasurable diff; file and commit counts remain exact"
        };
    }
    if (counts.lineMeasurementStatus === "unavailable") {
        return {
            value: "Unavailable",
            detail: "Binary or unmeasurable changes only"
        };
    }
    // `none`: the attribution was read and holds no mutation to measure, so
    // zero lines changed is the measurement, not a missing one.
    return {
        value: "None",
        detail: "No line changes recorded"
    };
}

function formatItemLines(item: ChangeAttributionEvidenceItem): React.ReactNode {
    if (item.lineStatus === "measured" && item.linesAdded !== null && item.linesRemoved !== null) {
        return React.createElement(DiffCounts, {
            parts: [
                { value: item.linesAdded, tone: "added", label: "Added lines" },
                { value: item.linesRemoved, tone: "removed", label: "Removed lines" }
            ],
            separator: " / "
        });
    }
    if (item.lineStatus === "binary") return "Binary";
    return "Unavailable";
}

function lineageHref(range: string, customRange: UsageCustomRange | undefined, key: "taskId" | "sessionId", value: string): string {
    const parameters = new URLSearchParams({ range, [key]: value });
    if (range === "CUSTOM" && customRange) {
        parameters.set("startDate", customRange.startDate);
        parameters.set("endDate", customRange.endDate);
    }
    return `/usage?${parameters.toString()}`;
}

function renderScopeSummaryRow(label: string, counts: ChangeAttributionScopeCounts, isPartial: boolean): React.JSX.Element {
    const lines = formatLineTotals(counts, isPartial);
    const commitsText = `${formatCoverageCount(counts.commits, isPartial)} commits`;
    const filesText = `${formatCoverageCount(counts.distinctFilesTouched, isPartial)} distinct files`;
    const eventsText = `${formatCoverageCount(counts.mutationEvents, isPartial)} events`;
    const commitSplitText = `Committed: ${formatCoverageCount(counts.committedFilesChanged, isPartial)} · Uncommitted: ${formatCoverageCount(counts.uncommittedFilesTouched, isPartial)}`;
    const metrics = React.createElement(
        "div",
        { className: "flex flex-wrap items-center gap-3 text-fg-secondary" },
        React.createElement("span", null, commitsText),
        React.createElement("span", null, filesText),
        React.createElement("span", null, eventsText),
        React.createElement("span", null, "Lines: ", lines.value),
        React.createElement("span", null, commitSplitText)
    );
    return React.createElement(
        "div",
        {
            key: label,
            className: "flex flex-wrap items-center justify-between gap-2 rounded border border-border px-3 py-2 text-xs"
        },
        React.createElement("span", { className: "font-medium text-fg" }, label),
        metrics
    );
}

/**
A path breaks after a slash; only a file name longer than the column breaks
anywhere else.
*/
const PATH_CLASS = `${MONO_XS_CLASS} wrap-anywhere`;

function buildEvidenceColumns(
    range: string,
    customRange: UsageCustomRange | undefined
): ColumnDef<DataTableFeatures, ChangeAttributionEvidenceItem, unknown>[] {
    return [
        {
            id: "timestamp",
            header: "Time",
            cell: ({ row }) => React.createElement(InstantDisplay, { value: row.original.timestamp }),
            meta: { weight: 115 }
        },
        {
            id: "scope",
            header: "Scope",
            cell: ({ row }) => React.createElement(Tag, null, row.original.scopeRelation === "delegated" ? "Delegated" : "Direct"),
            meta: { weight: 110 }
        },
        {
            id: "operation",
            header: "Operation",
            cell: ({ row }) => React.createElement("span", { className: MONO_XS_CLASS }, row.original.operation)
        },
        {
            id: "target",
            header: "File / Commit",
            cell: ({ row }) => {
                const item = row.original;
                if (item.kind === "git_commit") {
                    const sha = item.commitSha ? item.commitSha.slice(0, 12) : NOT_OBSERVED_LABEL;
                    const filesLabel = item.filesChanged === null ? "" : ` (${formatCount(item.filesChanged)} files)`;
                    return React.createElement(
                        "span",
                        { className: "inline-flex flex-wrap items-center gap-2" },
                        React.createElement("span", { className: MONO_XS_CLASS }, `${sha}${filesLabel}`),
                        item.commitSha ? React.createElement(CopyTextButton, { value: item.commitSha, label: "commit SHA" }) : null
                    );
                }
                if (!item.path) return NOT_OBSERVED_VALUE;
                const current = React.createElement(PathText, { path: item.path, className: PATH_CLASS });
                return item.previousPath
                    ? React.createElement(
                          React.Fragment,
                          null,
                          React.createElement(PathText, { path: item.previousPath, className: PATH_CLASS }),
                          " → ",
                          current
                      )
                    : current;
            },
            // The path is what the row is about; the rest are one or two words.
            meta: { weight: 260 }
        },
        {
            id: "lines",
            header: "Lines",
            cell: ({ row }) => React.createElement("span", { className: MONO_XS_CLASS }, formatItemLines(row.original)),
            meta: { weight: 100 }
        },
        {
            id: "actor",
            header: "Actor",
            cell: ({ row }) => {
                const item = row.original;
                const { role, provider } = commitActor(item);
                return React.createElement(
                    "span",
                    { className: "text-xs" },
                    role ? React.createElement(EntityLink, { href: agentDetailHref(role) }, role) : NOT_OBSERVED_LABEL,
                    provider && " · ",
                    provider && React.createElement(EntityLink, { href: providerPath(provider) }, provider),
                    item.model && " · ",
                    item.model && React.createElement(EntityLink, { href: item.provider ? modelPath(item.provider, item.model) : null }, item.model)
                );
            },
            meta: { weight: 130 }
        },
        {
            id: "source",
            header: "Tool",
            cell: ({ row }) => React.createElement("span", { className: MONO_XS_CLASS }, row.original.tool),
            meta: { weight: 120 }
        },
        {
            id: "lineage",
            header: "Lineage",
            cell: ({ row }) => {
                const item = row.original;
                if (item.taskId) {
                    return React.createElement(
                        NavigationLink,
                        {
                            href: lineageHref(range, customRange, "taskId", item.taskId),
                            className: ACTION_LINK_CLASS
                        },
                        `Task ${item.taskId}`
                    );
                }
                if (item.sessionId) {
                    return React.createElement(
                        NavigationLink,
                        {
                            href: lineageHref(range, customRange, "sessionId", item.sessionId),
                            className: ACTION_LINK_CLASS
                        },
                        item.sessionId
                    );
                }
                return React.createElement("span", { className: MUTED_META_CLASS }, NOT_OBSERVED_VALUE);
            },
            meta: { weight: 130 }
        }
    ];
}

function renderPanelHeader(title: string, report: SessionChangeAttributionReport): React.JSX.Element {
    const coverageLabel = report.coverage.status === "partial" ? "Partial coverage" : "Source-confirmed";
    const boundedTag = report.coverage.truncated ? React.createElement(Tag, null, "Bounded window") : null;
    const tags = React.createElement("div", { className: "flex items-center gap-2" }, React.createElement(Tag, null, coverageLabel), boundedTag);
    return React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-2" },
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, title),
        tags
    );
}

function renderStatCards(totals: ChangeAttributionScopeCounts, isPartial: boolean): React.JSX.Element {
    const lineSummary = formatLineTotals(totals, isPartial);
    const commitsSubtitle =
        totals.partialCommits > 0
            ? `${formatCoverageCount(totals.partialCommits, isPartial)} partial commit diffs`
            : "Distinct commit objects created";
    const breakdownValue = withCoverageLowerBound(
        React.createElement(DiffCounts, {
            parts: [
                { value: totals.filesAdded, tone: "added", label: "Added files" },
                { value: totals.filesModified, tone: "modified", label: "Modified files" },
                { value: totals.filesDeleted, tone: "removed", label: "Deleted files" },
                { value: totals.filesRenamed, tone: "renamed", label: "Renamed files" }
            ]
        }),
        isPartial
    );
    const committedValue = `${formatCoverageCount(totals.committedFilesChanged, isPartial)} / ${formatCoverageCount(totals.uncommittedFilesTouched, isPartial)}`;

    const commitsCard = React.createElement(StatCard, {
        title: "Commits",
        value: formatCoverageCount(totals.commits, isPartial),
        subtitle: commitsSubtitle
    });
    const filesCard = React.createElement(StatCard, {
        title: "Distinct files touched",
        value: formatCoverageCount(totals.distinctFilesTouched, isPartial),
        subtitle: `${formatCoverageCount(totals.mutationEvents, isPartial)} verified mutation events`
    });
    const breakdownCard = React.createElement(StatCard, {
        title: "File breakdown",
        value: breakdownValue,
        subtitle: "Added · Modified · Deleted · Renamed"
    });
    const linesCard = React.createElement(StatCard, {
        title: "Lines changed",
        value: lineSummary.value,
        subtitle: lineSummary.detail
    });
    const commitSplitCard = React.createElement(StatCard, {
        title: "Committed vs uncommitted",
        value: committedValue,
        subtitle: "Distinct files in commits / uncommitted mutations"
    });

    return React.createElement(StatGrid, { columns: 5 }, commitsCard, filesCard, breakdownCard, linesCard, commitSplitCard);
}

function renderLineageRows(report: SessionChangeAttributionReport, isPartial: boolean): React.JSX.Element {
    return React.createElement(
        "div",
        { className: "flex flex-col gap-2" },
        renderScopeSummaryRow("Direct (this scope only)", report.direct, isPartial),
        renderScopeSummaryRow("Delegated (verified descendants)", report.delegated, isPartial),
        renderScopeSummaryRow("Inclusive (deduplicated union)", report.inclusive, isPartial)
    );
}

function renderEvidenceSection(
    report: SessionChangeAttributionReport,
    range: string,
    customRange: UsageCustomRange | undefined,
    pageHrefFor: ((offset: number) => string) | undefined
): React.JSX.Element {
    const columns = buildEvidenceColumns(range, customRange);
    const table = React.createElement(DataTable<ChangeAttributionEvidenceItem>, {
        columns,
        data: [...report.eventsPage.items],
        keyExtractor: (row) => row.eventId,
        emptyMessage: "No file-change or commit events in this scope."
    });
    const pagination =
        pageHrefFor && report.eventsPage.total > report.eventsPage.limit
            ? React.createElement(Pagination, {
                  total: report.eventsPage.total,
                  limit: report.eventsPage.limit,
                  offset: report.eventsPage.offset,
                  label: "File-change and commit evidence",
                  hrefForOffset: pageHrefFor
              })
            : null;
    return React.createElement("div", { className: PANEL_STACK_CLASS }, table, pagination);
}

export function ChangeAttributionPanel({
    report,
    title = "File-change & commit attribution",
    unavailableMessage = null,
    showLineageBreakdown = true,
    showEvidenceTable = true,
    pageHrefFor,
    range = "24H",
    customRange
}: ChangeAttributionPanelProperties): React.JSX.Element {
    if (!report || report.coverage.status === "unavailable") {
        return React.createElement(
            "section",
            { className: LIST_PANEL_CLASS, "data-change-attribution-panel": "unavailable" },
            React.createElement("h2", { className: SECTION_HEADING_CLASS }, title),
            React.createElement(
                "p",
                { className: CALLOUT_WARNING_CLASS, role: "status" },
                unavailableMessage ?? "Source-confirmed file-change and commit attribution is unavailable."
            )
        );
    }

    const totals = report.inclusive;
    const hasActivity = totals.commits > 0 || totals.distinctFilesTouched > 0 || totals.mutationEvents > 0;
    const emptyNotice = hasActivity ? null : React.createElement("p", { className: MUTED_BODY_CLASS }, "No file changes or commits in this scope.");
    const isPartial = report.coverage.status === "partial";
    const lineage = showLineageBreakdown ? renderLineageRows(report, isPartial) : null;
    const evidence = showEvidenceTable && report.eventsPage.items.length > 0 ? renderEvidenceSection(report, range, customRange, pageHrefFor) : null;
    const capturedPathsText = `Captured via ${report.coverage.capturedPaths.join("; ")}.`;
    const gapsText = report.coverage.gaps.length > 0 ? ` Uncovered surfaces: ${report.coverage.gaps.join(", ")}.` : "";
    const footer = React.createElement("p", { className: MUTED_META_CLASS }, capturedPathsText, gapsText);

    return React.createElement(
        "section",
        { className: LIST_PANEL_CLASS, "data-change-attribution-panel": report.coverage.status },
        React.createElement(
            "div",
            { className: PANEL_STACK_CLASS },
            renderPanelHeader(title, report),
            renderStatCards(totals, isPartial),
            lineage,
            emptyNotice,
            evidence,
            footer
        )
    );
}
