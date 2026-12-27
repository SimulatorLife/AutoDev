"use client";

import React, { useEffect, useRef } from "react";

import { CopyTextButton } from "../ui/CopyTextButton.ts";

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
    const containerRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const container = containerRef.current;
        if (container === null) return;
        const pre = container.querySelector<HTMLPreElement>("pre");
        if (pre === null) return;
        const scrollBlock: HTMLPreElement = pre;

        const originalRole = scrollBlock.getAttribute("role");
        const originalTabIndex = scrollBlock.getAttribute("tabindex");
        const originalLabel = scrollBlock.getAttribute("aria-label");

        function updateScrollRegion(): void {
            const isScrollable = scrollBlock.scrollHeight > scrollBlock.clientHeight || scrollBlock.scrollWidth > scrollBlock.clientWidth;
            if (isScrollable) {
                scrollBlock.setAttribute("role", "region");
                scrollBlock.setAttribute("tabindex", "0");
                if (originalLabel === null) scrollBlock.setAttribute("aria-label", "Scrollable code block");
                return;
            }

            if (originalRole === null) scrollBlock.removeAttribute("role");
            else scrollBlock.setAttribute("role", originalRole);
            if (originalTabIndex === null) scrollBlock.removeAttribute("tabindex");
            else scrollBlock.setAttribute("tabindex", originalTabIndex);
            if (originalLabel === null) scrollBlock.removeAttribute("aria-label");
            else scrollBlock.setAttribute("aria-label", originalLabel);
        }

        updateScrollRegion();
        window.addEventListener("resize", updateScrollRegion);

        const observer =
            typeof ResizeObserver === "undefined"
                ? null
                : new ResizeObserver(updateScrollRegion);
        observer?.observe(scrollBlock);
        if (scrollBlock.parentElement !== null) observer?.observe(scrollBlock.parentElement);

        return () => {
            window.removeEventListener("resize", updateScrollRegion);
            observer?.disconnect();
        };
    }, []);

    return React.createElement(
        "div",
        {
            ref: containerRef,
            className: "flex w-full min-w-0 flex-col items-start gap-2"
        },
        copy === undefined ? null : React.createElement(CopyTextButton, copy),
        children
    );
}
