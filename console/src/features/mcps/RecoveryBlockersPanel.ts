import type { RecoveryDiagnosticsReportContract } from "@simulatorlife/autodev-core";
import React from "react";

import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { DETAIL_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_STATUS, StatusBadge, type StatusBadgeStatus } from "../../components/status/StatusBadge.ts";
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
    if (blockers === 0 && report.specializedTurns.status !== "observed") {
        return { status: NOT_OBSERVED_STATUS, label: "Turn recovery not observed" };
    }
    if (blockers === 0) return { status: "ready", label: "No recovery blockers" };
    return {
        status: "error",
        label: `${String(blockers)} recovery blocker${blockers === 1 ? "" : "s"}`
    };
}

function renderCoordinatorBlockers(report: RecoveryDiagnosticsReportContract): React.JSX.Element | null {
    const blocked = report.xacpxCoordinators.filter((entry) => entry.recoveryState !== "none");
    if (blocked.length === 0) return null;
    const items = blocked
        .slice(0, 12)
        .map((coordinator) =>
            React.createElement(
                "li",
                { key: coordinator.directoryHash, className: MUTED_META_CLASS },
                `${coordinator.coordinatorSession} — state: ${coordinator.recoveryState}; owner: ${coordinator.liveOwner ? "live" : "offline"}; tickets: ${String(coordinator.settledTickets ?? 0)}/${String(coordinator.recoveryTickets ?? 0)}; action: ${coordinator.recommendedAction}`
            )
        );
    return React.createElement(
        "div",
        { className: FLEX_COLUMN_GAP_2_CLASS },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Blocked XACPX coordinators"),
        React.createElement("ul", { className: FLEX_COLUMN_GAP_2_CLASS, "aria-label": "Blocked XACPX coordinators" }, ...items)
    );
}

function renderLeaseBlockers(report: RecoveryDiagnosticsReportContract): React.JSX.Element | null {
    const blocked = report.commandLeases.filter((lease) => lease.state === "unverifiable");
    if (blocked.length === 0) return null;
    const items = blocked
        .slice(0, 12)
        .map((lease) =>
            React.createElement(
                "li",
                { key: lease.workspaceKey, className: MUTED_META_CLASS },
                `${lease.workspaceKey} — state: ${lease.state}; settlement: ${lease.settlement}; holder: ${lease.isHolderAlive ? "alive" : "gone"}; ${lease.supervised ? "supervisor" : "command"}: ${lease.isCommandAlive ? "alive" : "gone"}`
            )
        );
    return React.createElement(
        "div",
        { className: FLEX_COLUMN_GAP_2_CLASS },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Blocked Commands workspace leases"),
        React.createElement("ul", { className: FLEX_COLUMN_GAP_2_CLASS, "aria-label": "Blocked Commands workspace leases" }, ...items)
    );
}

function renderSpecializedTurns(report: RecoveryDiagnosticsReportContract): React.JSX.Element {
    const { status, reservations } = report.specializedTurns;
    const details =
        status === "observed"
            ? `${String(reservations.length)} retained reservations`
            : status === "not_initialized"
              ? "Turn recovery has not been initialized."
              : "Turn recovery evidence could not be read.";
    return React.createElement(
        "div",
        { className: FLEX_COLUMN_GAP_2_CLASS },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Execution turn recovery"),
        React.createElement("p", { className: MUTED_BODY_CLASS }, details),
        reservations.length === 0
            ? null
            : React.createElement(
                  "ul",
                  { className: FLEX_COLUMN_GAP_2_CLASS, "aria-label": "Retained execution turns" },
                  ...reservations
                      .slice(0, 12)
                      .map((entry) =>
                          React.createElement(
                              "li",
                              { key: entry.id, className: MUTED_META_CLASS },
                              `${entry.id} — `,
                              React.createElement(EntityLink, { href: providerPath(entry.provider) }, entry.provider),
                              "/",
                              React.createElement(EntityLink, { href: modelPath(entry.provider, entry.model) }, entry.model),
                              `; state: ${entry.state}; supervisor: ${String(entry.supervisorPid ?? "none")}; action: ${entry.recommendedAction}`
                          )
                      )
              )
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
