import type { Metadata } from "next";
import { notFound } from "next/navigation";
import React from "react";

import { runtimeLiveProjectionFromRead } from "../../../../../src/components/runtime-live/runtime-live-projection.ts";
import { RuntimeLiveProjectionProvider } from "../../../../../src/components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { ResourceUnavailable } from "../../../../../src/components/status/ResourceUnavailable.ts";
import { ModelDetailView } from "../../../../../src/features/providers/ModelDetailView.ts";
import { isControlFailure } from "../../../../../src/lib/control-failure.ts";
import { providerPath } from "../../../../../src/lib/routes.ts";
import { controlApiFailureCode } from "../../../../../src/lib/server/control-api.ts";
import { runtimeLiveReadFromResult } from "../../../../../src/lib/server/runtime-live-projection.ts";
import { ConsolePageShell, controlApiCredentialUnavailable, readNodeContext } from "../../../../_console.ts";
import { readProvidersSurface } from "../../../providers-reads.ts";

export const dynamic = "force-dynamic";

/**
The resource's own name, taken from the route parameter rather than from a
second fetch of the resource. The page body already reads the same
parameter, and a metadata function that fetched would double every
detail-page request.
*/
export async function generateMetadata({ params }: { readonly params: Promise<{ readonly model: string; readonly id: string }> }): Promise<Metadata> {
    const { model } = await params;
    return { title: `${model} · Models` };
}

export default async function ModelDetailPage({
    params,
    searchParams
}: {
    readonly params: Promise<{ readonly id: string; readonly model: string }>;
    readonly searchParams?: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
    const { id, model: modelId } = await params;
    const { section, config } = readNodeContext("/providers");
    if (!config) {
        return React.createElement(ConsolePageShell, { section }, controlApiCredentialUnavailable("model configuration"));
    }
    const query = (await searchParams) ?? {};
    const {
        models: modelsResult,
        providers: providersResult,
        modelDiscovery: discoveryResult,
        runtime: runtimeResult
    } = await readProvidersSurface(config, { includeModels: true });
    if (modelsResult.kind !== "ok") {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: "Model details could not be loaded",
                code: controlApiFailureCode(modelsResult),
                message: modelsResult.message
            })
        );
    }
    const model = modelsResult.data.models.find((entry) => entry.id === modelId && entry.provider === id);
    if (!model) notFound();
    const providers = providersResult.kind === "ok" ? providersResult.data.providers : null;
    const liveRead = runtimeLiveReadFromResult(runtimeResult);
    const liveProjection = liveRead === undefined ? undefined : runtimeLiveProjectionFromRead(liveRead);
    const modelView = React.createElement(ModelDetailView, {
        model,
        provider: providers?.find((entry) => entry.id === model.provider) ?? null,
        modelDiscovery:
            discoveryResult.kind === "ok"
                ? { status: "available", data: discoveryResult.data }
                : { status: "unavailable", message: discoveryResult.message },
        runtime: runtimeResult.kind === "ok" ? runtimeResult.data : undefined,
        controlFailed: isControlFailure(query.control)
    });

    return React.createElement(
        ConsolePageShell,
        {
            section,
            breadcrumbs: [{ label: section, href: "/providers" }, { label: model.provider, href: providerPath(model.provider) }, { label: model.id }],
            counts: providers ? { Providers: providers.length } : undefined
        },
        React.createElement(RuntimeLiveProjectionProvider, { initial: liveProjection }, modelView)
    );
}
