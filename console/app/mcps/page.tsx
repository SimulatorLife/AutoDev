import type { Metadata } from "next";
import React from "react";

import { PAGE_SECTION_STACK_CLASS } from "../../src/components/layout/PageBody.ts";
import { mcpLiveProjectionFromRead } from "../../src/components/mcp-live/mcp-live-projection.ts";
import { McpLiveProjectionProvider } from "../../src/components/mcp-live/McpLiveProjectionProvider.ts";
import { ResourceUnavailable } from "../../src/components/status/ResourceUnavailable.ts";
import { ChatgptGoalsPanel } from "../../src/features/mcps/chatgpt-goals/index.ts";
import { ChatgptTunnelPanel } from "../../src/features/mcps/ChatgptTunnelPanel.ts";
import { McpGatewayPanel } from "../../src/features/mcps/McpGatewayPanel.ts";
import { McpsView } from "../../src/features/mcps/McpsView.ts";
import { RecoveryBlockersPanel } from "../../src/features/mcps/RecoveryBlockersPanel.ts";
import { resolveMcpsListOffset } from "../../src/lib/routes.ts";
import {
    controlApiFailureCode,
    fetchChatgptGoals,
    fetchChatgptTunnel,
    fetchMcpRuntime,
    fetchMcps,
    fetchRecoveryDiagnostics
} from "../../src/lib/server/control-api.ts";
import { mcpLiveReadFromResult } from "../../src/lib/server/mcp-live-projection.ts";
import { ConsolePageShell, controlApiCredentialUnavailable, readNodeContext } from "../_console.ts";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
    title: "MCPs"
};

function mutationNotice(outcome: string | string[] | undefined, successMessage: string, failureMessage: string): React.JSX.Element | null {
    if (outcome !== "ok" && outcome !== "failed") return null;
    return React.createElement("p", { role: "status" }, outcome === "ok" ? successMessage : failureMessage);
}

export default async function McpsPage({
    searchParams
}: {
    searchParams?: Promise<{
        tunnel?: string | string[];
        goal?: string | string[];
        goalOffset?: string | string[];
    }>;
} = {}): Promise<React.JSX.Element> {
    const resolvedParameters = await searchParams;
    const tunnelOutcome = resolvedParameters?.tunnel;
    const goalOutcome = resolvedParameters?.goal;
    const { section, config } = readNodeContext("/mcps");
    if (!config) {
        return React.createElement(ConsolePageShell, { section }, controlApiCredentialUnavailable("MCP server configuration"));
    }
    // Reads fetched together: catalog, runtime evidence, tunnel status and
    // durable ChatGPT goals each keep their own authority.
    const [result, runtimeResult, tunnelResult, goalsResult, recoveryResult] = await Promise.all([
        fetchMcps(config),
        fetchMcpRuntime(config),
        fetchChatgptTunnel(config),
        fetchChatgptGoals(config),
        fetchRecoveryDiagnostics(config)
    ]);
    if (result.kind !== "ok") {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: "MCP servers could not be loaded",
                code: controlApiFailureCode(result),
                message: result.message
            })
        );
    }
    const servers = result.data.servers;
    // An unreadable observation read is not an empty observation. The page
    // reports the evidence as unavailable rather than reporting no servers.
    const runtime = runtimeResult.kind === "ok" ? runtimeResult.data : null;
    // The browser polls the gateway's published observation rather than asking
    // the router to re-render the whole route every five seconds.
    const liveRead = mcpLiveReadFromResult(runtimeResult);
    const liveProjection = liveRead === undefined ? undefined : mcpLiveProjectionFromRead(liveRead);
    const goalOffset = resolveMcpsListOffset(resolvedParameters?.goalOffset, goalsResult.kind === "ok" ? goalsResult.data.goals.length : 0);
    const panels = React.createElement(
        "div",
        { className: PAGE_SECTION_STACK_CLASS },
        mutationNotice(tunnelOutcome, "ChatGPT tunnel settings updated.", "ChatGPT tunnel update failed; review status and installer diagnostics."),
        mutationNotice(
            goalOutcome,
            "ChatGPT goal updated.",
            "ChatGPT goal update failed; refresh the page to confirm the latest revision and dispatch state."
        ),
        // Gateway health comes first and stands alone: the optional ChatGPT tunnel
        // is a client of the gateway, and losing it never disables local MCP access.
        React.createElement(McpGatewayPanel, { gateway: result.data.gateway }),
        React.createElement(RecoveryBlockersPanel, {
            report: recoveryResult.kind === "ok" ? recoveryResult.data : null
        }),
        // The servers are what this page lists, so the optional ChatGPT panels,
        // which grow with every goal, come after them.
        React.createElement(
            McpLiveProjectionProvider,
            { initial: liveProjection },
            React.createElement(McpsView, {
                servers,
                runtime,
                sourceValidity: result.data.valid,
                validationIssues: result.data.issues
            })
        ),
        React.createElement(ChatgptGoalsPanel, {
            goals: goalsResult.kind === "ok" ? goalsResult.data : null,
            pageOffset: goalOffset
        }),
        React.createElement(ChatgptTunnelPanel, {
            status: tunnelResult.kind === "ok" ? tunnelResult.data : null
        })
    );
    return React.createElement(
        ConsolePageShell,
        {
            section,
            counts: result.data.valid ? { MCPs: servers.length } : {}
        },
        panels
    );
}
