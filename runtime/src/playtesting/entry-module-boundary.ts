/**
The entry module a game declares, resolved inside the approved checkout.

A game names its entry module in the `playtest.binding` section of its
`autodev.jsonc`. The name is resolved against the workspace root, where that
file lives, and the resolved path must stay inside the checkout the sandbox
mounts read-only. That check lives here so the conformance loader and the
adapter image agree on it, and so it is decided by the one owner of path
containment rather than by a second spelling of it.

Adapter code lives in the game's own source tree; the checkout is the
boundary.
*/
import path from "node:path";

import { isPathWithin } from "@simulatorlife/autodev-data/files";

/**
Resolve a declared entry module, refusing anything outside the checkout.

The module must resolve strictly inside the checkout: the checkout itself is
not a module, and neither is anything above it. A name that resolves one
level above the checkout is refused here rather than being left to fail as a
missing module, because "outside the approved checkout" is the reason worth
reporting.

An absolute name is taken as it is stated and held to the same check.
*/
export function resolveEntryModule(checkoutRoot: string, entry: string): string {
    const boundary = path.resolve(checkoutRoot);
    const resolved = path.resolve(boundary, entry);
    if (resolved === boundary || !isPathWithin(boundary, resolved)) {
        throw new TypeError("The declared entry module must resolve inside the approved checkout.");
    }
    return resolved;
}
