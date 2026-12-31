import type { UsageFilterOptions, UsageFilterSelection } from "@simulatorlife/autodev-core";
import React from "react";

import { FilterBar } from "../../components/filters/FilterBar.ts";
import { AutoSubmitSelectField } from "../../components/forms/AutoSubmitSelectField.ts";
import { SelectField } from "../../components/forms/SelectField.ts";
import { TextField } from "../../components/forms/TextField.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { NOT_OBSERVED_LABEL } from "../../components/status/StatusBadge.ts";
import { FIELD_GROUP_CLASS, TEXT_CONTROL_CLASS } from "../../components/ui/field-classes.ts";
import { ACTION_LINK_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import type { WorkspaceIdentityLabel } from "../../lib/observed-project-context.ts";

export interface UsageFilterBarProperties {
    readonly selection: UsageFilterSelection;
    readonly filterOptions: UsageFilterOptions | undefined;
    readonly isActiveSessions: boolean;
    /**
    The session, goal or task the page is scoped to, when it is.
    */
    readonly searchValue: string;
    /**
    Set only while the page is about one record. The fleet filters do not
    narrow a single record, so they give way to the link that leaves it.
    */
    readonly clearSearch: Readonly<{ href: string; label: string }> | null;
    readonly todayUtc: string;
    readonly workspaceLabels: ReadonlyMap<string, WorkspaceIdentityLabel>;
}

function renderFilterSelect(
    name: "workspace" | "provider" | "model" | "agent" | "skill",
    label: string,
    // `undefined` while the telemetry read is still in flight; `null` once the
    // read returned without reporting this dimension.
    options: readonly string[] | null | undefined,
    selected: readonly string[],
    workspaceLabels?: ReadonlyMap<string, WorkspaceIdentityLabel>
): React.JSX.Element {
    if (options === null || options === undefined) {
        const isPending = options === undefined;
        return React.createElement(
            "div",
            { className: FIELD_GROUP_CLASS },
            React.createElement(SelectField, {
                name: `${name}-unobserved`,
                label: `${label}:`,
                options: [{ value: "", label: isPending ? "Loading" : NOT_OBSERVED_LABEL }],
                disabled: true,
                // The control is not broken, so it says why it is unusable: either
                // the telemetry read has not returned yet, or it returned without
                // reporting this dimension.
                disabledReason: isPending
                    ? `The telemetry read is still loading, so ${label.toLowerCase()} options are not available yet.`
                    : `No ${label.toLowerCase()} options were found, so this filter cannot narrow the results. The telemetry source has not reported this dimension.`,
                dataAttributes: { "data-filter-options-observed": isPending ? "pending" : "false" }
            }),
            ...selected.map((value) =>
                React.createElement("input", {
                    key: value,
                    type: "hidden",
                    name,
                    value
                })
            ),
            React.createElement(
                "span",
                { className: MUTED_META_CLASS },
                selected.length > 0
                    ? `Selected: ${selected.map((id) => workspaceLabels?.get(id)?.label ?? id).join(", ")}`
                    : "No selection is active."
            )
        );
    }

    const values = [...new Set([...options, ...selected])];
    const selectedValues = selected.length === 0 ? [""] : selected;
    return React.createElement(
        "div",
        { className: FIELD_GROUP_CLASS },
        React.createElement(SelectField, {
            name,
            label: `${label}:`,
            multiple: true,
            defaultValue: selectedValues,
            options: [{ value: "", label: "All" }, ...values.map((value) => ({ value, label: workspaceLabels?.get(value)?.label ?? value }))],
            dataAttributes: { "data-filter-options-observed": "true" }
        })
    );
}

/**
Render the non-Active-Sessions scope controls: the custom-date disclosure
when the scope's own meta line otherwise. Split out of `UsageView` so the
scope ternary's internal branching (open state, date bounds) does not add
to that function's cognitive complexity.
*/
function renderScopeMeta(selection: UsageFilterSelection, isActiveSessions: boolean, todayUtc: string): React.JSX.Element {
    if (isActiveSessions) {
        return React.createElement("span", { className: MUTED_META_CLASS }, "Live Runtime state, not a time range.");
    }

    return React.createElement(
        "details",
        {
            className: `flex min-w-0 flex-wrap items-center gap-2 ${MUTED_META_CLASS}`,
            open: selection.range === "CUSTOM"
        },
        React.createElement("summary", { className: "cursor-pointer" }, "Custom dates"),
        React.createElement(
            "label",
            { className: FIELD_GROUP_CLASS },
            React.createElement("span", null, "From (UTC):"),
            React.createElement("input", {
                type: "date",
                name: "startDate",
                defaultValue: selection.customRange?.startDate ?? "",
                max: selection.customRange?.endDate ?? todayUtc,
                "aria-label": "Custom range start date",
                className: TEXT_CONTROL_CLASS
            })
        ),
        React.createElement(
            "label",
            { className: FIELD_GROUP_CLASS },
            React.createElement("span", null, "To (UTC):"),
            React.createElement("input", {
                type: "date",
                name: "endDate",
                defaultValue: selection.customRange?.endDate ?? "",
                min: selection.customRange?.startDate,
                max: todayUtc,
                "aria-label": "Custom range end date",
                className: TEXT_CONTROL_CLASS
            })
        ),
        React.createElement("span", null, "Custom range accepts up to 90 days; current telemetry retention is about 30 days.")
    );
}

/**
Render the historical filter controls (workspace/provider/model/agent/skill)
or the Active-Sessions explainer in their place. Split out of `UsageView`
so the five `renderFilterSelect` call sites do not add to that function's
cognitive complexity.
*/
function renderFilterControls(
    isActiveSessions: boolean,
    filterOptions: UsageFilterOptions | undefined,
    selectedValues: UsageFilterSelection["values"],
    workspaceLabels: ReadonlyMap<string, WorkspaceIdentityLabel>
): React.JSX.Element {
    if (isActiveSessions) {
        // These dimensions narrow a historical telemetry query. The Runtime's live
        // projection knows none of them, so offering the controls here would be
        // offering filters that cannot change the reading below them.
        return React.createElement(
            "span",
            { className: MUTED_META_CLASS },
            "Workspace, provider, model, role, and skill filters do not narrow live session state."
        );
    }

    return React.createElement(
        "div",
        { className: "contents" },
        renderFilterSelect("workspace", "Workspace", filterOptions?.workspace, selectedValues.workspace ?? [], workspaceLabels),
        renderFilterSelect("provider", "Provider", filterOptions?.provider, selectedValues.provider ?? []),
        renderFilterSelect("model", "Requested model", filterOptions?.model, selectedValues.model ?? []),
        renderFilterSelect("agent", "Agent / role", filterOptions?.agent, selectedValues.agent ?? []),
        renderFilterSelect("skill", "Skill", filterOptions?.skill, selectedValues.skill ?? [])
    );
}

export function UsageFilterBar({
    selection,
    filterOptions,
    isActiveSessions,
    searchValue,
    clearSearch,
    todayUtc,
    workspaceLabels
}: UsageFilterBarProperties): React.JSX.Element {
    const scopeSelect = React.createElement(isActiveSessions ? AutoSubmitSelectField : SelectField, {
        name: "range",
        // Not "Time range": this control now holds a selection that is
        // not a time range, and a label that promises only a window
        // would misdescribe one of its own options.
        label: "Usage scope:",
        defaultValue: selection.range,
        options: [
            { value: "ACTIVE_SESSIONS", label: "Active sessions" },
            { value: "24H", label: "Last 24 hours" },
            { value: "7D", label: "Last 7 days" },
            { value: "1M", label: "Last 30 days" },
            { value: "3M", label: "Last 90 days" },
            { value: "CUSTOM", label: "Custom range" }
        ]
    });
    const rangeField = React.createElement("div", { className: FIELD_GROUP_CLASS }, scopeSelect);
    const rangeAndMeta = React.createElement(
        "div",
        { className: "flex min-w-0 flex-wrap gap-3 items-center" },
        rangeField,
        renderScopeMeta(selection, isActiveSessions, todayUtc)
    );
    const searchInput = React.createElement(TextField, {
        id: "usage-session-id",
        name: "sessionId",
        label: "Search:",
        hideLabel: true,
        defaultValue: searchValue,
        placeholder: "Search session, goal, task, workspace, provider, model, role…",
        maxLength: 128,
        className: "min-w-48 basis-56",
        testId: "usage-session-id"
    });
    const clearSearchLink =
        clearSearch === null
            ? null
            : React.createElement(
                  NavigationLink,
                  {
                      href: clearSearch.href,
                      className: ACTION_LINK_CLASS,
                      dataAttributes: { "data-usage-clear-session": "true" }
                  },
                  clearSearch.label
              );
    const additionalFilters = clearSearch === null ? renderFilterControls(isActiveSessions, filterOptions, selection.values, workspaceLabels) : null;

    return React.createElement(
        FilterBar,
        {
            label: "Usage filters",
            action: "/usage",
            submitTestId: "usage-apply",
            submitMode: isActiveSessions ? "on-change" : "explicit"
        },
        rangeAndMeta,
        React.createElement("input", { type: "hidden", name: "lookup", value: "1" }),
        searchInput,
        clearSearchLink,
        additionalFilters
    );
}
