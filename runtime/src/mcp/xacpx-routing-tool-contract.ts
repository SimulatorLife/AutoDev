import { isDeepStrictEqual } from "node:util";

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { isRecord, providerRoutingIntentSchema } from "@simulatorlife/autodev-core";
import { z } from "zod";

const constraintSchema = z.toJSONSchema(providerRoutingIntentSchema, { io: "input" });
delete constraintSchema.$schema;

/**
Exact scoped routing is optional on either native delegation operation.
*/
export function hasCanonicalRoutingConstraint(tool: Tool, isBatch: boolean): boolean {
    let scope: Record<string, unknown> = tool.inputSchema;
    if (isBatch) {
        const tasks = isRecord(scope.properties) ? scope.properties.tasks : undefined;
        if (!isRecord(tasks) || tasks.type !== "array" || !isRecord(tasks.items) || tasks.items.type !== "object") return false;
        scope = tasks.items;
    }
    const required = scope.required;
    return (
        (required === undefined ||
            (Array.isArray(required) && required.every((name) => typeof name === "string") && !required.includes("routingConstraint"))) &&
        isRecord(scope.properties) &&
        isDeepStrictEqual(scope.properties.routingConstraint, constraintSchema)
    );
}
