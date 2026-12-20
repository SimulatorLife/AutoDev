import type { Metadata } from "next";
import { notFound } from "next/navigation";
import React from "react";

import { runtimeLiveProjectionFromRead } from "../../../src/components/runtime-live/runtime-live-projection.ts";
import { RuntimeLiveProjectionProvider } from "../../../src/components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { ResourceUnavailable } from "../../../src/components/status/ResourceUnavailable.ts";
import { AgentDetailView } from "../../../src/features/agents/AgentDetailView.ts";
import { isControlFailure, readControlRefusal } from "../../../src/lib/control-failure.ts";
import { controlApiFailureCode, fetchAgentDetail, fetchProviders, fetchRuntime } from "../../../src/lib/server/control-api.ts";
import { runtimeLiveReadFromResult } from "../../../src/lib/server/runtime-live-projection.ts";
import { agentFromControlApi } from "../../../src/lib/server/views.ts";
import { ConsolePageShell, controlApiCredentialUnavailable, readNodeContext } from "../../_console.ts";

export const dynamic = "force-dynamic";

/**
The resource's own name, taken from the route parameter rather than from a
second fetch of the resource. The page body already reads the same
parameter, and a metadata function that fetched would double every
detail-page request.
*/
export async function generateMetadata({ params }: { readonly params: Promise<{ readonly id: string }> }): Promise<Metadata> {
    const { id } = await params;
    return { title: `${id} · Agents` };
}

export default async function AgentDetailPage({
    params,
    searchParams
}: {
    readonly params: Promise<{ readonly id: string }>;
    readonly searchParams?: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
    const { id } = await params;
    const query = (await searchParams) ?? {};
    const { section, config } = readNodeContext("/agents");
    if (!config) {
        return React.createElement(ConsolePageShell, { section }, controlApiCredentialUnavailable("agent configuration"));
    }

    // The generated Runtime status operation returns the validated
    // `concurrency`, `lifecycle`, and `liveAgents` fields in one response, so
    // this page uses one Runtime read for that evidence.
    const [detailResult, providersResult, runtimeResult] = await Promise.all([
        fetchAgentDetail(id, config),
        fetchProviders(config),
        fetchRuntime(config)
    ]);

    if (detailResult.kind === "http-error" && detailResult.status === 404) {
        notFound();
    }
    if (detailResult.kind !== "ok") {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: "Agent details could not be loaded",
                code: controlApiFailureCode(detailResult),
                message: detailResult.message
            })
        );
    }

    const providers = providersResult.kind === "ok" ? providersResult.data : undefined;
    const runtime = runtimeResult.kind === "ok" ? runtimeResult.data : undefined;
    const liveRead = runtimeLiveReadFromResult(runtimeResult);
    const liveProjection = liveRead === undefined ? undefined : runtimeLiveProjectionFromRead(liveRead);
    const detailView = React.createElement(AgentDetailView, {
        agent: agentFromControlApi(detailResult.data),
        reconciliation: detailResult.data.reconciliation,
        providers,
        runtime,
        controlFailed: isControlFailure(query.control),
        controlRefusal: readControlRefusal(query.refusal)
    });

    return React.createElement(
        ConsolePageShell,
        { section, breadcrumbs: [{ label: section, href: "/agents" }, { label: id }] },
        React.createElement(RuntimeLiveProjectionProvider, { initial: liveProjection }, detailView)
    );
}
