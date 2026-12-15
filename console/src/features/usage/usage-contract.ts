/**
The Console's own same-origin Usage request path.

The Usage request and response contract is owned by `@simulatorlife/autodev-core`
and validated against Incur's OpenAPI specification at the server client seam.
This module owns only the URL the Console's route reads; the contract itself
is imported from its owner, so no module holds a second home for it.
*/
import type { UsageOperationQuery as UsageQuery } from "@simulatorlife/autodev-core";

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
