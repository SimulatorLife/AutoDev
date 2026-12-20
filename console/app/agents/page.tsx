import type { Metadata } from "next";
import React from "react";

import { runtimeLiveProjectionFromRead } from "../../src/components/runtime-live/runtime-live-projection.ts";
import { RuntimeLiveProjectionProvider } from "../../src/components/runtime-live/RuntimeLiveProjectionProvider.ts";
import { ResourceUnavailable } from "../../src/components/status/ResourceUnavailable.ts";
import { AgentsView } from "../../src/features/agents/AgentsView.ts";
import { isControlFailure, readControlRefusal } from "../../src/lib/control-failure.ts";
import { controlApiFailureCode, fetchAgents, fetchProviders, fetchRuntime } from "../../src/lib/server/control-api.ts";
import { runtimeLiveReadFromResult } from "../../src/lib/server/runtime-live-projection.ts";
import { agentsFromControlApi } from "../../src/lib/server/views.ts";
import { ConsolePageShell, controlApiCredentialUnavailable, readNodeContext } from "../_console.ts";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
    title: "Agents"
};

export default async function AgentsPage({
    searchParams
}: {
    readonly searchParams?: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
    const { section, config } = readNodeContext("/agents");
    if (!config) {
        return React.createElement(ConsolePageShell, { section }, controlApiCredentialUnavailable("agent configuration"));
    }
    // The generated Runtime status operation returns the concurrency projection
    // alongside lifecycle and drain state. The page composes Runtime evidence
    // from that validated response instead of making a second read for the same
    // counters.
    const [agentsResult, providersResult, runtimeResult, queryRaw] = await Promise.all([
        fetchAgents(config),
        fetchProviders(config),
        fetchRuntime(config),
        searchParams ?? Promise.resolve({} as Record<string, string | string[] | undefined>)
    ]);
    if (agentsResult.kind !== "ok") {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: "Agents could not be loaded",
                code: controlApiFailureCode(agentsResult),
                message: agentsResult.message
            })
        );
    }
    const agents = agentsFromControlApi(agentsResult.data);
    const query = queryRaw ?? {};
    const providers = providersResult.kind === "ok" ? providersResult.data : undefined;
    const runtime = runtimeResult.kind === "ok" ? runtimeResult.data : undefined;
    // The live counts on this page are the Runtime's live projection, and the
    // browser polls that projection from here rather than asking the router to
    // re-render the whole route every five seconds.
    const liveRead = runtimeLiveReadFromResult(runtimeResult);
    const liveProjection = liveRead === undefined ? undefined : runtimeLiveProjectionFromRead(liveRead);
    const agentsView = React.createElement(AgentsView, {
        agents,
        providers,
        runtime,
        executionContractObserved: agentsResult.data.executionContractObserved,
        controlFailed: isControlFailure(query.control),
        controlRefusal: readControlRefusal(query.refusal)
    });

    return React.createElement(
        ConsolePageShell,
        {
            section,
            // The badge counts the catalogue, and it is a count only when the
            // catalogue was read. The catalogue is the execution contract's roles,
            // and the accessor that reads the contract falls back to an empty
            // contract when the read fails -- so a badge with that empty list's
            // length would claim the contract declares no role, which is a claim
            // about the read rather than about the contract.
            ...(agentsResult.data.executionContractObserved && {
                counts: { Agents: agents.length }
            })
        },
        React.createElement(RuntimeLiveProjectionProvider, { initial: liveProjection }, agentsView)
    );
}
