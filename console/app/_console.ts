/**
Server-side helpers shared by every Console route.

Server-only. Imports `./src/lib/server/...` and `./src/components/...`.
Must never be imported from any client component.
*/

import { type CanonicalNavSection, canonicalSectionPurpose } from "@simulatorlife/autodev-core";
import React from "react";

import { AppShell } from "../src/components/layout/AppShell.ts";
import { HydrationMarker } from "../src/components/layout/HydrationMarker.ts";
import type { BreadcrumbsProperties } from "../src/components/navigation/Breadcrumbs.ts";
import { ResourceUnavailable } from "../src/components/status/ResourceUnavailable.ts";
import { canonicalSectionFromPath } from "../src/lib/routes.ts";
import { type ControlApiConfig, readControlApiConfig } from "../src/lib/server/control-api.ts";

export interface NodeContext {
    readonly config: ControlApiConfig | null;
    readonly section: CanonicalNavSection;
}

/**
Resolve the shared, server-only Console context for a route. The control API
configuration is `null` when the service token is missing; the route is
responsible for rendering an explicit unavailable state instead of falling
back to fabricated data.
*/
export function readNodeContext(pathname: string): NodeContext {
    const section = canonicalSectionFromPath(pathname);
    if (!section) {
        throw new Error(`Console route path '${pathname}' does not map to a canonical section.`);
    }
    return { section, config: readControlApiConfig() };
}

/**
The failure shell for a page whose Control API credential is missing.

Eighteen pages open with this guard, and each one used to spell all three
parts itself: the title, the machine code, and the sentence naming the
environment variable. Only the noun varied — "agent configuration",
"governed memory", "tool catalog data" — and that part is genuinely per page.
`/evaluations` names evaluation *results*, because the Runtime exposes one
`GET /control/evaluations` returning retained results and no definitions read
behind it; a page that sent an operator looking for a surface it does not read
would point them at a thing the credential was never going to produce.

The other two parts are not per page, and they are the parts that go stale.
Renaming `AUTODEV_CONTROL_API_TOKEN` or retitling the shell meant eighteen
edits, and the seventeen nobody remembered would have kept pointing at a
variable that no longer exists. The code is load-bearing past the page
too — tests assert on `data-error-code` and logs match on it — so it belongs
in one definition rather than eighteen.

`reads` is the noun phrase only; the sentence around it is fixed.
*/
export function controlApiCredentialUnavailable(reads: string): React.JSX.Element {
    return React.createElement(ResourceUnavailable, {
        title: "Control API credential is not configured",
        code: "autodev_control_api_disabled",
        message: `Set AUTODEV_CONTROL_API_TOKEN in the Next.js server environment to read ${reads}.`
    });
}

/**
Render a Console page with the shared AppShell using the canonical section
for navigation highlighting. Counts are surfaced from the props when known
so the sidebar reflects the loaded resource state.

The header's purpose line is not a prop. It is the canonical resource's own
sentence, resolved from the navigation registry, so every route for a
resource -- its list, its detail, and the states where the read failed --
says the same thing about it, and no page can state a different one or
forget to state one at all.
*/
export function ConsolePageShell({
    section,
    counts,
    actions,
    breadcrumbs,
    children
}: {
    readonly section: CanonicalNavSection;
    readonly counts?: Partial<Record<CanonicalNavSection, number>> | undefined;
    readonly actions?: React.ReactNode | undefined;
    readonly breadcrumbs?: BreadcrumbsProperties["items"] | undefined;
    readonly children?: React.ReactNode;
}): React.JSX.Element {
    return React.createElement(
        AppShell,
        {
            activeSection: section,
            counts,
            description: canonicalSectionPurpose(section),
            actions,
            breadcrumbs
        },
        children,
        // The page's own "the client has taken over" marker, and the last thing in
        // the page: everything the content is made of is mounted before it, so a
        // caller that waits for the marker is waiting for the page's controls to
        // be live rather than for the shell around them. The shell is also what
        // the pending state is rendered with, so the marker cannot live there: a
        // marker the pending state set would report a client that had taken over
        // a page that had not arrived yet.
        React.createElement(HydrationMarker)
    );
}
