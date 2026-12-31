import type {
    ConvergenceStatus,
    OperationHistoryEntry,
    ReconciliationDiff,
    ReconciliationStatus,
    ReconciliationView
} from "@simulatorlife/autodev-core";
import React from "react";

import { SECTION_HEADING_CLASS } from "../layout/Heading.ts";
import { DETAIL_PANEL_CLASS } from "../layout/Panel.ts";
import { InstantDisplay } from "../ui/InstantDisplay.ts";
import { MUTED_META_CLASS, MUTED_TEXT_CLASS } from "../ui/text-classes.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_STATUS, NOT_OBSERVED_VALUE, StatusBadge, type StatusBadgeVariant } from "./StatusBadge.ts";

/**
How a saved setting compares with the one in use, in an operator's words.
*/
const SETTING_STATE = {
    converged: { status: "converged", label: "Up to date" },
    pending: { status: "pending", label: "Settings differ" },
    error: { status: "error", label: "Failed" },
    "not-observed": { status: NOT_OBSERVED_STATUS, label: NOT_OBSERVED_LABEL }
} as const satisfies Record<ConvergenceStatus, { readonly status: StatusBadgeVariant; readonly label: string }>;

/**
Whether one saved setting is the one in use. The hover title says why.
*/
export function ConvergenceBadge({
    convergence,
    explanation,
    lastError = null
}: {
    readonly convergence: ConvergenceStatus;
    readonly explanation?: string | undefined;
    readonly lastError?: string | null | undefined;
}): React.JSX.Element {
    const title = [explanation, lastError].filter(Boolean).join("\n");
    return React.createElement(StatusBadge, { ...SETTING_STATE[convergence], ...(title !== "" && { title }) });
}

const HISTORY_PANEL_CLASS = "mt-3 flex flex-col gap-2";
const HISTORY_ROW_CLASS = "flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-fg-muted";

/**
Render one reconciliation field. `null` means nobody knows it,
which must never render as an empty value that could read as "none".
*/
function fieldValue(value: React.ReactNode): React.ReactNode {
    return value ?? NOT_OBSERVED_VALUE;
}

/**
An instant the Runtime reported, or nothing when it reported none.

The two moments in this panel are moments like any other, so they are
rendered the way the Console renders a moment: read through the one owner,
rather than printed as the raw wire value.
*/
function instantField(value: string | null, label: string): React.ReactNode {
    return React.createElement(InstantDisplay, { value, label });
}

function historyRow(entry: OperationHistoryEntry): React.JSX.Element {
    const detail = [entry.reason, entry.actor].filter((part): part is string => typeof part === "string" && part.length > 0);
    return React.createElement(
        "li",
        {
            key: `${entry.timestamp}:${entry.action}`,
            className: HISTORY_ROW_CLASS,
            "data-history-outcome": entry.outcome
        },
        React.createElement("span", { className: "font-mono text-fg-secondary" }, entry.action),
        React.createElement(InstantDisplay, {
            value: entry.timestamp,
            label: "Operation time"
        }),
        React.createElement(
            "span",
            {
                className: entry.outcome === "ok" ? "text-success" : entry.outcome === "denied" ? "text-warning" : "text-error"
            },
            entry.outcome
        ),
        ...(detail.length === 0 ? [] : [React.createElement("span", { key: "detail" }, detail.join(" · "))])
    );
}

function settingVersions(status: ReconciliationStatus): React.JSX.Element {
    const rows = [
        ["Saved version", status.desiredGeneration],
        ["Version in use", status.observedGeneration],
        ["Last applied", instantField(status.lastApplyAt, "Last applied")],
        ["Last checked", instantField(status.lastObservationAt, "Last checked")],
        // A check that recorded no error is a known "none".
        ["Last error", status.lastError ?? (status.lastObservationAt === null ? null : "None")]
    ] as const;
    return React.createElement(
        "dl",
        {
            // The labels are short and the versions are long hashes, so the
            // label column takes only the width it needs.
            className: "mt-2 grid grid-cols-1 gap-x-3 gap-y-1 text-xs text-fg-muted sm:grid-cols-[max-content_1fr]"
        },
        ...rows.flatMap(([label, value]) => [
            React.createElement("dt", { key: `${label}-label`, className: MUTED_TEXT_CLASS }, label),
            React.createElement(
                "dd",
                {
                    key: `${label}-value`,
                    className: "font-mono text-fg-secondary break-all",
                    "data-field": label.toLowerCase().replaceAll(/\s+/gu, "-")
                },
                fieldValue(value)
            )
        ])
    );
}

function settingHistory(history: readonly OperationHistoryEntry[]): React.JSX.Element {
    if (history.length === 0) return React.createElement("p", { className: `mt-2 ${MUTED_META_CLASS}` }, "No changes recorded.");
    return React.createElement(
        "ul",
        { className: "m-0 mt-2 flex list-none flex-col gap-1 p-0" },
        ...history.slice(0, 10).map((entry) => historyRow(entry))
    );
}

/**
Whether a resource's saved settings are the ones in use. A failure shows its
error; the versions, times and past changes behind the verdict open on demand.

Absent evidence renders as the shared placeholder, never as an empty string
or a zero.
*/
export function ReconciliationPanel({
    status,
    history,
    diff
}: {
    readonly status: ReconciliationStatus;
    readonly history: readonly OperationHistoryEntry[];
    readonly diff?: ReconciliationDiff | undefined;
}): React.JSX.Element {
    return React.createElement(
        "div",
        { className: HISTORY_PANEL_CLASS, "data-feature": "reconciliation" },
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center gap-2" },
            React.createElement(ConvergenceBadge, { convergence: status.convergence }),
            React.createElement("p", { className: MUTED_META_CLASS }, status.explanation)
        ),
        status.lastError === null ? null : React.createElement("p", { className: "text-xs text-error", role: "status" }, status.lastError),
        diff === undefined ? null : React.createElement("p", { className: MUTED_META_CLASS, "data-field": "diff" }, diff.summary),
        React.createElement(
            "details",
            null,
            React.createElement("summary", { className: `cursor-pointer ${MUTED_META_CLASS}` }, "Versions and history"),
            settingVersions(status),
            settingHistory(history)
        )
    );
}

/**
A list page's use of {@link ReconciliationPanel}: nothing while the saved
settings are the ones in use, since each item's own page shows that.
*/
export function ReconciliationNotice({ reconciliation }: { readonly reconciliation: ReconciliationView }): React.JSX.Element | null {
    if (reconciliation.status.convergence === "converged") return null;
    return React.createElement(ReconciliationPanel, { status: reconciliation.status, history: reconciliation.history });
}

/**
A detail page's own section for {@link ReconciliationPanel}.
*/
export function ReconciliationSection({
    resource,
    reconciliation
}: {
    readonly resource: string;
    readonly reconciliation: ReconciliationView;
}): React.JSX.Element {
    const heading = "Applied settings";
    return React.createElement(
        "section",
        { className: DETAIL_PANEL_CLASS, "aria-label": heading, "data-section": `${resource}-reconciliation` },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, heading),
        React.createElement(ReconciliationPanel, { status: reconciliation.status, history: reconciliation.history })
    );
}
