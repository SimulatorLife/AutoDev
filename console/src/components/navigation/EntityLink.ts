import React from "react";

import { usageSessionEntryHref } from "../../lib/routes.ts";
import { ACTION_LINK_CLASS, ENTITY_LINK_CLASS } from "../ui/text-classes.ts";
import { NavigationLink } from "./NavigationLink.ts";

type EntityLinkProperties = Omit<React.ComponentProps<typeof NavigationLink>, "children" | "className" | "href"> & {
    readonly href: string | null | undefined;
    readonly children?: React.ReactNode;
    readonly className?: string | undefined;
};

/**
A named Console resource that leads to its own detail page.

When the source does not identify one exact resource, the caller passes no
href and the name stays plain text instead of pointing at a guessed target.
*/
export function EntityLink({ href, className, children, ...properties }: EntityLinkProperties): React.JSX.Element {
    if (href === undefined || href === null || href.length === 0) {
        return React.createElement(React.Fragment, null, children);
    }
    return React.createElement(
        NavigationLink,
        {
            ...properties,
            href,
            className: className ? `${ENTITY_LINK_CLASS} ${className}` : ENTITY_LINK_CLASS
        },
        children
    );
}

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
