import React from "react";

import { Icon } from "../icons/Icon.ts";

/**
The Console's one pending-state indicator.

A pending state means "the answer is on its way", and a spinning circle says
that without a sentence. The words go to assistive technology instead: the
spinner is a polite live status whose accessible name is the short `label`,
so a screen reader still hears what is loading while a sighted reader sees
only motion. Explanatory prose belongs to the states that have something to
explain -- empty, unavailable, failed -- never to this one.

`motion-reduce:animate-none` keeps the glyph still for readers who ask for
reduced motion; the circle stays visible, so the state is not lost.
*/
export interface LoadingSpinnerProperties {
    /**
  What is loading, in a few words. Announced, not displayed.
  */
    readonly label: string;
    readonly size?: number | undefined;
    readonly className?: string | undefined;
    /**
  Extra data attributes for the spinner's root, so a caller's route-level
  marker stays on the element that carries the status role.
  */
    readonly dataAttributes?: Readonly<Record<`data-${string}`, string>> | undefined;
}

export function LoadingSpinner({ label, size = 20, className, dataAttributes }: LoadingSpinnerProperties): React.JSX.Element {
    return React.createElement(
        "span",
        {
            role: "status",
            "aria-live": "polite",
            "aria-busy": true,
            // A `status` region is not named by what it contains, so the label
            // is given to the element itself. The name is how a reader finds
            // the pending state; the text below is how a live region announces
            // it, and the two say the same thing in the two ways a reader
            // meets it.
            "aria-label": label,
            "data-loading-spinner": "",
            className: `inline-flex items-center justify-center text-fg-secondary${className === undefined ? "" : ` ${className}`}`,
            ...dataAttributes
        },
        React.createElement(Icon, { name: "spinner", size, className: "animate-spin motion-reduce:animate-none" }),
        React.createElement("span", { className: "sr-only" }, label)
    );
}
