import React from "react";

import { usageSessionEntryHref } from "../../lib/routes.ts";
import { ACTION_LINK_CLASS } from "../ui/text-classes.ts";
import { NavigationLink } from "./NavigationLink.ts";

/**
A redacted session label that opens its session-scoped Usage view.
*/
export function SessionIdentityLink({ sessionId, label }: { readonly sessionId: string; readonly label: string }): React.JSX.Element {
    return React.createElement(
        NavigationLink,
        {
            href: usageSessionEntryHref(sessionId),
            className: `${ACTION_LINK_CLASS} inline-flex min-h-6 items-center`,
            "aria-label": `Open Usage for session ${label}`
        },
        label
    );
}
