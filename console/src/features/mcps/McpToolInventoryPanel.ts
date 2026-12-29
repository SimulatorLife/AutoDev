"use client";

import type { ControlApiMcpToolInventoryResponse, McpToolInventoryRole, McpToolInventoryTool } from "@simulatorlife/autodev-core";
import React from "react";

import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { LoadingSpinner } from "../../components/status/LoadingSpinner.ts";
import { NOT_OBSERVED_STATUS, StatusBadge } from "../../components/status/StatusBadge.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { MUTED_BODY_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { readBoundedJsonResponse } from "../../lib/bounded-response.ts";
import { agentDetailHref, mcpToolPath } from "../../lib/routes.ts";

function coverageBadge(coverage: ControlApiMcpToolInventoryResponse["coverage"]): React.ReactElement {
    if (coverage === "complete") return React.createElement(StatusBadge, { status: "ready", label: "Complete inventory" });
    if (coverage === "partial") return React.createElement(StatusBadge, { status: "pending", label: "Partial inventory" });
    return React.createElement(StatusBadge, { status: NOT_OBSERVED_STATUS, label: "Not observed" });
}

function roleStatusBadge(role: McpToolInventoryRole): React.ReactElement {
    if (role.status === "observed") return React.createElement(StatusBadge, { status: "ready", label: "Observed" });
    if (role.status === "partial") return React.createElement(StatusBadge, { status: "pending", label: "Partial" });
    return React.createElement(StatusBadge, { status: NOT_OBSERVED_STATUS, label: "Not observed" });
}

function discoveryReason(reason: McpToolInventoryRole["reason"]): string | null {
    if (reason === "gateway_unavailable") return "The role's gateway surface is unavailable.";
    if (reason === "discovery_failed") return "Tool discovery did not complete.";
    if (reason === "inventory_limit") return "Some tool metadata exceeded the safe display limit.";
    return null;
}

function schemaDetails(label: string, schema: Record<string, unknown>): React.ReactElement {
    return React.createElement(
        "details",
        { className: "min-w-0 rounded border border-border px-3 py-2" },
        React.createElement("summary", { className: "cursor-pointer font-medium" }, label),
        React.createElement(
            "pre",
            { className: "mt-2 max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded bg-surface-raised p-2 text-xs" },
            JSON.stringify(schema, null, 2)
        )
    );
}

function annotationRows(tool: McpToolInventoryTool): React.ReactNode {
    const annotations = tool.annotations;
    if (!annotations) return null;
    const hints = [
        annotations.readOnlyHint === undefined ? null : `Read-only hint: ${String(annotations.readOnlyHint)}`,
        annotations.destructiveHint === undefined ? null : `Destructive hint: ${String(annotations.destructiveHint)}`,
        annotations.idempotentHint === undefined ? null : `Idempotent hint: ${String(annotations.idempotentHint)}`,
        annotations.openWorldHint === undefined ? null : `Open-world hint: ${String(annotations.openWorldHint)}`
    ].filter((hint): hint is string => hint !== null);
    if (annotations.title) hints.unshift(`Title: ${annotations.title}`);
    if (hints.length === 0) return null;
    return React.createElement("p", { className: MUTED_META_CLASS }, `Server metadata: ${hints.join(" · ")}`);
}

function toolCard(server: string, tool: McpToolInventoryTool): React.ReactElement {
    const toolLink = React.createElement(EntityLink, { href: mcpToolPath(server, tool.name) }, tool.name);
    return React.createElement(
        "li",
        {
            key: tool.name,
            className: "flex min-w-0 flex-col gap-2 rounded border border-border p-3",
            "data-mcp-live-tool": tool.name
        },
        React.createElement("h5", { className: "break-words font-mono font-semibold" }, toolLink),
        tool.description ? React.createElement("p", { className: MUTED_BODY_CLASS }, tool.description) : null,
        tool.descriptionTruncated
            ? React.createElement("p", { className: MUTED_META_CLASS }, "Description shortened to fit the response limit.")
            : null,
        annotationRows(tool),
        tool.annotationsTruncated
            ? React.createElement("p", { className: MUTED_META_CLASS }, "Some server annotation metadata was shortened.")
            : null,
        tool.schemaTruncated
            ? React.createElement("p", { className: MUTED_META_CLASS }, "Input/output schemas exceeded the safe display limit and were omitted.")
            : React.createElement(
                  "div",
                  { className: "flex min-w-0 flex-col gap-2 sm:flex-row" },
                  tool.inputSchema === null
                      ? React.createElement("p", { className: MUTED_META_CLASS }, "The server did not provide an input schema.")
                      : schemaDetails("Input schema", tool.inputSchema),
                  tool.outputSchema === null
                      ? React.createElement("p", { className: MUTED_META_CLASS }, "The server did not provide an output schema.")
                      : schemaDetails("Output schema", tool.outputSchema)
              )
    );
}

function roleSection(server: string, role: McpToolInventoryRole): React.ReactElement {
    const badge = roleStatusBadge(role);
    const reason = discoveryReason(role.reason);
    const roleLink = React.createElement(EntityLink, { href: agentDetailHref(role.role) }, role.role);
    return React.createElement(
        "section",
        {
            key: role.role,
            className: "flex min-w-0 flex-col gap-3 border-t border-border pt-3",
            "data-mcp-tool-inventory-role": role.role,
            "data-mcp-tool-inventory-status": role.status,
            "aria-label": `Tools available to ${role.role}`
        },
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center gap-2" },
            React.createElement("h4", { className: "font-semibold" }, roleLink),
            badge
        ),
        reason ? React.createElement("p", { className: MUTED_BODY_CLASS }, reason) : null,
        role.status === "observed" && role.tools.length === 0
            ? React.createElement("p", { className: MUTED_BODY_CLASS }, "The server returned no tools for this role.")
            : null,
        role.tools.length > 0
            ? React.createElement("ul", { className: "flex min-w-0 flex-col gap-2" }, ...role.tools.map((tool) => toolCard(server, tool)))
            : null
    );
}

function observedInventory(inventory: ControlApiMcpToolInventoryResponse): React.ReactElement {
    return React.createElement(
        React.Fragment,
        null,
        inventory.observedAt ? React.createElement(InstantDisplay, { value: inventory.observedAt, label: "Tool inventory observed" }) : null,
        inventory.roles.length === 0
            ? React.createElement("p", { className: MUTED_BODY_CLASS }, "No configured role has access to this MCP server.")
            : React.createElement(
                  "div",
                  { className: "flex min-w-0 flex-col gap-3" },
                  ...inventory.roles.map((role) => roleSection(inventory.server, role))
              )
    );
}

export function McpToolInventoryPanel({ server }: { readonly server: string }): React.ReactElement {
    type InventoryState =
        | { readonly kind: "loading" }
        | { readonly kind: "unavailable" }
        | { readonly kind: "observed"; readonly inventory: ControlApiMcpToolInventoryResponse };
    const [state, setState] = React.useState<InventoryState>({ kind: "loading" });
    React.useEffect(() => {
        const controller = new AbortController();
        let isActive = true;
        async function loadInventory(): Promise<void> {
            try {
                const response = await fetch(`/api/mcps/${encodeURIComponent(server)}/tools`, { cache: "no-store", signal: controller.signal });
                if (!response.ok) throw new Error("MCP tool inventory unavailable");
                const bodyRead = await readBoundedJsonResponse(response, {
                    maxBytes: 4 * 1024 * 1024,
                    timeoutMs: 15_000,
                    signal: controller.signal,
                    label: "MCP tool inventory response"
                });
                if (bodyRead.kind !== "ok") throw new Error("MCP tool inventory response invalid");
                const { controlApiMcpToolInventoryResponseSchema } = await import("@simulatorlife/autodev-core");
                const parsed = controlApiMcpToolInventoryResponseSchema.safeParse(bodyRead.data);
                if (!parsed.success || parsed.data.server !== server) throw new Error("MCP tool inventory response invalid");
                if (isActive) setState({ kind: "observed", inventory: parsed.data });
            } catch {
                if (isActive && !controller.signal.aborted) setState({ kind: "unavailable" });
            }
        }
        void loadInventory();
        return () => {
            isActive = false;
            controller.abort();
        };
    }, [server]);

    return React.createElement(
        "div",
        {
            className: "flex min-w-0 flex-col gap-3",
            "data-mcp-tool-inventory": state.kind,
            "aria-busy": state.kind === "loading"
        },
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center gap-2" },
            React.createElement("h3", { className: "text-base font-semibold text-fg" }, "Live server tool inventory"),
            state.kind === "observed" ? coverageBadge(state.inventory.coverage) : null
        ),
        state.kind === "loading"
            ? React.createElement(LoadingSpinner, { label: `Discovering tools from ${server}` })
            : state.kind === "unavailable"
              ? React.createElement(
                    "div",
                    { className: "flex flex-wrap items-center gap-2" },
                    React.createElement(StatusBadge, { status: "unavailable", label: "Live inventory unavailable" }),
                    React.createElement("p", { className: MUTED_BODY_CLASS }, "The Runtime could not read this server's current tools/list response.")
                )
              : observedInventory(state.inventory)
    );
}
