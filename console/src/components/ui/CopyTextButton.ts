"use client";

import React from "react";

import { Button } from "../forms/Button.ts";
import { MUTED_META_CLASS } from "./text-classes.ts";

const COPY_CONFIRMATION_MS = 1800;

export interface CopyTextButtonProperties {
    /**
    Exact text the current page already authorizes the operator to see or use.
    Callers must not pass hidden identifiers, credentials, or redacted values.
    */
    readonly value: string;
    /**
    The kind of value, such as "goal ID", "commit SHA", or "verification prompt".
    */
    readonly label: string;
    /**
    Resolve an internal path against the current Console origin before copying.
    */
    readonly absoluteUrl?: boolean | undefined;
}

/**
A small, keyboard-operable action for copying an exact authorized value.

Successful copies get a brief live confirmation. If the browser has no
clipboard permission or API, the control exposes a selectable read-only value
so the operator can copy it manually.
*/
export function CopyTextButton({ value, label, absoluteUrl = false }: CopyTextButtonProperties): React.JSX.Element {
    type CopyStatus = "idle" | "copied" | "unavailable";
    const [status, setStatus] = React.useState<CopyStatus>("idle");
    const [manualCopyValue, setManualCopyValue] = React.useState(value);
    const resetTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const copyOperation = React.useRef(0);

    React.useEffect(
        () => () => {
            copyOperation.current += 1;
            const timer = resetTimer.current;
            if (timer !== null) clearTimeout(timer);
        },
        []
    );

    function clearResetTimer(): void {
        const timer = resetTimer.current;
        if (timer === null) return;
        clearTimeout(timer);
        resetTimer.current = null;
    }

    function showCopied(operation: number): void {
        if (copyOperation.current !== operation) return;
        setStatus("copied");
        resetTimer.current = setTimeout(() => {
            if (copyOperation.current !== operation) return;
            setStatus("idle");
            resetTimer.current = null;
        }, COPY_CONFIRMATION_MS);
    }

    async function handleCopy(): Promise<void> {
        // Older clipboard writes must not replace feedback from a newer click.
        const operation = copyOperation.current + 1;
        copyOperation.current = operation;
        clearResetTimer();
        setStatus("idle");
        let exactValue = value;
        try {
            if (absoluteUrl) exactValue = new URL(value, globalThis.location.origin).href;
            const clipboard = navigator.clipboard;
            if (typeof clipboard?.writeText !== "function") throw new TypeError("Clipboard API is unavailable.");
            await clipboard.writeText(exactValue);
            if (copyOperation.current !== operation) return;
            showCopied(operation);
        } catch {
            if (copyOperation.current !== operation) return;
            setManualCopyValue(exactValue);
            setStatus("unavailable");
        }
    }

    const feedback =
        status === "copied"
            ? React.createElement("span", { role: "status", "aria-live": "polite", className: MUTED_META_CLASS }, "Copied exact " + label + ".")
            : status === "unavailable"
              ? React.createElement(
                    React.Fragment,
                    null,
                    React.createElement(
                        "span",
                        { role: "status", "aria-live": "polite", className: MUTED_META_CLASS },
                        "Clipboard unavailable. Select the exact " + label + " below and copy it."
                    ),
                    React.createElement("input", {
                        type: "text",
                        readOnly: true,
                        value: manualCopyValue,
                        "aria-label": "Exact " + label + " for manual copy",
                        onFocus: (event: React.FocusEvent<HTMLInputElement>) => event.currentTarget.select(),
                        className:
                            "w-48 max-w-full select-all rounded border border-border bg-surface px-2 py-1 font-mono text-xs text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current"
                    })
                )
              : null;

    return React.createElement(
        "span",
        { className: "inline-flex flex-wrap items-center gap-2" },
        React.createElement(
            Button,
            {
                type: "button",
                variant: "outline",
                size: "compact",
                ariaLabel: "Copy exact " + label,
                className: "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current",
                onClick: () => {
                    void handleCopy();
                }
            },
            "Copy " + label
        ),
        feedback
    );
}
