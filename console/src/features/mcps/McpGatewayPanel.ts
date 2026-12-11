import type { ControlApiMcpGateway } from "@simulatorlife/autodev-core";
import React from "react";

import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { DETAIL_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { DetailGrid, DetailValue } from "../../components/panels/DetailGrid.ts";
import {
    NOT_OBSERVED_LABEL,
    NOT_OBSERVED_STATUS,
    NOT_OBSERVED_VALUE,
    StatusBadge,
    type StatusBadgeStatus
} from "../../components/status/StatusBadge.ts";
import { Chip, chipList } from "../../components/tables/Chips.ts";
import { MUTED_BODY_CLASS } from "../../components/ui/text-classes.ts";
import { agentDetailHref, mcpDetailHref, mcpToolPath } from "../../lib/routes.ts";

/**
The shared MCP gateway, as the Runtime installed and observes it.

Read-only by contract: role/tool grants are repository-owned, so this panel
shows the role contract's reviewed grants beside the effective ones and
offers no control that changes either. Gateway health is the gateway's own
verdict; the optional ChatGPT tunnel's health is reported separately.
*/
export interface McpGatewayPanelProperties {
    // `null` when the MCP catalog read that carries the gateway failed.
    readonly gateway: ControlApiMcpGateway | null;
}

function gatewayStatus(gateway: ControlApiMcpGateway | null): {
    readonly status: StatusBadgeStatus;
    readonly label: string;
} {
    if (gateway === null) return { status: NOT_OBSERVED_STATUS, label: NOT_OBSERVED_LABEL };
    if (gateway.error !== null) return { status: "error", label: "Unreadable" };
    if (!gateway.installed) return { status: "unavailable", label: "Not installed" };
    return gateway.ready ? { status: "ready", label: "Ready" } : { status: "error", label: "Installed, not ready" };
}

const SERVER_COLLATOR = new Intl.Collator("en");

function grantRows(gateway: ControlApiMcpGateway): readonly React.ReactElement[] {
    const servers = [...new Set([...Object.keys(gateway.reviewed), ...Object.keys(gateway.grants)])].sort(SERVER_COLLATOR.compare);
    return servers.map((server) => {
        const reviewedCount = gateway.reviewed[server]?.length ?? 0;
        const isNarrowed = reviewedCount > (gateway.grants[server]?.length ?? 0);
        return React.createElement(
            DetailValue,
            {
                key: server,
                label: React.createElement(EntityLink, { href: mcpDetailHref(server) }, server),
                valueClassName: null,
                dataAttributes: { "data-mcp-gateway-grant": server }
            },
            chipList({
                items: gateway.grants[server] ?? [],
                renderItem: (tool) =>
                    React.createElement(
                        Chip,
                        { href: tool === "*" ? undefined : mcpToolPath(server, tool), label: `Open tool ${tool} on server ${server}` },
                        tool
                    ),
                emptyLabel: "No effective grant",
                testId: "mcp-gateway-effective-grants"
            }),
            isNarrowed ? React.createElement("p", { className: `mt-1 ${MUTED_BODY_CLASS}` }, `Narrowed from ${String(reviewedCount)} reviewed`) : null
        );
    });
}

/**
The gateway's own detail: the contract fields it reports, the role surfaces
it publishes and the grants the role contract narrows it to.

It is a function of its own because the panel's return nests these elements
one level deeper than the nesting limit for calls allows, and because the
gateway is only known to be present on the branch that shows them. It returns
the fragment the panel would otherwise have inlined, so the rendered tree is
the one it was before.
*/
function gatewayDetails(gateway: ControlApiMcpGateway, grants: readonly React.ReactElement[]): React.JSX.Element {
    // The role the gateway serves is named twice -- as the primary role and in
    // the heading over the grants -- and both are the same agent. The elements
    // are built here rather than inside the grid so that neither the link nor
    // the heading is nested deeper than the call-nesting limit allows.
    const primaryRoleValue = React.createElement(
        DetailValue,
        { label: "Primary role" },
        gateway.role ? roleLink(gateway.role) : NOT_OBSERVED_VALUE
    );
    const grantsHeading = React.createElement(
        "h3",
        { className: SECTION_HEADING_CLASS },
        "Effective grants for ",
        gateway.role ? roleLink(gateway.role) : "the primary role"
    );
    return React.createElement(
        React.Fragment,
        null,
        gateway.error ? React.createElement("p", { className: "text-sm text-error", role: "alert" }, gateway.error) : null,
        React.createElement(
            DetailGrid,
            { columns: 3 },
            React.createElement(DetailValue, { label: "Service" }, gateway.label),
            React.createElement(DetailValue, { label: "Readiness" }, gateway.readinessUrl ?? NOT_OBSERVED_VALUE),
            React.createElement(DetailValue, { label: "Generation" }, gateway.generation ?? NOT_OBSERVED_VALUE),
            primaryRoleValue,
            React.createElement(DetailValue, { label: "Catalogue workspace", rowClassName: "sm:col-span-2" }, gateway.workspace ?? NOT_OBSERVED_VALUE)
        ),
        React.createElement(
            "div",
            { className: "flex min-w-0 flex-col gap-2" },
            React.createElement("h3", { className: SECTION_HEADING_CLASS }, "Published role surfaces"),
            chipList({
                items: gateway.surfaces,
                renderKey: (surface) => surface.role,
                renderItem: (surface) =>
                    React.createElement(
                        "span",
                        {
                            className: "min-w-0 max-w-full break-all font-mono text-sm",
                            title: surface.url
                        },
                        roleLink(surface.role),
                        ` → ${surface.url}`
                    ),
                emptyLabel: gateway.installed ? "No role surface published" : "No surface is published until the gateway is installed",
                testId: "mcp-gateway-surfaces"
            })
        ),
        React.createElement(
            "div",
            { className: "flex flex-col gap-2" },
            grantsHeading,
            React.createElement(
                "p",
                { className: MUTED_BODY_CLASS },
                "Read-only. Grants come from the canonical role contract and `.rulesync/permissions.jsonc`; an operator may only narrow them."
            ),
            grants.length === 0
                ? React.createElement("p", { className: MUTED_BODY_CLASS }, "No reviewed MCP tool grants.")
                : React.createElement(DetailGrid, { columns: 3 }, ...grants)
        )
    );
}

/**
The primary role's own page.

The gateway names the role it serves in two places -- as the primary role and
in each published surface -- and both are the same agent. One helper builds
the link so the two cannot disagree, and so the element is not nested three
calls deep inside the grid that shows it.
*/
function roleLink(role: string | null | undefined): React.ReactNode {
    return role === null || role === undefined ? null : React.createElement(EntityLink, { href: agentDetailHref(role) }, role);
}

export function McpGatewayPanel({ gateway }: McpGatewayPanelProperties): React.JSX.Element {
    const verdict = gatewayStatus(gateway);
    const grants = gateway === null ? [] : grantRows(gateway);
    return React.createElement(
        "section",
        {
            className: `${DETAIL_PANEL_CLASS} flex flex-col gap-4`,
            "aria-labelledby": "mcp-gateway-heading",
            "data-mcp-gateway-status": verdict.label
        },
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center justify-between gap-3" },
            React.createElement("h2", { id: "mcp-gateway-heading", className: SECTION_HEADING_CLASS }, "Shared MCP Gateway"),
            React.createElement(StatusBadge, verdict)
        ),
        gateway === null
            ? React.createElement("p", { className: MUTED_BODY_CLASS }, "Gateway status is unavailable because the MCP catalog could not be read.")
            : gatewayDetails(gateway, grants)
    );
}
