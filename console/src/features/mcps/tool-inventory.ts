import { compareStrings, type McpToolInventoryRole, type McpToolInventoryTool } from "@simulatorlife/autodev-core";

/**
One exact definition of a tool, and the roles the server gave it to.
*/
export interface ToolVariant {
    readonly tool: McpToolInventoryTool;
    readonly roles: readonly string[];
}

/**
A tool by name. It holds more than one variant when roles were given
definitions that differ in any way.
*/
export interface InventoryTool {
    readonly name: string;
    readonly variants: readonly ToolVariant[];
}

/**
A value as text that does not depend on the order its keys arrived in.
*/
function canonicalText(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map((item) => canonicalText(item)).join(",")}]`;
    if (typeof value === "object" && value !== null) {
        const entries = Object.entries(value).toSorted(([left], [right]) => compareStrings(left, right));
        return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalText(item)}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "undefined";
}

/**
The inventory by tool instead of by role.

Two roles share a variant only when their definitions are exactly the same. A
definition that differs in its schema, its description, a hint or in what was
shortened stays its own variant, because which one a role sees can matter.
*/
export function inventoryTools(roles: readonly McpToolInventoryRole[]): readonly InventoryTool[] {
    const byName = new Map<string, Map<string, { tool: McpToolInventoryTool; roles: string[] }>>();
    for (const role of roles) {
        for (const tool of role.tools) {
            const variants = byName.get(tool.name) ?? new Map<string, { tool: McpToolInventoryTool; roles: string[] }>();
            byName.set(tool.name, variants);
            const definition = canonicalText(tool);
            const variant = variants.get(definition);
            if (variant === undefined) variants.set(definition, { tool, roles: [role.role] });
            else variant.roles.push(role.role);
        }
    }
    return Array.from(byName, ([name, variants]) => ({ name, variants: variants.values().toArray() })).toSorted((left, right) =>
        compareStrings(left.name, right.name)
    );
}

export function isToolSearchMatch(tool: InventoryTool, search: string): boolean {
    const needle = search.trim().toLowerCase();
    return (
        needle === "" ||
        tool.name.toLowerCase().includes(needle) ||
        tool.variants.some((variant) => variant.tool.description?.toLowerCase().includes(needle) === true)
    );
}

/**
What the server says a tool may do, in words. The hints are the server's own
advice: nothing here enforces them, and a missing hint is unknown.
*/
export function accessHint(tool: McpToolInventoryTool): string {
    const annotations = tool.annotations;
    if (annotations?.readOnlyHint === true) return "Says it only reads";
    if (annotations?.destructiveHint === true) return "Says it may delete or overwrite";
    if (annotations?.readOnlyHint === false) return "Says it may change things";
    return "Does not say what it changes";
}
