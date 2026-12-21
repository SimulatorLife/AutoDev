/**
How the Console shows and edits the budgets a Playtesting grant caps and a
launch may lower. Both forms read one table, so a limit has one name and one
unit wherever an operator meets it.
*/
import {
    WORKSPACE_PLAYTESTING_LIMITS,
    WORKSPACE_PLAYTESTING_LIMITS_BOUNDS,
    WORKSPACE_PLAYTESTING_UNENFORCED_LIMITS,
    type WorkspacePlaytestingLimit,
    type WorkspacePlaytestingLimits
} from "@simulatorlife/autodev-core";
import React from "react";

import { TEXT_CONTROL_CLASS } from "../../components/ui/field-classes.ts";
import { MUTED_META_CLASS } from "../../components/ui/text-classes.ts";

interface LimitPresentation {
    readonly label: string;
    readonly unit: string | null;
    /**
  How many stored units make one displayed unit.
  */
    readonly scale: number;
}

const LIMIT_PRESENTATION: Readonly<Record<WorkspacePlaytestingLimit, LimitPresentation>> = {
    episodeCount: { label: "Episodes", unit: null, scale: 1 },
    wallTimeMs: { label: "Time per episode", unit: "seconds", scale: 1000 },
    inputsPerEpisode: { label: "Inputs per episode", unit: null, scale: 1 },
    toolCallsPerEpisode: { label: "Tool calls per episode", unit: null, scale: 1 },
    modelCostUsdCentsPerEpisode: { label: "Model cost per episode", unit: "US dollars", scale: 100 },
    artifactBytesPerEpisode: { label: "Evidence per episode", unit: "MiB", scale: 1024 * 1024 },
    launchAttemptsPerEpisode: { label: "Launch attempts per episode", unit: null, scale: 1 }
};

const NOT_ENFORCED_NOTE = "Recorded, not enforced yet";

function isUnenforced(limit: WorkspacePlaytestingLimit): boolean {
    return WORKSPACE_PLAYTESTING_UNENFORCED_LIMITS.includes(limit);
}

/**
The limits as one readable line each, with the ones nothing meters yet marked.
*/
export function playtestingLimitEntries(limits: WorkspacePlaytestingLimits): readonly { readonly label: string; readonly value: string }[] {
    return WORKSPACE_PLAYTESTING_LIMITS.map((limit) => {
        const { label, unit, scale } = LIMIT_PRESENTATION[limit];
        const amount = (limits[limit] / scale).toLocaleString("en-US", { maximumFractionDigits: 3 });
        const value = unit === null ? amount : `${amount} ${unit}`;
        return { label, value: isUnenforced(limit) ? `${value} · ${NOT_ENFORCED_NOTE.toLowerCase()}` : value };
    });
}

/**
The limits a form states, in stored units, or the label of the first field
that is empty or outside what it may ask for. Nothing is clamped.
*/
export function readPlaytestingLimits(
    form: FormData,
    maximum?: WorkspacePlaytestingLimits
): { readonly limits: WorkspacePlaytestingLimits } | { readonly invalid: string } {
    const limits: Partial<Record<WorkspacePlaytestingLimit, number>> = {};
    for (const limit of WORKSPACE_PLAYTESTING_LIMITS) {
        const { label, scale } = LIMIT_PRESENTATION[limit];
        const text = form.get(limit);
        const value = typeof text === "string" && text.trim().length > 0 ? Math.round(Number(text) * scale) : NaN;
        const [lowest, highest] = WORKSPACE_PLAYTESTING_LIMITS_BOUNDS[limit];
        if (!Number.isSafeInteger(value) || value < lowest || value > (maximum?.[limit] ?? highest)) return { invalid: label };
        limits[limit] = value;
    }
    return { limits: limits as WorkspacePlaytestingLimits };
}

function PlaytestingLimitField({
    limit,
    value,
    maximum,
    disabled
}: {
    readonly limit: WorkspacePlaytestingLimit;
    readonly value: number;
    readonly maximum: number;
    readonly disabled: boolean;
}): React.JSX.Element {
    const { label, unit, scale } = LIMIT_PRESENTATION[limit];
    const [lowest] = WORKSPACE_PLAYTESTING_LIMITS_BOUNDS[limit];
    return React.createElement(
        "label",
        { className: `flex min-w-0 flex-col gap-1 ${MUTED_META_CLASS}` },
        unit === null ? label : `${label} (${unit})`,
        React.createElement("input", {
            className: TEXT_CONTROL_CLASS,
            type: "number",
            name: limit,
            defaultValue: String(value / scale),
            min: lowest / scale,
            max: maximum / scale,
            step: scale === 1 ? 1 : "any",
            required: true,
            disabled,
            autoComplete: "off"
        }),
        isUnenforced(limit) ? React.createElement("span", null, NOT_ENFORCED_NOTE) : null
    );
}

/**
One field per limit. A launch passes the grant's limits as `maximum`; the
grant form is bounded only by what the product allows.
*/
export function PlaytestingLimitFields({
    limits,
    maximum,
    disabled = false
}: {
    readonly limits: WorkspacePlaytestingLimits;
    readonly maximum?: WorkspacePlaytestingLimits | undefined;
    readonly disabled?: boolean | undefined;
}): React.JSX.Element {
    const fields = WORKSPACE_PLAYTESTING_LIMITS.map((limit) =>
        React.createElement(PlaytestingLimitField, {
            key: limit,
            limit,
            value: limits[limit],
            maximum: maximum?.[limit] ?? WORKSPACE_PLAYTESTING_LIMITS_BOUNDS[limit][1],
            disabled
        })
    );
    return React.createElement("div", { className: "grid gap-3 sm:grid-cols-2 lg:grid-cols-3" }, ...fields);
}
