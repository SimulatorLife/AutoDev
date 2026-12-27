import type { Metadata } from "next";
import { notFound } from "next/navigation";
import React from "react";

import { runtimeLiveProjectionFromRead } from "../../../src/components/runtime-live/runtime-live-projection.ts";
import { RuntimeLiveProjectionProvider } from "../../../src/components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { ResourceUnavailable } from "../../../src/components/status/ResourceUnavailable.ts";
import { ProviderUsagePanel } from "../../../src/features/providers/provider-usage/index.ts";
import { ProviderDetailView } from "../../../src/features/providers/ProviderDetailView.ts";
import { providerQuotaView } from "../../../src/features/providers/ProviderQuota.ts";
import { isControlFailure } from "../../../src/lib/control-failure.ts";
import { controlApiFailureCode, fetchWorkspaces } from "../../../src/lib/server/control-api.ts";
import { runtimeLiveReadFromResult } from "../../../src/lib/server/runtime-live-projection.ts";
import { ConsolePageShell, controlApiCredentialUnavailable, readNodeContext } from "../../_console.ts";
import { PROVIDERS_CONTROL_API_TIMEOUT_MS, readProvidersSurface } from "../providers-reads.ts";

export const dynamic = "force-dynamic";

/**
The resource's own name, taken from the route parameter rather than from a
second fetch of the resource. The page body already reads the same
parameter, and a metadata function that fetched would double every
detail-page request.
*/
export async function generateMetadata({ params }: { readonly params: Promise<{ readonly id: string }> }): Promise<Metadata> {
    const { id } = await params;
    return { title: `${id} · Providers` };
}

export default async function ProviderDetailPage({
    params,
    searchParams
}: {
    readonly params: Promise<{ readonly id: string }>;
    readonly searchParams?: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
    const { id } = await params;
    const { section, config } = readNodeContext("/providers");
    if (!config) {
        return React.createElement(ConsolePageShell, { section }, controlApiCredentialUnavailable("provider configuration"));
    }
    const query = (await searchParams) ?? {};
    // There is no telemetry read here at all. The usage panel's seven-day
    // aggregation is the slowest thing this page would otherwise ask for by an
    // order of magnitude, and it answers a question about one panel rather
    // than about the page, so the browser reads it and the panel fills in when
    // it answers. The page itself is about the provider, and the Control API
    // answers that in milliseconds.
    const [surface, workspacesResult] = await Promise.all([
        readProvidersSurface(config, {
            includeModels: true,
            includeProviderVersions: true
        }),
        fetchWorkspaces(config, { timeoutMs: PROVIDERS_CONTROL_API_TIMEOUT_MS })
    ]);
    const {
        providers: providersResult,
        models: modelsResult,
        modelDiscovery: discoveryResult,
        providerVersions: versionsResult,
        runtime: runtimeResult
    } = surface;
    if (providersResult.kind !== "ok") {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: "Provider details could not be loaded",
                code: controlApiFailureCode(providersResult),
                message: providersResult.message
            })
        );
    }
    const observedProjectCatalog =
        workspacesResult.kind === "ok"
            ? workspacesResult.data.observedProjectCatalog
            : {
                  readOnly: true as const,
                  status: workspacesResult.kind === "invalid-response" ? ("invalid" as const) : ("unavailable" as const),
                  projects: [] as const
              };
    const provider = providersResult.data.providers.find((entry) => entry.id === id);
    if (!provider) notFound();
    const quotaExhaustion = providerQuotaView(providersResult.data.quotaAxi).exhaustion.get(provider.id);
    const liveRead = runtimeLiveReadFromResult(runtimeResult);
    const liveProjection = liveRead === undefined ? undefined : runtimeLiveProjectionFromRead(liveRead);
    const detailView = React.createElement(ProviderDetailView, {
        provider,
        tiers: providersResult.data.tiers,
        orchestratorTier: providersResult.data.orchestratorTier,
        models: modelsResult.kind === "ok" ? modelsResult.data.models.filter((model) => model.provider === provider.id) : null,
        modelDiscovery:
            discoveryResult.kind === "ok"
                ? { status: "available", data: discoveryResult.data }
                : { status: "unavailable", message: discoveryResult.message },
        cliVersions:
            versionsResult.kind === "ok"
                ? { status: "available", data: versionsResult.data }
                : { status: "unavailable", message: versionsResult.message },
        usagePanel: React.createElement(ProviderUsagePanel, { provider }),
        runtime: runtimeResult.kind === "ok" ? runtimeResult.data : undefined,
        observedProjectCatalog,
        ...(quotaExhaustion !== undefined && { quotaExhaustion }),
        controlFailed: isControlFailure(query.control)
    });

    return React.createElement(
        ConsolePageShell,
        {
            section,
            breadcrumbs: [{ label: section, href: "/providers" }, { label: provider.id }],
            counts: { Providers: providersResult.data.providers.length }
        },
        React.createElement(RuntimeLiveProjectionProvider, { initial: liveProjection }, detailView)
    );
}
