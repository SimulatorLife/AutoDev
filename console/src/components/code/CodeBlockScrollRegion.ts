"use client";

import React, { useEffect, useRef } from "react";

import { CopyTextButton } from "../ui/CopyTextButton.ts";

export interface CodeBlockScrollRegionProperties {
    readonly children: React.ReactNode;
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
        const pre = containerRef.current?.querySelector("pre");
        if (pre === null || pre === undefined) return;

        const originalRole = pre.getAttribute("role");
        const originalTabIndex = pre.getAttribute("tabindex");
        const originalLabel = pre.getAttribute("aria-label");

        function updateScrollRegion(): void {
            const isScrollable = pre.scrollHeight > pre.clientHeight || pre.scrollWidth > pre.clientWidth;
            if (isScrollable) {
                pre.setAttribute("role", "region");
                pre.setAttribute("tabindex", "0");
                if (originalLabel === null) pre.setAttribute("aria-label", "Scrollable code block");
                return;
            }

            if (originalRole === null) pre.removeAttribute("role");
            else pre.setAttribute("role", originalRole);
            if (originalTabIndex === null) pre.removeAttribute("tabindex");
            else pre.setAttribute("tabindex", originalTabIndex);
            if (originalLabel === null) pre.removeAttribute("aria-label");
            else pre.setAttribute("aria-label", originalLabel);
        }

        updateScrollRegion();
        window.addEventListener("resize", updateScrollRegion);

        const observer =
            typeof ResizeObserver === "undefined"
                ? null
                : new ResizeObserver(updateScrollRegion);
        observer?.observe(pre);
        if (pre.parentElement !== null) observer?.observe(pre.parentElement);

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
