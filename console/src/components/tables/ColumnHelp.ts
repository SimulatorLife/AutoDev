"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

interface ColumnHelpPosition {
    readonly left: number;
    readonly top: number;
    readonly maxWidth: number;
    readonly maxHeight: number;
}

export interface ColumnHelpProperties {
    readonly columnId: string;
    readonly headerText: string;
    readonly explanation: string;
}

const VIEWPORT_GUTTER = 8;
const POPOVER_GAP = 6;
const MAX_POPOVER_WIDTH = 384;

function tooltipPosition(anchor: DOMRect, tooltip: DOMRect, viewportWidth: number, viewportHeight: number): ColumnHelpPosition {
    const maxWidth = Math.max(1, Math.min(MAX_POPOVER_WIDTH, viewportWidth - VIEWPORT_GUTTER * 2));
    const maxHeight = Math.max(1, viewportHeight - VIEWPORT_GUTTER * 2);
    const tooltipWidth = Math.min(tooltip.width, maxWidth);
    const tooltipHeight = Math.min(tooltip.height, maxHeight);
    const left = Math.max(VIEWPORT_GUTTER, Math.min(anchor.left, viewportWidth - VIEWPORT_GUTTER - tooltipWidth));
    const below = anchor.bottom + POPOVER_GAP;
    const above = anchor.top - POPOVER_GAP - tooltipHeight;
    const top = below + tooltipHeight <= viewportHeight - VIEWPORT_GUTTER ? below : above >= VIEWPORT_GUTTER ? above : VIEWPORT_GUTTER;

    return { left, top, maxWidth, maxHeight };
}

/**
A keyboard and touch disclosure for one table column's explanation.

The tooltip is portaled to the document body so the table's horizontal
scrolling region cannot clip it. Its position tracks the trigger while the
page or table scrolls, and the short, closed control stays in the header's
existing wrapping group.
*/
export function ColumnHelp({ columnId, headerText, explanation }: ColumnHelpProperties): React.JSX.Element {
    const triggerReference = useRef<HTMLButtonElement>(null);
    const tooltipReference = useRef<HTMLDivElement>(null);
    const [isOpen, setIsOpen] = useState(false);
    const [position, setPosition] = useState<ColumnHelpPosition | null>(null);
    const tooltipId = useId();

    useEffect(() => {
        if (!isOpen) return () => undefined;

        const trigger = triggerReference.current;
        const tooltip = tooltipReference.current;
        if (trigger === null || tooltip === null) return () => undefined;
        const triggerElement: HTMLButtonElement = trigger;
        const tooltipElement: HTMLDivElement = tooltip;

        function updatePosition(): void {
            const anchor = triggerElement.getBoundingClientRect();
            const popup = tooltipElement.getBoundingClientRect();
            const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
            const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
            const next = tooltipPosition(anchor, popup, viewportWidth, viewportHeight);

            setPosition((current) =>
                current?.left === next.left && current.top === next.top && current.maxWidth === next.maxWidth && current.maxHeight === next.maxHeight
                    ? current
                    : next
            );
        }

        let pendingPositionFrame: number | undefined;
        function schedulePositionUpdate(): void {
            if (pendingPositionFrame !== undefined) return;
            pendingPositionFrame = globalThis.requestAnimationFrame(() => {
                pendingPositionFrame = undefined;
                updatePosition();
            });
        }

        function close(): void {
            setIsOpen(false);
            setPosition(null);
        }

        function dismissOutside(event: PointerEvent): void {
            const target = event.target;
            if (!(target instanceof Node) || triggerElement.contains(target) || tooltipElement.contains(target)) return;
            close();
        }

        function dismissEscape(event: KeyboardEvent): void {
            if (event.key !== "Escape") return;
            event.preventDefault();
            close();
            triggerElement.focus();
        }

        updatePosition();
        const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updatePosition);
        resizeObserver?.observe(triggerElement);
        resizeObserver?.observe(tooltipElement);
        resizeObserver?.observe(document.documentElement);
        window.addEventListener("scroll", schedulePositionUpdate, { capture: true });
        document.addEventListener("pointerdown", dismissOutside, { capture: true });
        document.addEventListener("keydown", dismissEscape);

        return () => {
            if (pendingPositionFrame !== undefined) globalThis.cancelAnimationFrame(pendingPositionFrame);
            resizeObserver?.disconnect();
            window.removeEventListener("scroll", schedulePositionUpdate, { capture: true });
            document.removeEventListener("pointerdown", dismissOutside, { capture: true });
            document.removeEventListener("keydown", dismissEscape);
        };
    }, [isOpen]);

    const trigger = React.createElement(
        "button",
        {
            ref: triggerReference,
            type: "button",
            className:
                "inline-flex min-h-6 min-w-6 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border-strong px-1 text-micro normal-case leading-none text-fg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current",
            "aria-label": `Help for ${headerText}`,
            "aria-expanded": isOpen,
            "aria-controls": isOpen ? tooltipId : undefined,
            "aria-describedby": tooltipId,
            "data-column-help": columnId,
            onClick: () => {
                setPosition(null);
                setIsOpen((open) => !open);
            }
        },
        "?"
    );

    const accessibleDescription = isOpen ? null : React.createElement("span", { id: tooltipId, className: "sr-only" }, explanation);

    const tooltip =
        isOpen && typeof document !== "undefined"
            ? createPortal(
                  React.createElement(
                      "div",
                      {
                          id: tooltipId,
                          ref: tooltipReference,
                          role: "tooltip",
                          className:
                              "z-50 rounded border border-border-strong bg-surface p-3 text-sm normal-case leading-relaxed tracking-normal text-fg shadow-lg break-words",
                          style: {
                              position: "fixed",
                              left: position?.left ?? VIEWPORT_GUTTER,
                              top: position?.top ?? VIEWPORT_GUTTER,
                              width: "max-content",
                              maxWidth: position?.maxWidth ?? "min(24rem, calc(100vw - 1rem))",
                              maxHeight: position?.maxHeight ?? "calc(100vh - 1rem)",
                              overflowY: "auto",
                              visibility: position === null ? "hidden" : "visible"
                          }
                      },
                      explanation
                  ),
                  document.body
              )
            : null;

    return React.createElement(React.Fragment, null, trigger, accessibleDescription, tooltip);
}
