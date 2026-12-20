import type { ToolCatalogItem } from "@simulatorlife/autodev-core";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import React from "react";

import { mcpLiveProjectionFromRead } from "../../../src/components/mcp-live/mcp-live-projection.ts";
import { McpLiveProjectionProvider } from "../../../src/components/mcp-live/McpLiveProjectionProvider.ts";
import { ResourceUnavailable } from "../../../src/components/status/ResourceUnavailable.ts";
import { type McpDeclarationSaveOutcome, McpDetailView } from "../../../src/features/mcps/McpDetailView.ts";
import { editorBaseRevisionFromQuery } from "../../../src/lib/server/canonical-source.ts";
import { catalogueDetailOutcome, catalogueObservation } from "../../../src/lib/server/catalogue-detail.ts";
import { controlApiFailureCode, fetchMcpApplied, fetchMcpRuntime, fetchMcps, fetchTools } from "../../../src/lib/server/control-api.ts";
import { mcpLiveReadFromResult } from "../../../src/lib/server/mcp-live-projection.ts";
import { ConsolePageShell, controlApiCredentialUnavailable, readNodeContext } from "../../_console.ts";

export const dynamic = "force-dynamic";

function firstSearchParameter(raw: string | string[] | undefined): string | undefined {
    return Array.isArray(raw) ? raw[0] : raw;
}

/**
The outcome the last write ended in, when the redirect named one.

A query value that is not an outcome is not an outcome: it is ignored, and
the page reports no write at all rather than a write it did not measure.
*/
function mcpSaveOutcome(value: string | string[] | undefined): McpDeclarationSaveOutcome | undefined {
    const outcome = firstSearchParameter(value);
    return (["conflict", "validation", "apply-failed", "failed"] as const).find((candidate) => candidate === outcome);
}

function configuredToolsForServer(toolsResult: Awaited<ReturnType<typeof fetchTools>> | null, serverName: string): readonly ToolCatalogItem[] | null {
    if (toolsResult?.kind !== "ok" || toolsResult.data.coverage !== "partial") return null;
    return toolsResult.data.tools.filter((tool) => tool.server === serverName);
}

/**
The resource's own name, taken from the route parameter rather than from a
second fetch of the resource. The page body already reads the same
parameter, and a metadata function that fetched would double every
detail-page request.
*/
export async function generateMetadata({ params }: { readonly params: Promise<{ readonly name: string }> }): Promise<Metadata> {
    const { name } = await params;
    return { title: `${name} · MCPs` };
}

export default async function McpDetailPage({
    params,
    searchParams
}: {
    readonly params: Promise<{ readonly name: string }>;
    readonly searchParams?: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
    const [{ name }, resolvedSearchParameters] = await Promise.all([
        params,
        searchParams ?? Promise.resolve({} as Record<string, string | string[] | undefined>)
    ]);
    const activeTab = firstSearchParameter(resolvedSearchParameters.tab);
    const { section, config } = readNodeContext("/mcps");
    if (!config) {
        return React.createElement(ConsolePageShell, { section }, controlApiCredentialUnavailable("MCP server configuration"));
    }

    // Three MCP reads, fetched together: the declaration, what the Runtime has
    // reached, and what the Runtime applied. Each answers a different question
    // and the page composes them.
    const [result, runtimeResult, appliedResult, toolsResult] = await Promise.all([
        fetchMcps(config),
        fetchMcpRuntime(config),
        fetchMcpApplied(config),
        activeTab === "tools" ? fetchTools(config) : Promise.resolve(null)
    ]);
    if (result.kind !== "ok") {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: "MCP server details could not be loaded",
                code: controlApiFailureCode(result),
                message: result.message
            })
        );
    }

    const server = result.data.servers.find((entry) => entry.name === name);
    // A server the declaration does not hold has no page -- but only when the
    // declaration was read. An invalid declaration publishes no servers because
    // it could not be applied, and an unobserved one publishes none because
    // nothing about it was read; a server that was there a moment ago is still
    // there. Both answer "this server could not be read", with the reason,
    // rather than "this server does not exist", which is a claim nobody made.
    const outcome = catalogueDetailOutcome({
        subject: "MCP server",
        source: "canonical MCP declaration",
        invalidCode: "autodev_console_mcps_catalogue_invalid",
        unobservedCode: "autodev_console_mcps_catalogue_not_observed",
        observation: catalogueObservation(result.data.valid, result.data.issues)
    });
    if (!server && outcome.kind === "unavailable") {
        return React.createElement(
            ConsolePageShell,
            { section },
            React.createElement(ResourceUnavailable, {
                title: outcome.title,
                code: outcome.code,
                message: outcome.message,
                hint: outcome.hint
            })
        );
    }
    if (!server) notFound();
    // The whole observation read is handed to the view, which joins it by name:
    // a server the Runtime has never seen has no record in it, and an
    // unreadable read is a different state again.
    const runtime = runtimeResult.kind === "ok" ? runtimeResult.data : null;
    // The browser polls the gateway's published observation rather than asking
    // the router to re-render the whole route every five seconds.
    const liveRead = mcpLiveReadFromResult(runtimeResult);
    const liveProjection = liveRead === undefined ? undefined : mcpLiveProjectionFromRead(liveRead);
    // An unreadable applied read is not an applied configuration with nothing in
    // it, and the page says which of the two it is.
    const applied = appliedResult.kind === "ok" ? appliedResult.data : null;

    const saveOutcome = mcpSaveOutcome(resolvedSearchParameters.save);
    // The editor writes against the revision it was filled from. A refused write
    // leaves the browser holding the operator's edit, so the page keeps the
    // revision that edit was written for rather than the revision the
    // declaration has moved to.
    const editorRevision = editorBaseRevisionFromQuery(resolvedSearchParameters.based) ?? result.data.revision;
    const configuredTools = configuredToolsForServer(toolsResult, server.name);

    return React.createElement(
        ConsolePageShell,
        {
            section,
            breadcrumbs: [{ label: section, href: "/mcps" }, { label: server.name }],
            // The badge counts the declared servers, and it is a count only when the
            // declaration was read. An invalid or unreadable declaration publishes
            // an empty list, and a badge with that list's length would claim the
            // target declares no MCP servers -- a claim about the read, not about
            // the target. The list page draws the badge the same way.
            ...(result.data.valid === true && {
                counts: { MCPs: result.data.servers.length }
            })
        },
        React.createElement(
            McpLiveProjectionProvider,
            { initial: liveProjection },
            React.createElement(McpDetailView, {
                server,
                runtime,
                applied,
                revision: result.data.revision,
                editorRevision,
                sourceValidity: result.data.valid,
                configuredTools,
                activeTab,
                ...(saveOutcome && { saveOutcome })
            })
        )
    );
}
