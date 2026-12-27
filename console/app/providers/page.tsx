import type { Metadata } from "next";
import React from "react";

import { runtimeLiveProjectionFromRead } from "../../src/components/runtime-live/runtime-live-projection.ts";
import { RuntimeLiveProjectionProvider } from "../../src/components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { ResourceUnavailable } from "../../src/components/status/ResourceUnavailable.ts";
import { ProvidersHeaderActions, ProvidersView } from "../../src/features/providers/ProvidersView.ts";
import { isControlFailure, readControlRefusal } from "../../src/lib/control-failure.ts";
import { providersPath } from "../../src/lib/routes.ts";
import { controlApiFailureCode, fetchWorkspaces } from "../../src/lib/server/control-api.ts";
import { runtimeLiveReadFromResult } from "../../src/lib/server/runtime-live-projection.ts";
import { ConsolePageShell, controlApiCredentialUnavailable, readNodeContext } from "../_console.ts";
import { PROVIDERS_CONTROL_API_TIMEOUT_MS, readProvidersSurface } from "./providers-reads.ts";

export const dynamic = "force-dynamic";

interface ProvidersPageProperties {
    readonly searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export const metadata: Metadata = {
    title: "Providers"
};

export default async function ProvidersPage({ searchParams }: ProvidersPageProperties): Promise<React.JSX.Element> {
    const { section, config } = readNodeContext("/providers");
    if (!config) {
        return React.createElement(ConsolePageShell, { section }, controlApiCredentialUnavailable("provider configuration"));
    }
    const query = (await searchParams) ?? {};
    const tab = Array.isArray(query.tab) ? query.tab[0] : query.tab;
    const [surface, workspacesResult] = await Promise.all([
        readProvidersSurface(config, {
            includeModels: tab === "models",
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
                title: "Providers could not be loaded",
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
    const liveRead = runtimeLiveReadFromResult(runtimeResult);
    const liveProjection = liveRead === undefined ? undefined : runtimeLiveProjectionFromRead(liveRead);
    const providersView = React.createElement(ProvidersView, {
        providers: providersResult.data,
        models:
            modelsResult?.kind === "ok"
                ? { status: "available", data: modelsResult.data }
                : {
                      status: "unavailable",
                      message: modelsResult?.message ?? "Model catalog was not queried."
                  },
        modelDiscovery:
            discoveryResult.kind === "ok"
                ? { status: "available", data: discoveryResult.data }
                : { status: "unavailable", message: discoveryResult.message },
        // The CLI versions are their own read: a Runtime that does not publish
        // them still answers the providers contract, so a missing version is
        // reported in the rows rather than failing the page.
        cliVersions:
            versionsResult.kind === "ok"
                ? { status: "available", data: versionsResult.data }
                : { status: "unavailable", message: versionsResult.message },
        runtime: runtimeResult.kind === "ok" ? runtimeResult.data : undefined,
        observedProjectCatalog,
        activeTab: tab,
        controlFailed: isControlFailure(query.control),
        controlRefusal: readControlRefusal(query.refusal)
    });
    return React.createElement(
        ConsolePageShell,
        {
            section,
            // The shared shell already renders a purpose statement; this page simply
            // had not passed one, which is why the header named the surface without
            // saying what the surface is for.
            actions: React.createElement(ProvidersHeaderActions, {
                returnTo: providersPath(tab === "models" ? "models" : "providers")
            }),
            counts: { Providers: providersResult.data.providers.length }
        },
        React.createElement(RuntimeLiveProjectionProvider, { initial: liveProjection }, providersView)
    );
}
