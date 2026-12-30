import type { ControlApiProviderRecord } from "@simulatorlife/autodev-core";
import React from "react";

import { namedAfterVisible } from "../../components/ui/accessible-name.ts";
import { StatePillButton } from "../../components/ui/state-pill.ts";

/**
The one enable/disable control for a provider.

Disabling preserves every priority, model and limit, so re-enabling restores
the configuration. The control never applies optimistic state: the page that
renders after the redirect shows the Runtime-confirmed value.
*/
export function ProviderEnablementControl({
    provider,
    returnTo
}: {
    readonly provider: Pick<ControlApiProviderRecord, "id" | "disabled">;
    readonly returnTo: string;
}): React.JSX.Element {
    const label = provider.disabled ? "Disabled" : "Enabled";
    const action = provider.disabled
        ? `Enable provider ${provider.id}, restoring its roles, models and limits`
        : `Disable provider ${provider.id}, preserving its roles, models and limits`;
    return React.createElement(
        // A write surface inside a table cell is a group of controls rather
        // than a landmark: the operator finds it in the cell, and an
        // anonymous landmark for every row is a list of names that name nothing.
        "form",
        {
            role: "group",
            method: "POST",
            action: `/api/providers/${encodeURIComponent(provider.id)}`,
            className: "inline-flex",
            "data-enablement-form": "provider"
        },
        React.createElement("input", { type: "hidden", name: "provider", value: provider.id }),
        React.createElement("input", { type: "hidden", name: "disabled", value: String(!provider.disabled) }),
        React.createElement("input", { type: "hidden", name: "returnTo", value: returnTo }),
        React.createElement(StatePillButton, {
            state: provider.disabled ? "off" : "on",
            label,
            accessibleName: namedAfterVisible(label, action),
            disabled: false,
            kind: "provider",
            target: provider.id,
            status: provider.disabled ? "disabled" : "enabled",
            unavailable: false
        })
    );
}
