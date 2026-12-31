import type {
    ControlApiModelRecord,
    ControlApiProviderHealth,
    ControlApiProviderRecord,
    ControlApiProvidersResponse,
    ControlApiRuntimeResponse,
    ProviderQuotaExhaustion
} from "@simulatorlife/autodev-core";
import { type ColumnDef } from "@tanstack/react-table";
import React from "react";

import { ENTITY_EYEBROW_CLASS, EntityTitle, SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { PageBody } from "../../components/layout/PageBody.ts";
import { DETAIL_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { NavigationLink } from "../../components/navigation/NavigationLink.ts";
import { ObservedProjectCheckoutContext } from "../../components/ObservedProjectCheckoutContext.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import { ControlFailureNotice } from "../../components/status/ControlFailureNotice.ts";
import { ReconciliationPanel } from "../../components/status/ConvergenceBadge.ts";
import { NOT_OBSERVED_STATUS, NOT_OBSERVED_VALUE } from "../../components/status/StatusBadge.ts";
import { DataTable, type DataTableFeatures, type DataTableProperties } from "../../components/tables/DataTable.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { ENTITY_LINK_CLASS, MONO_VALUE_CLASS, MUTED_BODY_CLASS, MUTED_META_CLASS, MUTED_TEXT_CLASS } from "../../components/ui/text-classes.ts";
import { type ObservedProjectCatalog, unavailableObservedProjectCatalog } from "../../lib/observed-project-context.ts";
import { modelPath, providerPath } from "../../lib/routes.ts";
import { LiveAgentCount } from "../runtime-live/LiveAgentCount.ts";
import { CLI_VERSIONS_NOT_OBSERVED, type ProviderCliVersionState, ProviderCliVersionText, providerCliVersionView } from "./provider-cli-version.ts";
import {
    type ProviderModelDiscoveryState,
    providerModelDiscoveryView,
    type ProviderModelRow,
    providerModelRows,
    unsupportedProviderModels
} from "./provider-model-discovery.ts";
import { CredentialBadge, ProviderStatusBadge, quotaCooldownStatus } from "./provider-status.ts";
import { ProviderEnablementControl } from "./ProviderEnablementControl.ts";
import { ProviderExternalLinks } from "./ProviderExternalLinks.ts";
import { ProviderLimitsControls } from "./ProviderLimitsControls.ts";
import { ProviderModelApiHostControls } from "./ProviderModelApiHostControls.ts";
import { ProviderModelDiscoveryBadge, ProviderModelSourceBadge } from "./ProviderModelAvailabilityBadge.ts";
import { ProviderRoleControls } from "./ProviderRoleControls.ts";
import { modelActiveAgentsColumn, modelAvailabilityColumn, modelEnabledColumn } from "./ProviderTableColumns.ts";

export interface ProviderDetailViewProperties {
    readonly provider: ControlApiProviderRecord;
    readonly tiers: ControlApiProvidersResponse["tiers"];
    readonly orchestratorTier: string;
    /**
  This provider's models, or `null` when the Models collection is unavailable.
  */
    readonly models: readonly ControlApiModelRecord[] | null;
    readonly modelDiscovery: ProviderModelDiscoveryState;
    /**
  The versions of the CLIs the Runtime found on this machine.
  
  Optional because a caller without them is a caller that has not read
  them: the page then says the version was not observed, which is the
  truth, rather than inventing a version for the provider.
  */
    readonly cliVersions?: ProviderCliVersionState | undefined;
    readonly usagePanel: React.ReactNode;
    readonly runtime?: ControlApiRuntimeResponse | undefined;
    readonly observedProjectCatalog?: ObservedProjectCatalog | undefined;
    readonly quotaExhaustion?: ProviderQuotaExhaustion | undefined;
    readonly controlFailed?: boolean | undefined;
}

/**
The provider's own desired-vs-actual state.

The Runtime owns this view: it reports whether the routing configuration the
operator set -- the provider's enablement, its agent limits, and its role
assignments together -- has been applied and observed, and it carries the
bounded operation history for the provider's own resources. The Console
renders the Runtime's verdict rather than deriving one, so the page cannot
claim a convergence the runtime never reported.
*/
function ProviderReconciliationPanel({ provider }: { readonly provider: ControlApiProviderRecord }): React.JSX.Element {
    return React.createElement(
        "section",
        {
            className: DETAIL_PANEL_CLASS,
            "aria-label": "Reconciliation state",
            "data-section": "provider-reconciliation"
        },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Reconciliation"),
        React.createElement(ReconciliationPanel, {
            status: provider.reconciliation.status,
            history: provider.reconciliation.history
        })
    );
}

/**
The provider detail page's role panel.

It shows the same role controls as the Providers row, because the
target state's contextual-controls rule requires an item's controls on its
row *and* in its detail view. Reusing `ProviderRoleControls` rather than
re-describing the roles here is what keeps the two surfaces from drifting
apart -- they used to, when each listed its own set of roles.

The one difference is layout: here the strip has the panel to itself, so
each agent role gets a model row of its own under Subagent (`rows`) instead
of the Providers row's single hierarchical select.
*/
function RolesPanel({
    provider,
    modelDiscovery,
    returnTo
}: {
    readonly provider: ControlApiProviderRecord;
    readonly modelDiscovery: ProviderModelDiscoveryState;
    readonly returnTo: string;
}): React.JSX.Element {
    return React.createElement(
        "section",
        { className: DETAIL_PANEL_CLASS, "data-section": "provider-roles" },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Roles"),
        React.createElement(
            "p",
            { className: "mb-3 " + MUTED_META_CLASS },
            "Selecting a priority or model applies immediately. Values refresh from the Runtime after submission."
        ),
        React.createElement(ProviderRoleControls, {
            provider,
            subagentLayout: "rows",
            modelDiscovery,
            returnTo
        })
    );
}

/**
The Agent CLI panel, shown only for model-API providers: the provider is an
endpoint without its own harness, so the operator picks which registered host
CLI its turns run in.
*/
function ProviderHostPanel({
    provider,
    returnTo
}: {
    readonly provider: ControlApiProviderRecord;
    readonly returnTo: string;
}): React.JSX.Element | null {
    if (provider.modelApi === undefined) return null;
    return React.createElement(
        "section",
        { className: DETAIL_PANEL_CLASS, "data-section": "provider-model-api-host" },
        React.createElement(
            "div",
            { className: "mb-3" },
            React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Agent CLI"),
            React.createElement(
                "p",
                { className: `mt-1 ${MUTED_META_CLASS}` },
                "This provider is a model API without its own agent harness. Choose the agent CLI its turns run in."
            )
        ),
        React.createElement(ProviderModelApiHostControls, { provider: provider.id, modelApi: provider.modelApi, returnTo })
    );
}

function ProviderLimitsPanel({ provider, returnTo }: { readonly provider: ControlApiProviderRecord; readonly returnTo: string }): React.JSX.Element {
    const heading = React.createElement(
        "div",
        { className: "flex flex-wrap items-center gap-2" },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Agent limits"),
        React.createElement(ProviderEnablementControl, { provider, returnTo })
    );
    return React.createElement(
        "section",
        { className: DETAIL_PANEL_CLASS, "data-section": "provider-agent-limits" },
        React.createElement(
            "div",
            { className: "mb-3" },
            heading,
            React.createElement(
                "p",
                { className: `mt-1 ${MUTED_META_CLASS}` },
                "Provider-wide concurrent-agent limits and provider availability. Sessions you start yourself count toward them but are never blocked. Disabling the provider preserves its role assignments and limits."
            )
        ),
        React.createElement(ProviderLimitsControls, { provider, returnTo })
    );
}

function ModelsPanel({
    provider,
    models,
    modelDiscovery,
    runtime,
    returnTo
}: {
    readonly provider: ControlApiProviderRecord;
    readonly models: readonly ControlApiModelRecord[] | null;
    readonly modelDiscovery: ProviderModelDiscoveryState;
    readonly runtime: ControlApiRuntimeResponse | undefined;
    readonly returnTo: string;
}): React.JSX.Element {
    const rows = providerModelRows(models, modelDiscovery).filter((model) => model.provider === provider.id);
    const unsupported = unsupportedProviderModels(modelDiscovery).filter((model) => model.provider === provider.id);
    const discoveryView = providerModelDiscoveryView(modelDiscovery, provider.id);
    const columns: ColumnDef<DataTableFeatures, ProviderModelRow>[] = [
        {
            id: "model",
            header: "Model",
            cell: ({ row: { original: model } }) => {
                return React.createElement(
                    "div",
                    { className: "flex flex-col gap-0.5" },
                    model.enablement === null
                        ? React.createElement(
                              "span",
                              {
                                  className: `font-mono text-xs text-fg ${ENTITY_LINK_CLASS}`,
                                  "data-model-id": model.id,
                                  title: model.id
                              },
                              model.id
                          )
                        : React.createElement(
                              NavigationLink,
                              {
                                  href: modelPath(provider.id, model.id),
                                  className: `font-mono text-xs text-fg ${ENTITY_LINK_CLASS}`,
                                  "aria-label": `Open model ${model.id}`
                              },
                              model.id
                          )
                );
            }
        },
        {
            id: "tiers",
            header: "Tiers",
            cell: ({ row: { original: model } }) =>
                React.createElement("span", { className: MONO_VALUE_CLASS }, model.tiers.length === 0 ? "Not mapped" : model.tiers.join(", "))
        },
        modelActiveAgentsColumn(runtime?.liveAgents),
        modelAvailabilityColumn(),
        modelEnabledColumn(returnTo)
    ];
    const configuredTierSection =
        models === null && provider.models.length > 0
            ? React.createElement(
                  "div",
                  { className: "mb-3", "data-section": "configured-tier-assignments" },
                  React.createElement(
                      "p",
                      { className: `mb-2 ${MUTED_META_CLASS}` },
                      "Configured tier assignments are routing choices, not proof of current provider availability."
                  ),
                  React.createElement(
                      "ul",
                      {
                          className: "flex flex-col gap-1 font-mono text-xs text-fg-secondary"
                      },
                      ...provider.models.map(({ tier, model }) =>
                          React.createElement(
                              "li",
                              { key: tier },
                              `${tier}: `,
                              React.createElement(EntityLink, { href: modelPath(provider.id, model) }, model)
                          )
                      )
                  )
              )
            : null;
    const unsupportedModelsSection =
        unsupported.length === 0
            ? null
            : React.createElement(
                  "div",
                  { className: "mt-4", "data-section": "unsupported-provider-models" },
                  React.createElement("h4", { className: `mb-2 ${MUTED_META_CLASS}` }, "Models without a Runtime route"),
                  React.createElement(
                      "ul",
                      { className: "flex flex-col gap-2 list-none p-0 m-0" },
                      ...unsupported.map((model) =>
                          React.createElement(
                              "li",
                              {
                                  key: model.id,
                                  className: "flex flex-wrap items-center gap-2",
                                  "data-unsupported-model": model.id
                              },
                              React.createElement("span", { className: "font-mono text-xs text-fg" }, model.id),
                              React.createElement(ProviderModelSourceBadge, {
                                  status: model.discoveryStatus
                              }),
                              React.createElement("span", { className: MUTED_META_CLASS }, model.reason)
                          )
                      )
                  )
              );
    return React.createElement(
        "section",
        { className: DETAIL_PANEL_CLASS, "data-section": "provider-models" },
        React.createElement(
            "div",
            { className: "mb-3 flex flex-wrap items-center gap-2" },
            React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Models"),
            React.createElement(ProviderModelDiscoveryBadge, {
                discovery: discoveryView
            })
        ),
        models === null
            ? React.createElement(
                  "p",
                  {
                      className: `mb-3 ${MUTED_BODY_CLASS}`,
                      "data-model-routing-state": "unavailable"
                  },
                  "Runtime routing state could not be read. Reported provider models remain visible without assignment or enablement controls."
              )
            : null,
        configuredTierSection,
        React.createElement<DataTableProperties<ProviderModelRow>>(DataTable, {
            data: rows,
            columns,
            keyExtractor: (model: ProviderModelRow) => `${model.provider}/${model.id}`,
            emptyMessage: "No configured or currently routeable models were reported for this provider."
        }),
        unsupportedModelsSection
    );
}

function RoutingPanel({
    provider,
    tiers,
    orchestratorTier
}: {
    readonly provider: ControlApiProviderRecord;
    readonly tiers: ControlApiProvidersResponse["tiers"];
    readonly orchestratorTier: string;
}): React.JSX.Element {
    const served = tiers.flatMap(({ tier, groups }) => {
        const index = groups.findIndex((group) => group.includes(provider.id));
        if (index === -1) return [];
        return { tier, group: index + 1, peers: groups[index] ?? [] };
    });
    return React.createElement(
        "section",
        { className: DETAIL_PANEL_CLASS, "data-section": "provider-routing" },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Routing"),
        served.length === 0
            ? React.createElement("p", { className: MUTED_BODY_CLASS }, "This provider is not in any tier's priority groups.")
            : React.createElement(
                  "ul",
                  { className: "flex flex-col gap-2 list-none p-0 m-0" },
                  ...served.map(({ tier, group, peers }) =>
                      React.createElement(
                          "li",
                          {
                              key: tier,
                              className: "flex flex-wrap items-baseline gap-2 text-xs",
                              "data-tier": tier
                          },
                          React.createElement("span", { className: "w-32 font-mono text-fg" }, tier === orchestratorTier ? `${tier} (root)` : tier),
                          React.createElement("span", { className: "font-mono text-fg-secondary" }, `P${group}`),
                          peers.length > 1
                              ? React.createElement(
                                    "span",
                                    { className: MUTED_TEXT_CLASS },
                                    "shared with ",
                                    ...peers
                                        .filter((peer) => peer !== provider.id)
                                        .flatMap((peer, index) => [
                                            index === 0 ? null : ", ",
                                            React.createElement(
                                                NavigationLink,
                                                {
                                                    key: peer,
                                                    href: providerPath(peer),
                                                    className: `font-mono text-fg ${ENTITY_LINK_CLASS}`
                                                },
                                                peer
                                            )
                                        ])
                                )
                              : null
                      )
                  )
              ),
        provider.orchestratorReasoningEffort === null
            ? null
            : React.createElement(
                  "p",
                  { className: `mt-3 ${MUTED_META_CLASS}` },
                  "Orchestrator reasoning effort: ",
                  React.createElement("span", { className: "font-mono text-fg" }, provider.orchestratorReasoningEffort)
              )
    );
}

function RoutePanel({ provider }: { readonly provider: ControlApiProviderRecord }): React.JSX.Element {
    const credentialBadge = React.createElement(CredentialBadge, {
        credential: provider.credential
    });
    return React.createElement(
        "section",
        { className: DETAIL_PANEL_CLASS, "data-section": "provider-route" },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Route & credential"),
        React.createElement(
            DetailGrid,
            { columns: 2 },
            React.createElement(DetailValue, { label: "Base URL" }, provider.route?.baseUrl ?? NOT_OBSERVED_VALUE),
            React.createElement(
                DetailValue,
                { label: "Health URL" },
                // `== null` on purpose, and deliberately not `=== null`: the v2 contract
                // types `route` as nullable, but a payload that omits the key arrives as
                // `undefined`, which is not `null`. A strict check falls through to
                // `.healthUrl` and throws. Nothing in the contract requires `route`, so
                // absent and explicitly-null have to render the same way here.
                provider.route == null ? NOT_OBSERVED_VALUE : (provider.route.healthUrl ?? "None configured")
            ),
            React.createElement(DetailValue, { label: "Credential" }, credentialBadge)
        )
    );
}

/**
The one-line summary of a provider's last request failure.

It lives here, rather than inline in the health panel, because the panel
only has the failure to summarise when it has one: reading the fields of a
failure that is not there would throw, and the summary must stay inside the
branch that knows the failure exists.
*/
function providerFailureSummary(failure: NonNullable<ControlApiProviderHealth["lastFailure"]>): string {
    return [failure.failureClass ?? "unclassified", failure.status === null ? null : `HTTP ${failure.status}`, failure.model ?? null]
        .filter(Boolean)
        .join(" · ");
}

function HealthPanel({ provider }: { readonly provider: ControlApiProviderRecord }): React.JSX.Element {
    const health = provider.health;
    const heading = React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Live health");
    if (health === null) {
        return React.createElement(
            "section",
            { className: DETAIL_PANEL_CLASS, "data-section": "provider-health" },
            heading,
            React.createElement(
                "p",
                { className: MUTED_BODY_CLASS, "data-status": NOT_OBSERVED_STATUS },
                "The router has not reported live evidence for this provider."
            )
        );
    }
    const cooldown = health.cooldown;
    const quotaExplanation = quotaCooldownStatus(provider)?.title;
    const cooldownValue = cooldown === null ? "None" : React.createElement(InstantDisplay, { value: cooldown.until, label: "Cooldown until" });
    const lastSuccessValue = React.createElement(InstantDisplay, {
        value: health.lastSuccessAt,
        label: "Last success"
    });
    const lastFailureValue =
        health.lastFailure === null
            ? "None observed"
            : React.createElement(
                  "span",
                  { className: "flex flex-col gap-0.5" },
                  React.createElement(InstantDisplay, {
                      value: health.lastFailure.at,
                      label: "Last failure"
                  }),
                  React.createElement("span", { className: MUTED_META_CLASS }, providerFailureSummary(health.lastFailure))
              );
    const lastCheckValue = React.createElement(LastCheckValue, { check: health.lastCheck });
    return React.createElement(
        "section",
        { className: DETAIL_PANEL_CLASS, "data-section": "provider-health" },
        heading,
        quotaExplanation
            ? React.createElement("p", { className: MUTED_BODY_CLASS, "data-quota-cooldown-explanation": true }, quotaExplanation)
            : null,
        React.createElement(
            DetailGrid,
            { columns: 4 },
            React.createElement(DetailValue, { label: "Cooldown until" }, cooldownValue),
            React.createElement(DetailValue, { label: "Cooldown kind" }, cooldown === null ? "None" : cooldown.kind),
            React.createElement(DetailValue, { label: "Last-resort eligible" }, cooldown === null || cooldown.lastResortEligible ? "Yes" : "No"),
            React.createElement(DetailValue, { label: "In-flight requests" }, health.inFlightRequests),
            React.createElement(DetailValue, { label: "Failure streak" }, health.failureStreak),
            React.createElement(DetailValue, { label: "Probe failure streak" }, health.probeFailureStreak),
            React.createElement(DetailValue, { label: "Attempts" }, health.attempts),
            React.createElement(DetailValue, { label: "Successes" }, health.successes),
            React.createElement(DetailValue, { label: "Failures" }, health.failures),
            React.createElement(DetailValue, { label: "Last success" }, lastSuccessValue),
            React.createElement(DetailValue, { label: "Last failure" }, lastFailureValue),
            React.createElement(DetailValue, { label: "Last check" }, lastCheckValue)
        )
    );
}

function LastCheckValue({ check }: { readonly check: ControlApiProviderHealth["lastCheck"] }): React.ReactNode {
    if (check === null) return "None observed";
    const summary = [check.ok ? "Passed" : (check.failureClass ?? "Failed"), check.detail].filter(Boolean).join(" · ");
    return React.createElement(
        "span",
        { className: "flex flex-col gap-0.5" },
        React.createElement(InstantDisplay, {
            value: check.at,
            label: "Last check"
        }),
        React.createElement("span", { className: MUTED_META_CLASS }, summary)
    );
}

export function ProviderDetailView({
    provider,
    tiers,
    orchestratorTier,
    models,
    modelDiscovery,
    cliVersions,
    usagePanel,
    runtime,
    observedProjectCatalog = unavailableObservedProjectCatalog(),
    quotaExhaustion,
    controlFailed
}: ProviderDetailViewProperties): React.JSX.Element {
    const returnTo = providerPath(provider.id);
    const titleBlock = React.createElement(
        "div",
        null,
        React.createElement(
            "p",
            {
                className: ENTITY_EYEBROW_CLASS
            },
            "Model provider"
        ),
        React.createElement(EntityTitle, undefined, provider.id)
    );
    const statusBlock = React.createElement(
        "div",
        { className: "flex flex-col items-end gap-2" },
        React.createElement(ProviderStatusBadge, {
            provider,
            returnTo,
            ...(quotaExhaustion !== undefined && { quotaExhaustion })
        }),
        React.createElement(ProviderExternalLinks, {
            provider: provider.id,
            links: provider.links
        })
    );
    const activeAgentsValue = React.createElement(LiveAgentCount, {
        dimension: "byProvider",
        countKey: provider.id,
        initialLiveAgents: runtime?.liveAgents
    });
    // The CLI's release is the provider's own fact, and it is the first
    // thing an operator looks for when the provider behaves differently
    // than it used to. It sits beside the live count in the header
    // because both are facts about the provider as it is right now.
    const cliVersionValue = React.createElement(ProviderCliVersionText, {
        view: providerCliVersionView(cliVersions ?? CLI_VERSIONS_NOT_OBSERVED, provider.id)
    });
    const liveAgentFacts = React.createElement(
        "div",
        { "data-live-agent-provider": provider.id },
        React.createElement(
            DetailGrid,
            { columns: 2 },
            React.createElement(DetailValue, { label: "Active agents" }, activeAgentsValue),
            React.createElement(DetailValue, { label: "CLI version" }, cliVersionValue)
        )
    );
    return React.createElement(
        PageBody,
        { feature: "provider-detail" },
        React.createElement(
            "section",
            { className: DETAIL_PANEL_CLASS },
            React.createElement("div", { className: "flex flex-wrap items-start justify-between gap-4" }, titleBlock, statusBlock),
            liveAgentFacts
        ),
        controlFailed ? React.createElement(ControlFailureNotice) : null,
        React.createElement(ProviderReconciliationPanel, { provider }),
        React.createElement(RolesPanel, {
            provider,
            modelDiscovery,
            returnTo
        }),
        React.createElement(ProviderHostPanel, { provider, returnTo }),
        React.createElement(ProviderLimitsPanel, { provider, returnTo }),
        React.createElement(ModelsPanel, {
            provider,
            models,
            modelDiscovery,
            runtime,
            returnTo
        }),
        React.createElement(RoutingPanel, { provider, tiers, orchestratorTier }),
        React.createElement(RoutePanel, { provider }),
        React.createElement(HealthPanel, { provider }),
        usagePanel,
        React.createElement(ObservedProjectCheckoutContext, {
            catalog: observedProjectCatalog,
            heading: "Observed project and checkout context",
            description: "Project observations are independent of provider configuration; no provider-to-project relationship is published."
        })
    );
}
