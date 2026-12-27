"use client";

import React from "react";

import { Button } from "../forms/Button.ts";
import { requestRouteRefresh, shouldRefreshRoute } from "../navigation/route-refresh.ts";
import { MUTED_META_CLASS } from "../ui/text-classes.ts";

/**
A safe, user-requested retry of the current route's read.

The route refresh owner issues the existing GET again in place, preserving the
current route and query. A failed refresh leaves this panel mounted, so the
button reports that the read is still unavailable and becomes available again.
*/
export function ReadRetryAction(): React.JSX.Element {
    const [isPending, startTransition] = React.useTransition();
    const [feedback, setFeedback] = React.useState<"still-unavailable" | "navigation-pending" | null>(null);
    const hadPendingAttempt = React.useRef(false);

    React.useEffect(() => {
        if (isPending) {
            hadPendingAttempt.current = true;
            return;
        }
        if (!hadPendingAttempt.current) return;
        hadPendingAttempt.current = false;
        setFeedback("still-unavailable");
    }, [isPending]);

    const retry = (): void => {
        setFeedback(null);
        if (!shouldRefreshRoute()) {
            setFeedback("navigation-pending");
            return;
        }
        startTransition(() => requestRouteRefresh());
    };

    const feedbackMessage =
        feedback === "still-unavailable"
            ? "The read is still unavailable after retry."
            : feedback === "navigation-pending"
              ? "Wait for the current page change to finish before retrying."
              : null;

    return React.createElement(
        "div",
        { className: "flex flex-wrap items-center gap-2", "data-resource-retry": "true" },
        React.createElement(
            Button,
            {
                type: "button",
                variant: "secondary",
                size: "compact",
                busy: isPending,
                testId: "resource-retry",
                onClick: retry
            },
            isPending ? "Retrying…" : "Retry"
        ),
        feedbackMessage === null
            ? null
            : React.createElement("span", { className: MUTED_META_CLASS, role: "status", "data-resource-retry-status": feedback }, feedbackMessage)
    );
}
