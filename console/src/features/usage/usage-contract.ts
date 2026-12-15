/**
The Usage request and response types are generated from Incur's OpenAPI
specification. This module keeps browser callers on that contract without
importing the server-only Control API client.
*/
import type { UsageFilterSelection } from "@simulatorlife/autodev-core";

import type { operations } from "../../lib/server/operations-openapi.ts";

type UsageOperation = operations["getGetUsage"];

export type UsageOperationQuery = NonNullable<UsageOperation["parameters"]["query"]>;
export type UsageOperationResponse = UsageOperation["responses"][200]["content"]["application/json"]["data"];
export type UsageOperationScope = UsageOperationQuery["scope"];
export type UsageRefreshPayload = Extract<
    UsageOperationResponse,
    { readonly scope: "dashboard-read" | "dashboard-refresh" | "active-sessions-refresh" }
>;
export type UsageRefreshScope = UsageRefreshPayload["scope"];
export type UsageOperationQueryFor<Scope extends UsageOperationScope> = Omit<UsageOperationQuery, "scope"> & {
    readonly scope: Scope;
};
export type UsageWorkspaceRequestSource = Extract<UsageOperationResponse, { readonly scope: "workspace-requests" }>["source"];
export type UsageScopedPanelResponse = Extract<
    UsageOperationResponse,
    { readonly scope: "workspace-requests" | "provider-usage" | "tool-usage" }
>;
export type UsageResponseFor<Query extends UsageOperationQuery> = Extract<
    UsageOperationResponse,
    { readonly scope: Query["scope"] }
>;
export type UsageRefreshQuery = UsageOperationQueryFor<UsageRefreshScope>;

/**
Translate the Usage page's filter selection into the generated operation input.
*/
export function usageOperationQueryForSelection<Scope extends UsageOperationScope>(
    selection: UsageFilterSelection,
    scope: Scope
): UsageOperationQueryFor<Scope> {
    return {
        scope,
        range: selection.range,
        workspace: [...(selection.values.workspace ?? [])],
        provider: [...(selection.values.provider ?? [])],
        model: [...(selection.values.model ?? [])],
        agent: [...(selection.values.agent ?? [])],
        skill: [...(selection.values.skill ?? [])],
        ...(selection.customRange !== undefined && {
            startDate: selection.customRange.startDate,
            endDate: selection.customRange.endDate
        })
    };
}

/**
Serialize the generated operation input for the Console's same-origin route.
Arrays use repeated query parameters, matching Incur's OpenAPI encoding.
*/
export function usageApiUrl(query: UsageOperationQuery): string {
    const parameters = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
            for (const item of value) parameters.append(name, item);
        } else {
            parameters.set(name, String(value));
        }
    }
    return `/api/usage?${parameters.toString()}`;
}
