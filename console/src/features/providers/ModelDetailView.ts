import {
    type ControlApiModelRecord,
    type ControlApiProviderRecord,
    type ControlApiRuntimeResponse,
    PROVIDER_ROLES
} from "@simulatorlife/autodev-core";
import React from "react";

import { ENTITY_EYEBROW_CLASS, EntityTitle, SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PageBody } from "../../components/layout/PageBody.ts";
import { DETAIL_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { LiveCountRefresh } from "../../components/navigation/LiveCountRefresh.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import { ControlFailureNotice } from "../../components/status/ControlFailureNotice.ts";
import { ConvergenceBadge } from "../../components/status/ConvergenceBadge.ts";
import { NOT_OBSERVED_STATUS, StatusBadge } from "../../components/status/StatusBadge.ts";
import { ACTION_LINK_CLASS, ENTITY_LINK_CLASS, MUTED_META_CLASS, MUTED_TEXT_CLASS } from "../../components/ui/text-classes.ts";
import { modelPath, providerPath } from "../../lib/routes.ts";
import { liveAgentCountValue, liveAgentRoleBreakdown } from "../live-agent-count.ts";
import { ModelToggle } from "./ModelToggle.ts";
import { providerModelAvailability, type ProviderModelDiscoveryState } from "./provider-model-discovery.ts";
import { ProviderModelAvailabilityBadge } from "./ProviderModelAvailabilityBadge.ts";

export interface ModelDetailViewProperties {
    readonly model: ControlApiModelRecord;
    /**
  The owning provider's record, or `null` when Providers is unavailable.
  */
    readonly provider: ControlApiProviderRecord | null;
    readonly modelDiscovery: ProviderModelDiscoveryState;
    readonly runtime?: ControlApiRuntimeResponse | undefined;
    readonly controlFailed?: boolean | undefined;
}

/**
Read-only provider role state; the provider's own toggles live on its pages.
*/
function ProviderRoleState({ provider }: { readonly provider: ControlApiProviderRecord | null }): React.JSX.Element {
    if (provider === null) {
        return React.createElement(StatusBadge, {
            status: NOT_OBSERVED_STATUS
        });
    }
    return React.createElement(
        "span",
        { className: "flex flex-wrap gap-2" },
        ...PROVIDER_ROLES.map((role) => {
            const assignment = provider.roles[role];
            const isDisabled = assignment.priority === "disabled";
            return React.createElement(StatusBadge, {
                key: role,
                status: isDisabled ? "unavailable" : "valid",
                label: `${role}: ${isDisabled ? "Disabled" : `P${assignment.priority}`}`
            });
        })
    );
}

export function ModelDetailView({ model, provider, modelDiscovery, runtime, controlFailed }: ModelDetailViewProperties): React.JSX.Element {
    const availability = providerModelAvailability(modelDiscovery, model.provider, model.id);
    const modelUsageHref = `/usage?${new URLSearchParams({ model: model.id, provider: model.provider })}`;
    const modelIdentity = React.createElement(
        "div",
        null,
        React.createElement(
            "p",
            {
                className: ENTITY_EYEBROW_CLASS
            },
            "Model"
        ),
        React.createElement(EntityTitle, undefined, model.id),
        model.displayName === null ? null : React.createElement("p", { className: `mt-1 ${MUTED_TEXT_CLASS}` }, model.displayName)
    );
    const usageLink = React.createElement(
        NavigationLink,
        {
            href: modelUsageHref,
            className: ACTION_LINK_CLASS
        },
        "View usage"
    );
    const modelHeader = React.createElement("div", { className: "flex flex-wrap items-start justify-between gap-4" }, modelIdentity, usageLink);
    const enablementToggle = React.createElement(ModelToggle, {
        provider: model.provider,
        model: model.id,
        enablement: model.enablement,
        returnTo: modelPath(model.provider, model.id)
    });
    const convergenceBadge = React.createElement(ConvergenceBadge, {
        convergence: model.enablement.convergence.convergence,
        explanation: model.enablement.convergence.explanation,
        desiredGeneration: model.enablement.convergence.desiredGeneration,
        observedGeneration: model.enablement.convergence.observedGeneration,
        lastError: model.enablement.convergence.lastError
    });
    // Desired-vs-actual state for the toggle above, kept separate from the
    // toggle itself so "the model is enabled" and "we have observed that
    // enablement converge" stay two independently evidenced statements.
    const convergenceValue = React.createElement(DetailValue, { label: "Convergence" }, convergenceBadge);
    const enablementGrid = React.createElement(DetailGrid, { columns: 2, className: "mt-4" }, convergenceValue);
    const providerLink = React.createElement(
        NavigationLink,
        {
            href: providerPath(model.provider),
            className: `text-fg ${ENTITY_LINK_CLASS}`
        },
        model.provider
    );
    const providerValue = React.createElement(DetailValue, { label: "Provider" }, providerLink);
    const tiersValue = React.createElement(DetailValue, { label: "Tiers" }, model.tiers.length === 0 ? "Not mapped" : model.tiers.join(", "));
    const activeAgentsValue = React.createElement(
        DetailValue,
        { label: "Active agents" },
        React.createElement(
            "span",
            {
                title: liveAgentRoleBreakdown(runtime?.liveAgents, "byModelRole", `${model.provider}/${model.id}`)
            },
            liveAgentCountValue(runtime?.liveAgents, "byModel", `${model.provider}/${model.id}`)
        )
    );
    const providerRolesValue = React.createElement(DetailValue, { label: "Provider roles" }, React.createElement(ProviderRoleState, { provider }));
    const routingGrid = React.createElement(DetailGrid, { columns: 2 }, providerValue, tiersValue, activeAgentsValue, providerRolesValue);
    return React.createElement(
        PageBody,
        { feature: "model-detail" },
        React.createElement(LiveCountRefresh),
        React.createElement("section", { className: DETAIL_PANEL_CLASS }, modelHeader),
        controlFailed ? React.createElement(ControlFailureNotice) : null,
        React.createElement(
            "section",
            { className: DETAIL_PANEL_CLASS, "data-section": "model-enablement" },
            React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Enablement"),
            React.createElement(ProviderModelAvailabilityBadge, { availability }),
            enablementToggle,
            enablementGrid,
            React.createElement(
                "p",
                { className: `mt-3 ${MUTED_META_CLASS}` },
                "A disabled model is skipped for every tier listed below; requests that name it directly are rejected."
            )
        ),
        React.createElement(
            "section",
            { className: DETAIL_PANEL_CLASS, "data-section": "model-routing" },
            React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Routing"),
            routingGrid
        )
    );
}
