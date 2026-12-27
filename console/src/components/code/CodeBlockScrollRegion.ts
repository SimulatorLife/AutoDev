"use client";

import React, { useEffect, useRef } from "react";

import { CopyTextButton } from "../ui/CopyTextButton.ts";

const ROLE_ATTRIBUTE = "role";
const REGION_ROLE = "region";
const TAB_INDEX_ATTRIBUTE = "tabindex";
const ARIA_LABEL_ATTRIBUTE = "aria-label";
const SCROLLABLE_CODE_BLOCK_LABEL = "Scrollable code block";

function restoreAttribute(element: HTMLElement, attributeName: string, value: string | null): void {
    element.toggleAttribute(attributeName, value !== null);
    if (value !== null) element.setAttribute(attributeName, value);
}

export interface CodeBlockScrollRegionProperties {
    readonly children?: React.ReactNode | undefined;
    readonly copy?: { readonly label: string; readonly value: string } | undefined;
}

/**
Make an overflowing read-only code block reachable without a pointer.

The pre itself becomes a named region and tab stop only when its rendered
content exceeds its visible box. Resize observation keeps that decision current
when the viewport or the containing layout changes.
*/
export function CodeBlockScrollRegion({ children, copy }: CodeBlockScrollRegionProperties): React.JSX.Element {
    const containerReference = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const pre = containerReference.current?.querySelector<HTMLPreElement>("pre");
        let observer: ResizeObserver | null = null;

        if (pre !== null && pre !== undefined) {
            const scrollBlock: HTMLPreElement = pre;
            const originalRole = scrollBlock.getAttribute(ROLE_ATTRIBUTE);
            const originalTabIndex = scrollBlock.getAttribute(TAB_INDEX_ATTRIBUTE);
            const originalLabel = scrollBlock.getAttribute(ARIA_LABEL_ATTRIBUTE);

            function updateScrollRegion(): void {
                const isScrollable = scrollBlock.scrollHeight > scrollBlock.clientHeight || scrollBlock.scrollWidth > scrollBlock.clientWidth;
                if (isScrollable) {
                    scrollBlock.setAttribute(ROLE_ATTRIBUTE, REGION_ROLE);
                    scrollBlock.setAttribute(TAB_INDEX_ATTRIBUTE, "0");
                    if (originalLabel === null) scrollBlock.setAttribute(ARIA_LABEL_ATTRIBUTE, SCROLLABLE_CODE_BLOCK_LABEL);
                    return;
                }

                restoreAttribute(scrollBlock, ROLE_ATTRIBUTE, originalRole);
                restoreAttribute(scrollBlock, TAB_INDEX_ATTRIBUTE, originalTabIndex);
                restoreAttribute(scrollBlock, ARIA_LABEL_ATTRIBUTE, originalLabel);
            }

            updateScrollRegion();
            if (typeof ResizeObserver !== "undefined") {
                observer = new ResizeObserver(updateScrollRegion);
                observer.observe(scrollBlock);
                if (scrollBlock.parentElement !== null) observer.observe(scrollBlock.parentElement);
            }
        }

        return () => observer?.disconnect();
    }, []);

    return React.createElement(
        "div",
        {
            ref: containerReference,
            className: "flex w-full min-w-0 flex-col items-start gap-2"
        },
        copy === undefined ? null : React.createElement(CopyTextButton, copy),
        children
    );
}
