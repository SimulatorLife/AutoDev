import type { Metadata } from "next";
import React from "react";

import { ResourceUnavailable } from "../../src/components/status/ResourceUnavailable.ts";
import { ChatgptGoalsPanel } from "../../src/features/mcps/ChatgptGoalsPanel.ts";
import { ChatgptTunnelPanel } from "../../src/features/mcps/ChatgptTunnelPanel.ts";
import { ExternalWorkspaceAdmissionsPanel } from "../../src/features/mcps/ExternalWorkspaceAdmissionsPanel.ts";
import { McpGatewayPanel } from "../../src/features/mcps/McpGatewayPanel.ts";
import { McpsView } from "../../src/features/mcps/McpsView.ts";
import { RecoveryBlockersPanel } from "../../src/features/mcps/RecoveryBlockersPanel.ts";
import { type McpsListOffsets, resolveMcpsListOffset } from "../../src/lib/routes.ts";
import {
    controlApiFailureCode,
    fetchChatgptGoals,
    fetchChatgptTunnel,
    fetchExternalWorkspaceAdmissions,
    fetchMcpRuntime,
    fetchMcps,
    fetchRecoveryDiagnostics
} from "../../src/lib/server/control-api.ts";
import { ConsolePageShell, controlApiCredentialUnavailable, readNodeContext } from "../_console.ts";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
    title: "MCPs"
};

export default async function McpsPage({
    searchParams
}: {
    searchParams?: Promise<{
        tunnel?: string | string[];
        external?: string | string[];
        goal?: string | string[];
        goalOffset?: string | string[];
        bindingOffset?: string | string[];
        pendingOffset?: string | string[];
    }>;
} = {}): Promise<React.JSX.Element> {
    const resolvedParameters = await searchParams;
    const tunnelOutcome = resolvedParameters?.tunnel;
    const externalOutcome = resolvedParameters?.external;
    const goalOutcome = resolvedParameters?.goal;
    const { section, config } = readNodeContext("/mcps");
    if (!config) {
        return React.createElement(ConsolePageShell, { section }, controlApiCredentialUnavailable("MCP server configuration"));
    }
    // Reads fetched together: catalog, runtime evidence, tunnel status,
    // external workspace admissions, and durable ChatGPT goals each keep their
    // own authority.
    const [result, runtimeResult, tunnelResult, externalResult, goalsResult, recoveryResult] = await Promise.all([
        fetchMcps(config),
        fetchMcpRuntime(config),
        fetchChatgptTunnel(config),
        fetchExternalWorkspaceAdmissions(config),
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
    const pageOffsets: McpsListOffsets = {
        goalOffset: resolveMcpsListOffset(resolvedParameters?.goalOffset, goalsResult.kind === "ok" ? goalsResult.data.goals.length : 0),
        bindingOffset: resolveMcpsListOffset(
            resolvedParameters?.bindingOffset,
            externalResult.kind === "ok" ? externalResult.data.bindings.length : 0
        ),
        pendingOffset: resolveMcpsListOffset(resolvedParameters?.pendingOffset, externalResult.kind === "ok" ? externalResult.data.pending.length : 0)
    };
    return React.createElement(
        ConsolePageShell,
        {
            section,
            counts: result.data.valid ? { MCPs: servers.length } : {}
        },
        tunnelOutcome === "ok" || tunnelOutcome === "failed"
            ? React.createElement(
                  "p",
                  { role: "status" },
                  tunnelOutcome === "ok"
                      ? "ChatGPT tunnel settings updated."
                      : "ChatGPT tunnel update failed; review status and installer diagnostics."
              )
            : null,
        externalOutcome === "ok" || externalOutcome === "failed"
            ? React.createElement(
                  "p",
                  { role: "status" },
                  externalOutcome === "ok"
                      ? "External workspace admission updated."
                      : "External workspace admission update failed; verify the conversation digest, role, workspace path, and revision."
              )
            : null,
        goalOutcome === "ok" || goalOutcome === "failed"
            ? React.createElement(
                  "p",
                  { role: "status" },
                  goalOutcome === "ok"
                      ? "ChatGPT goal updated."
                      : "ChatGPT goal update failed; refresh the page to confirm the latest revision and dispatch state."
              )
            : null,
        // Gateway health comes first and stands alone: the optional ChatGPT tunnel
        // is a client of the gateway, and losing it never disables local MCP access.
        React.createElement(McpGatewayPanel, { gateway: result.data.gateway }),
        React.createElement(RecoveryBlockersPanel, {
            report: recoveryResult.kind === "ok" ? recoveryResult.data : null
        }),
        React.createElement(ExternalWorkspaceAdmissionsPanel, {
            admissions: externalResult.kind === "ok" ? externalResult.data : null,
            roles: result.data.gateway.roles,
            pageOffsets
        }),
        React.createElement(ChatgptGoalsPanel, {
            goals: goalsResult.kind === "ok" ? goalsResult.data : null,
            pageOffsets
        }),
        React.createElement(ChatgptTunnelPanel, {
            status: tunnelResult.kind === "ok" ? tunnelResult.data : null
        }),
        React.createElement(McpsView, {
            servers,
            runtime,
            sourceValidity: result.data.valid,
            validationIssues: result.data.issues
        })
    );
}
