/**
The Usage request and response contract is owned by `@simulatorlife/autodev-core`
and validated against Incur's OpenAPI specification at the server client seam.
This module keeps browser callers on that contract without importing server modules.
*/
import type { UsageOperationQuery as UsageQuery } from "@simulatorlife/autodev-core";

export {
    type UsageOperationQuery,
    type UsageOperationQueryFor,
    usageOperationQueryForSelection,
    type UsageOperationResponse,
    type UsageOperationScope,
    type UsageRefreshPayload,
    type UsageRefreshQuery,
    type UsageRefreshScope,
    type UsageResponseFor,
    type UsageScopedPanelResponse,
    type UsageWorkspaceRequestSource
} from "@simulatorlife/autodev-core";

/**
Serialize the generated operation input for the Console's same-origin route.
Arrays use repeated query parameters, matching Incur's OpenAPI encoding.
*/
export function usageApiUrl(query: UsageQuery): string {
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
