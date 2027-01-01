import React from "react";

import { InstantDisplay } from "../ui/InstantDisplay.ts";

export interface StaleReadingNoticeProperties {
    /**
    What is stale, as the start of the sentence: "Live counts are stale".
    */
    readonly subject: string;
    /**
    Why the latest reading failed.
    */
    readonly message: string;
    /**
    When the reading still on the page was taken.
    */
    readonly observedAt: string;
}

/**
The notice a retained reading carries.

A stale reading is not a quiet one. The numbers on the page are the last
thing that was true, and the operator has to be told they are no longer
current -- a count that looks current and is not is worse than no count.
*/
export function StaleReadingNotice({ subject, message, observedAt }: StaleReadingNoticeProperties): React.JSX.Element {
    return React.createElement(
        "p",
        { role: "status", className: "text-sm text-warning", "data-live-projection-state": "stale" },
        `${subject}: ${message} Last updated `,
        React.createElement(InstantDisplay, { value: observedAt, label: "Last updated" }),
        "."
    );
}
