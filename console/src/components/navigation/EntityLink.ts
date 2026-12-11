import React from "react";

import { ENTITY_LINK_CLASS } from "../ui/text-classes.ts";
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
