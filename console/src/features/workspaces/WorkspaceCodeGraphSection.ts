import type { ControlApiWorkspaceCodeGraphStatusResponse, WorkspaceCodeGraphAnalysis, WorkspaceCodeGraphState } from "@simulatorlife/autodev-core";
import React from "react";

import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { DETAIL_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import { NOT_OBSERVED_STATUS, StatusBadge, type StatusBadgeVariant } from "../../components/status/StatusBadge.ts";
import { MUTED_META_CLASS, MUTED_TEXT_CLASS } from "../../components/ui/text-classes.ts";

export interface WorkspaceCodeGraphUnavailable {
    readonly code: string;
    readonly message: string;
}

export interface WorkspaceCodeGraphSectionProperties {
    readonly status?: ControlApiWorkspaceCodeGraphStatusResponse | null | undefined;
    readonly unavailable?: WorkspaceCodeGraphUnavailable | undefined;
}

const CODE_GRAPH_SECTION_NAME = "workspace-code-graph";

const STATE_BADGE: Readonly<Record<WorkspaceCodeGraphState, { readonly variant: StatusBadgeVariant; readonly label: string }>> = {
    unavailable: { variant: "unavailable", label: "Unavailable" },
    no_checkout: { variant: NOT_OBSERVED_STATUS, label: "No checkout" },
    not_built: { variant: NOT_OBSERVED_STATUS, label: "Not built" },
    indexing: { variant: "pending", label: "Indexing" },
    refreshing: { variant: "pending", label: "Refreshing" },
    failed: { variant: "error", label: "Failed" },
    ready: { variant: "ready", label: "Ready" }
};

function formatDurationMs(milliseconds: number): string {
    if (milliseconds < 1000) return `${String(Math.round(milliseconds))} ms`;
    const seconds = milliseconds / 1000;
    return seconds < 60 ? `${seconds.toFixed(1)} s` : `${(seconds / 60).toFixed(1)} min`;
}

function formatParserCoverage(analysis: WorkspaceCodeGraphAnalysis): string {
    const parts = [`${analysis.backend} backend`, `${String(analysis.nativeFilesUsed)} native`];
    if (analysis.nativeFilesFellBack > 0) parts.push(`${String(analysis.nativeFilesFellBack)} fallback`);
    if (analysis.parserDegradedFiles > 0) parts.push(`${String(analysis.parserDegradedFiles)} degraded`);
    return `${analysis.label} (${parts.join(", ")})`;
}

export function WorkspaceCodeGraphLoading(): React.JSX.Element {
    return React.createElement(
        "section",
        {
            className: DETAIL_PANEL_CLASS,
            "data-section": CODE_GRAPH_SECTION_NAME,
            "data-code-graph-state": "loading",
            "aria-busy": true
        },
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Code graph"),
        React.createElement("p", { className: `mt-3 ${MUTED_TEXT_CLASS}` }, "Loading code-graph status…")
    );
}

export function WorkspaceCodeGraphSection({ status, unavailable }: WorkspaceCodeGraphSectionProperties): React.JSX.Element {
    const resolvedState = unavailable === undefined ? (status?.state ?? "unavailable") : "unavailable";
    const badge = STATE_BADGE[resolvedState];

    const header = React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-3" },
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Code graph"),
        React.createElement(StatusBadge, {
            status: badge.variant,
            label: badge.label
        })
    );

    if (unavailable !== undefined) {
        return React.createElement(
            "section",
            {
                className: DETAIL_PANEL_CLASS,
                "data-section": CODE_GRAPH_SECTION_NAME,
                "data-code-graph-state": "unavailable"
            },
            header,
            React.createElement("p", { className: `mt-3 ${MUTED_TEXT_CLASS}` }, unavailable.message),
            React.createElement("p", { className: `mt-1 font-mono ${MUTED_META_CLASS}` }, unavailable.code)
        );
    }

    if (!status || status.state === "unavailable" || status.state === "no_checkout") {
        return React.createElement(
            "section",
            {
                className: DETAIL_PANEL_CLASS,
                "data-section": CODE_GRAPH_SECTION_NAME,
                "data-code-graph-state": resolvedState
            },
            header,
            React.createElement("p", { className: `mt-3 ${MUTED_TEXT_CLASS}` }, status?.message ?? "Code-graph status is unavailable."),
            status?.reason ? React.createElement("p", { className: `mt-1 font-mono ${MUTED_META_CLASS}` }, status.reason) : null
        );
    }

    const items: React.ReactNode[] = [];
    if (status.files !== undefined) {
        items.push(React.createElement(DetailValue, { key: "files", label: "Indexed files" }, String(status.files)));
    }
    if (status.analysis !== undefined) {
        items.push(React.createElement(DetailValue, { key: "analysis", label: "Parser coverage" }, formatParserCoverage(status.analysis)));
    }
    if (status.builtAt !== undefined) {
        items.push(React.createElement(DetailValue, { key: "builtAt", label: "Built at" }, status.builtAt));
    }
    if (status.buildMs !== undefined) {
        items.push(React.createElement(DetailValue, { key: "buildMs", label: "Build duration" }, formatDurationMs(status.buildMs)));
    }
    if (status.buildElapsedMs !== undefined) {
        items.push(React.createElement(DetailValue, { key: "buildElapsedMs", label: "Build elapsed" }, formatDurationMs(status.buildElapsedMs)));
    }
    if (status.progress !== undefined) {
        const progressLabel = `${String(status.progress.current)} / ${String(status.progress.total)}${
            status.progress.activity ? ` (${status.progress.activity})` : ""
        }`;
        items.push(React.createElement(DetailValue, { key: "progress", label: "Progress" }, progressLabel));
    }
    if (status.pendingChangedFiles !== undefined) {
        items.push(
            React.createElement(DetailValue, { key: "pendingChangedFiles", label: "Pending changed files" }, String(status.pendingChangedFiles))
        );
    }
    if (status.failure !== undefined) {
        items.push(
            React.createElement(
                DetailValue,
                {
                    key: "failure",
                    label: "Last failure",
                    rowClassName: "sm:col-span-2 lg:col-span-3"
                },
                `${status.failure.message} (${status.failure.at})`
            )
        );
    }

    return React.createElement(
        "section",
        {
            className: DETAIL_PANEL_CLASS,
            "data-section": CODE_GRAPH_SECTION_NAME,
            "data-code-graph-state": status.state
        },
        header,
        status.state === "not_built" && items.length === 0
            ? React.createElement(
                  "p",
                  { className: `mt-3 ${MUTED_TEXT_CLASS}` },
                  "The code graph has not been built yet. Indexing starts automatically on the first code-graph query."
              )
            : React.createElement(DetailGrid, { columns: 3, className: "mt-3" }, ...items)
    );
}
