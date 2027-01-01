import type { RecoveryDiagnosticsReportContract } from "@simulatorlife/autodev-core";
import React from "react";

import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { DETAIL_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_STATUS, StatusBadge, type StatusBadgeStatus } from "../../components/status/StatusBadge.ts";
import { InlineCodeText } from "../../components/ui/InlineCodeText.ts";
import { MUTED_BODY_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { modelPath, providerPath } from "../../lib/routes.ts";

const FLEX_COLUMN_GAP_2_CLASS = "flex flex-col gap-2";

export interface RecoveryBlockersPanelProperties {
    readonly report: RecoveryDiagnosticsReportContract | null;
}

function recoveryStatus(report: RecoveryDiagnosticsReportContract | null): {
    readonly status: StatusBadgeStatus;
    readonly label: string;
} {
    if (report === null) return { status: NOT_OBSERVED_STATUS, label: NOT_OBSERVED_LABEL };
    const specializedBlockers = report.specializedTurns.reservations.filter((entry) => entry.state === "unverified").length;
    const blockers = report.summary.blockedCoordinators + report.summary.blockedCommandLeases + specializedBlockers;
    if (
        blockers === 0 &&
        (report.commandLeaseRoots === null ||
            report.commandLeaseRoots.some((root) => root.status === "unreadable") ||
            report.commandLeaseRoots.every((root) => root.status !== "observed"))
    ) {
        return { status: NOT_OBSERVED_STATUS, label: "Command lease recovery only partly known" };
    }
    if (blockers === 0 && report.specializedTurns.status !== "observed") {
        return { status: NOT_OBSERVED_STATUS, label: "Turn recovery unknown" };
    }
    if (blockers === 0) return { status: "ready", label: "No recovery blockers" };
    return {
        status: "error",
        label: `${String(blockers)} recovery blocker${blockers === 1 ? "" : "s"}`
    };
}

const RETAINED_DETAIL_PREVIEW_LIMIT = 12;

function renderRetainedList<T>(
    entries: readonly T[],
    name: string,
    label: string,
    singularItemLabel: string,
    renderEntry: (entry: T) => React.ReactNode
): React.ReactNode {
    if (entries.length === 0) return null;

    const preview = entries.slice(0, RETAINED_DETAIL_PREVIEW_LIMIT);
    const additional = entries.slice(RETAINED_DETAIL_PREVIEW_LIMIT);
    const additionalLabel = `Show ${additional.length} more retained ${singularItemLabel}${additional.length === 1 ? "" : "s"}`;
    const renderItems = (items: readonly T[], suffix: string, listLabel: string): React.JSX.Element => {
        const renderedItems = items.map(renderEntry);
        return React.createElement(
            "ul",
            {
                className: FLEX_COLUMN_GAP_2_CLASS,
                "aria-label": listLabel,
                "data-retained-list": `${name}-${suffix}`
            },
            ...renderedItems
        );
    };

    return React.createElement(
        React.Fragment,
        null,
        renderItems(preview, "preview", `${label} preview`),
        additional.length === 0
            ? null
            : React.createElement(
                  "details",
                  { className: FLEX_COLUMN_GAP_2_CLASS, "data-retained-expansion": name },
                  React.createElement(
                      "summary",
                      {
                          className: "cursor-pointer rounded text-sm text-fg-secondary"
                      },
                      additionalLabel
                  ),
                  renderItems(additional, "additional", `${label} additional retained details`)
              )
    );
}

function renderCoordinatorEntry(coordinator: RecoveryDiagnosticsReportContract["xacpxCoordinators"][number]): React.ReactNode {
    return React.createElement(
        "li",
        { key: coordinator.directoryHash, className: MUTED_META_CLASS },
        `${coordinator.coordinatorSession} — state: ${coordinator.recoveryState}; owner: ${coordinator.liveOwner ? "live" : "offline"}; tickets: ${String(coordinator.settledTickets ?? 0)}/${String(coordinator.recoveryTickets ?? 0)}; action: `,
        React.createElement(InlineCodeText, { text: coordinator.recommendedAction })
    );
}

function renderLeaseEntry(lease: RecoveryDiagnosticsReportContract["commandLeases"][number]): React.ReactNode {
    return React.createElement(
        "li",
        { key: `${String(lease.rootIndex)}:${lease.workspaceKey}`, className: MUTED_META_CLASS },
        `Root ${String(lease.rootIndex)}: ${lease.workspaceKey} — state: ${lease.state}; process evidence: ${lease.processEvidence}; settlement: ${lease.settlement}; holder: ${lease.holder === null ? "unknown" : lease.isHolderAlive ? "alive" : "gone"}; ${lease.supervised ? "supervisor" : "command"}: ${lease.command === null ? "not recorded" : lease.isCommandAlive ? "alive" : "gone"}`
    );
}

function renderTurnEntry(entry: RecoveryDiagnosticsReportContract["specializedTurns"]["reservations"][number]): React.ReactNode {
    return React.createElement(
        "li",
        { key: entry.id, className: MUTED_META_CLASS },
        `${entry.id} — `,
        React.createElement(EntityLink, { href: providerPath(entry.provider) }, entry.provider),
        "/",
        React.createElement(EntityLink, { href: modelPath(entry.provider, entry.model) }, entry.model),
        `; state: ${entry.state}; supervisor: ${String(entry.supervisorPid ?? "none")}; action: `,
        React.createElement(InlineCodeText, { text: entry.recommendedAction })
    );
}

function renderCoordinatorBlockers(report: RecoveryDiagnosticsReportContract): React.JSX.Element | null {
    const blocked = report.xacpxCoordinators.filter((entry) => entry.recoveryState !== "none");
    if (blocked.length === 0 && report.summary.blockedCoordinators === 0) return null;
    const retainedPreviewCount = Math.min(blocked.length, RETAINED_DETAIL_PREVIEW_LIMIT);
    const retainedSummary = `Showing ${retainedPreviewCount} of ${blocked.length} retained blocked XACPX coordinator details; ${report.summary.blockedCoordinators} blocked coordinators reported.`;
    const retainedDetails = renderRetainedList(
        blocked,
        "coordinators",
        "Blocked XACPX coordinators",
        "blocked XACPX coordinator detail",
        renderCoordinatorEntry
    );
    return React.createElement(
        "div",
        { className: FLEX_COLUMN_GAP_2_CLASS },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Blocked XACPX coordinators"),
        React.createElement("p", { className: MUTED_BODY_CLASS, "data-retained-count": "coordinators" }, retainedSummary),
        retainedDetails
    );
}

function renderLeaseBlockers(report: RecoveryDiagnosticsReportContract): React.JSX.Element | null {
    const blocked = report.commandLeases.filter((lease) => lease.processEvidence === "unresolved");
    if (blocked.length === 0 && report.summary.blockedCommandLeases === 0) return null;
    const retainedPreviewCount = Math.min(blocked.length, RETAINED_DETAIL_PREVIEW_LIMIT);
    const retainedSummary = `Showing ${retainedPreviewCount} of ${blocked.length} retained unresolved Command workspace lease details; ${report.summary.blockedCommandLeases} blocked command leases reported.`;
    const retainedDetails = renderRetainedList(
        blocked,
        "leases",
        "Blocked Commands workspace leases",
        "unresolved Command workspace lease detail",
        renderLeaseEntry
    );
    return React.createElement(
        "div",
        { className: FLEX_COLUMN_GAP_2_CLASS },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Blocked Commands workspace leases"),
        React.createElement("p", { className: MUTED_BODY_CLASS, "data-retained-count": "leases" }, retainedSummary),
        retainedDetails
    );
}

function renderCommandLeaseRoots(report: RecoveryDiagnosticsReportContract): React.JSX.Element {
    const summaries = report.commandLeaseRoots?.map((root) => {
        const detail =
            root.status === "observed"
                ? `${String(root.active)} active, ${String(root.unresolved)} unresolved, ${String(root.notLaunched)} proven not launched, ${String(root.settled)} verified process settled`
                : root.status === "absent"
                  ? "No retained run directory"
                  : "Could not be read safely";
        return React.createElement("li", { key: root.rootIndex, className: MUTED_META_CLASS }, `Run root ${String(root.rootIndex)}: ${detail}.`);
    });
    return React.createElement(
        "div",
        { className: FLEX_COLUMN_GAP_2_CLASS },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Command lease coverage"),
        summaries === undefined
            ? React.createElement("p", { className: MUTED_BODY_CLASS }, "Configured command state roots could not be verified.")
            : React.createElement("ul", { "aria-label": "Command state folders" }, ...summaries),
        React.createElement("p", { className: MUTED_BODY_CLASS }, "Process settlement is not a terminal MCP command-task receipt.")
    );
}

function renderSpecializedTurns(report: RecoveryDiagnosticsReportContract): React.JSX.Element {
    const { status, reservations } = report.specializedTurns;
    const retainedDetails = renderRetainedList(reservations, "turns", "Retained execution turns", "execution turn reservation", renderTurnEntry);
    const retainedPreviewCount = Math.min(reservations.length, RETAINED_DETAIL_PREVIEW_LIMIT);
    const details =
        status === "observed"
            ? `Showing ${retainedPreviewCount} of ${reservations.length} retained execution turn reservations; the report does not state whether more exist.`
            : status === "not_initialized"
              ? "Turn recovery has not been initialized."
              : "Turn recovery evidence could not be read.";
    return React.createElement(
        "div",
        { className: FLEX_COLUMN_GAP_2_CLASS },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Execution turn recovery"),
        React.createElement("p", { className: MUTED_BODY_CLASS }, details),
        retainedDetails
    );
}

function renderRecoveryDetails(report: RecoveryDiagnosticsReportContract): React.JSX.Element {
    const coordinatorCounts = `${String(report.summary.blockedCoordinators)} / ${String(report.summary.totalCoordinators)}`;
    const leaseCounts = `${String(report.summary.blockedCommandLeases)} / ${String(report.summary.totalCommandLeases)}`;
    return React.createElement(
        React.Fragment,
        null,
        React.createElement(
            DetailGrid,
            { columns: 4 },
            React.createElement(DetailValue, { label: "Blocked XACPX coordinators" }, coordinatorCounts),
            React.createElement(DetailValue, { label: "Blocked command leases" }, leaseCounts)
        ),
        renderCoordinatorBlockers(report),
        renderCommandLeaseRoots(report),
        renderLeaseBlockers(report),
        renderSpecializedTurns(report)
    );
}

export function RecoveryBlockersPanel({ report }: RecoveryBlockersPanelProperties): React.JSX.Element {
    const verdict = recoveryStatus(report);
    return React.createElement(
        "section",
        {
            className: `${DETAIL_PANEL_CLASS} flex flex-col gap-4`,
            "aria-labelledby": "recovery-blockers-heading",
            "data-recovery-blockers-status": verdict.label
        },
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center justify-between gap-3" },
            React.createElement("h2", { id: "recovery-blockers-heading", className: SECTION_HEADING_CLASS }, "Execution Recovery Diagnostics"),
            React.createElement(StatusBadge, verdict)
        ),
        report === null
            ? React.createElement("p", { className: MUTED_BODY_CLASS }, "Recovery diagnostics could not be read from the Control API.")
            : renderRecoveryDetails(report)
    );
}
