"use client";

import type { ControlApiMcpToolInventoryResponse, McpToolInventoryRole, McpToolInventoryTool } from "@simulatorlife/autodev-core";
import React from "react";

import { EntityLink } from "../../components/navigation/EntityLink.ts";
import { LoadingSpinner } from "../../components/status/LoadingSpinner.ts";
import { NOT_OBSERVED_LABEL, NOT_OBSERVED_STATUS, StatusBadge } from "../../components/status/StatusBadge.ts";
import { Chip, chipList } from "../../components/tables/Chips.ts";
import { TEXT_CONTROL_CLASS } from "../../components/ui/field-classes.ts";
import { InlineCodeText } from "../../components/ui/InlineCodeText.ts";
import { InstantDisplay } from "../../components/ui/InstantDisplay.ts";
import { ACTION_LINK_CLASS, MUTED_BODY_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";
import { readBoundedJsonResponse } from "../../lib/bounded-response.ts";
import { agentDetailHref, mcpToolPath } from "../../lib/routes.ts";
import { accessHint, type InventoryTool, inventoryTools, isToolSearchMatch, type ToolVariant } from "./tool-inventory.ts";

function coverageBadge(coverage: ControlApiMcpToolInventoryResponse["coverage"]): React.ReactElement {
    if (coverage === "complete") return React.createElement(StatusBadge, { status: "ready", label: "Complete inventory" });
    if (coverage === "partial") return React.createElement(StatusBadge, { status: "pending", label: "Partial inventory" });
    return React.createElement(StatusBadge, { status: NOT_OBSERVED_STATUS, label: NOT_OBSERVED_LABEL });
}

function roleStatusBadge(role: McpToolInventoryRole): React.ReactElement {
    if (role.status === "observed") return React.createElement(StatusBadge, { status: "ready", label: "Observed" });
    if (role.status === "partial") return React.createElement(StatusBadge, { status: "pending", label: "Partial" });
    return React.createElement(StatusBadge, { status: NOT_OBSERVED_STATUS, label: NOT_OBSERVED_LABEL });
}

function discoveryReason(reason: McpToolInventoryRole["reason"]): string | null {
    if (reason === "gateway_unavailable") return "The role's gateway surface is unavailable.";
    if (reason === "discovery_failed") return "Tool discovery did not complete.";
    if (reason === "inventory_limit") return "Some tool metadata exceeded the safe display limit.";
    return null;
}

const WRAPPING_ROW_CLASS = "flex flex-wrap items-center gap-2";
const DETAIL_STACK_CLASS = "flex min-w-0 flex-col gap-2";

function schemaDetails(label: string, schema: Record<string, unknown>): React.ReactElement {
    return React.createElement(
        "details",
        { className: "min-w-0 border-t border-border pt-2" },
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

function roleLinks(roles: readonly string[]): React.ReactElement {
    return chipList({
        items: roles,
        renderItem: (role) => React.createElement(Chip, { href: agentDetailHref(role), label: `Open agent ${role}` }, role),
        emptyLabel: "No role"
    });
}

function variantDetails({ tool, roles }: ToolVariant, isOnlyVariant: boolean): React.ReactElement {
    const schemas = tool.schemaTruncated
        ? React.createElement("p", { className: MUTED_META_CLASS }, "Input/output schemas exceeded the safe display limit and were omitted.")
        : React.createElement(
              "div",
              { className: `${DETAIL_STACK_CLASS} sm:flex-row` },
              tool.inputSchema === null
                  ? React.createElement("p", { className: MUTED_META_CLASS }, "The server did not provide an input schema.")
                  : schemaDetails("Input schema", tool.inputSchema),
              tool.outputSchema === null
                  ? React.createElement("p", { className: MUTED_META_CLASS }, "The server did not provide an output schema.")
                  : schemaDetails("Output schema", tool.outputSchema)
          );
    return React.createElement(
        "div",
        {
            key: roles.join(" "),
            className: `${DETAIL_STACK_CLASS} ${isOnlyVariant ? "" : "border-t border-border pt-3"}`,
            "data-mcp-tool-variant": roles.join(" ")
        },
        React.createElement(
            "div",
            { className: WRAPPING_ROW_CLASS },
            React.createElement("span", { className: MUTED_META_CLASS }, isOnlyVariant ? "Listed for" : "This definition is listed for"),
            roleLinks(roles)
        ),
        tool.description
            ? React.createElement("p", { className: MUTED_BODY_CLASS }, React.createElement(InlineCodeText, { text: tool.description }))
            : React.createElement("p", { className: MUTED_META_CLASS }, "The server gave no description."),
        tool.descriptionTruncated
            ? React.createElement("p", { className: MUTED_META_CLASS }, "Description shortened to fit the response limit.")
            : null,
        annotationRows(tool),
        tool.annotationsTruncated
            ? React.createElement("p", { className: MUTED_META_CLASS }, "Some server annotation metadata was shortened.")
            : null,
        schemas
    );
}

/**
One tool as a row: what it is, what it says it may do and who it is listed for.
Its whole description, every hint and both schemas open beneath it.
*/
function toolRow(server: string, tool: InventoryTool, roleCount: number): React.ReactElement {
    const listedFor = tool.variants.flatMap((variant) => variant.roles);
    const hints = [...new Set(tool.variants.map((variant) => accessHint(variant.tool)))];
    const isOnlyVariant = tool.variants.length === 1;
    const description = tool.variants[0]?.tool.description ?? "No description";
    const reach = listedFor.length === roleCount && roleCount > 1 ? `all ${roleCount} roles` : listedFor.join(", ");
    const summary = React.createElement(
        "summary",
        { className: "cursor-pointer" },
        React.createElement("span", { className: "wrap-anywhere font-mono font-semibold" }, tool.name),
        React.createElement(
            "span",
            { className: `block truncate ${MUTED_BODY_CLASS}`, title: description },
            React.createElement(InlineCodeText, { text: description })
        ),
        React.createElement(
            "span",
            { className: `block ${MUTED_META_CLASS}` },
            [isOnlyVariant ? hints[0] : `${tool.variants.length} definitions that differ by role`, `Listed for ${reach}`].join(" · ")
        )
    );
    const toolLink = React.createElement(
        EntityLink,
        { href: mcpToolPath(server, tool.name), className: `inline-flex min-h-6 w-fit items-center text-xs ${ACTION_LINK_CLASS}` },
        `Open tool ${tool.name}`
    );
    const body = React.createElement(
        "div",
        { className: "mt-3 flex min-w-0 flex-col gap-3" },
        ...tool.variants.map((variant) => variantDetails(variant, isOnlyVariant)),
        toolLink
    );
    return React.createElement(
        "li",
        { key: tool.name, "data-mcp-live-tool": tool.name },
        React.createElement("details", { className: "min-w-0 rounded border border-border p-3" }, summary, body)
    );
}

/**
What the server answered for each role, so a role that was not read is never
mistaken for a role with no tools.
*/
function roleCoverage(role: McpToolInventoryRole): React.ReactElement {
    const reason = discoveryReason(role.reason);
    const count = `${role.tools.length} tool${role.tools.length === 1 ? "" : "s"}`;
    const detail =
        role.status === "unavailable"
            ? reason
            : role.status === "partial"
              ? `${count} read. ${reason ?? ""}`.trim()
              : role.tools.length === 0
                ? "The server returned no tools for this role."
                : count;
    return React.createElement(
        "li",
        {
            key: role.role,
            className: WRAPPING_ROW_CLASS,
            "data-mcp-tool-inventory-role": role.role,
            "data-mcp-tool-inventory-status": role.status
        },
        React.createElement(EntityLink, { href: agentDetailHref(role.role), className: "font-mono text-sm" }, role.role),
        roleStatusBadge(role),
        React.createElement("span", { className: MUTED_META_CLASS }, detail)
    );
}

function LiveToolList({
    server,
    tools,
    roleCount
}: {
    readonly server: string;
    readonly tools: readonly InventoryTool[];
    readonly roleCount: number;
}): React.ReactElement {
    const [search, setSearch] = React.useState("");
    const searchId = React.useId();
    const shown = tools.filter((tool) => isToolSearchMatch(tool, search));
    const rows = shown.map((tool) => toolRow(server, tool, roleCount));
    return React.createElement(
        "div",
        { className: "flex min-w-0 flex-col gap-3" },
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            "This is what the server lists for each role. What a tool says about itself is advice from the server, and a role still needs its own grant to call it."
        ),
        React.createElement(
            "div",
            { className: "flex flex-wrap items-center gap-3" },
            React.createElement("label", { htmlFor: searchId, className: "sr-only" }, "Search live tools"),
            React.createElement("input", {
                id: searchId,
                type: "search",
                value: search,
                placeholder: "Search tools by name or description…",
                onChange: (event: React.ChangeEvent<HTMLInputElement>) => setSearch(event.currentTarget.value),
                className: `${TEXT_CONTROL_CLASS} min-w-0 flex-1 basis-48 placeholder-fg-muted`
            }),
            React.createElement("span", { role: "status", className: MUTED_META_CLASS }, `Showing ${shown.length} of ${tools.length} tools`)
        ),
        rows.length === 0
            ? React.createElement("p", { className: MUTED_BODY_CLASS }, "No live tool matches this search.")
            : React.createElement("ul", { className: `${DETAIL_STACK_CLASS} m-0 list-none p-0`, "aria-label": "Live tools" }, ...rows)
    );
}

export function McpToolInventory({ inventory }: { readonly inventory: ControlApiMcpToolInventoryResponse }): React.ReactElement {
    if (inventory.roles.length === 0) {
        return React.createElement("p", { className: MUTED_BODY_CLASS }, "No configured role has access to this MCP server.");
    }
    const tools = inventoryTools(inventory.roles);
    const roles = inventory.roles.map((role) => roleCoverage(role));
    return React.createElement(
        React.Fragment,
        null,
        inventory.observedAt ? React.createElement(InstantDisplay, { value: inventory.observedAt, label: "Tool inventory read" }) : null,
        React.createElement("ul", { className: `${DETAIL_STACK_CLASS} m-0 list-none p-0`, "aria-label": "Roles read" }, ...roles),
        tools.length === 0 ? null : React.createElement(LiveToolList, { server: inventory.server, tools, roleCount: roles.length })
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
            { className: WRAPPING_ROW_CLASS },
            React.createElement("h3", { className: "text-base font-semibold text-fg" }, "Live server tool inventory"),
            state.kind === "observed" ? coverageBadge(state.inventory.coverage) : null
        ),
        state.kind === "loading"
            ? React.createElement(LoadingSpinner, { label: `Discovering tools from ${server}` })
            : state.kind === "unavailable"
              ? React.createElement(
                    "div",
                    { className: WRAPPING_ROW_CLASS },
                    React.createElement(StatusBadge, { status: "unavailable", label: "Live inventory unavailable" }),
                    React.createElement("p", { className: MUTED_BODY_CLASS }, "The Runtime could not read this server's current tools/list response.")
                )
              : React.createElement(McpToolInventory, { inventory: state.inventory })
    );
}
