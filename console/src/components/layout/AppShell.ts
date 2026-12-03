"use client";

import type { CanonicalNavSection } from "@simulatorlife/autodev-core";
import { usePathname } from "next/navigation.js";
import React from "react";

import { canonicalNavPath, canonicalSectionFromPath } from "../../lib/routes.ts";
import { PRIMARY_BUTTON_CLASS, SECONDARY_BUTTON_CLASS } from "../forms/Button.ts";
import { AppNav } from "../navigation/AppNav.ts";
import { NavigationLink } from "../navigation/NavigationLink.ts";
import { MUTED_META_CLASS, MUTED_TEXT_CLASS, SECTION_LABEL_CLASS } from "../ui/text-classes.ts";
import { HydrationMarker } from "./HydrationMarker.ts";
import { PageBody } from "./PageBody.ts";
import { DETAIL_PANEL_CLASS, DETAIL_PANEL_SHAPE } from "./Panel.ts";
import { SkipLink } from "./SkipLink.ts";

export interface AppShellProperties {
    /**
  The section this page belongs to.
  
  It is absent for a page that is not one of the Console's sections -- the
  page a bad address lands on, for instance. A page that claims a section it
  does not belong to puts the wrong name in the heading the navigation owner
  announces after a navigation, and marks the wrong item in the rail: the
  operator is told they are on a page they are not on.
  */
    readonly activeSection?: CanonicalNavSection | undefined;
    /**
  The page's own name, for a page that belongs to no section.
  
  Every other page takes its name from the section it belongs to, so this is
  only for the ones that are not a section's page.
  */
    readonly title?: string | undefined;
    readonly counts?: Partial<Record<CanonicalNavSection, number>> | undefined;
    readonly children?: React.ReactNode | undefined;
    readonly actions?: React.ReactNode | undefined;
    /**
  One-line summary of what this resource surface is for. It belongs in the
  shell header rather than in the page body so every resource has exactly one
  title block: a page that repeats its own `h1` under the shell's breadcrumb
  title renders two headings for the same resource.
  */
    readonly description?: string | undefined;
}

export function AppShell({ activeSection, title, counts, children, actions, description }: AppShellProperties): React.JSX.Element {
    /**
  What the page calls itself in the header.
  
  A page that belongs to a section is named by that section; a page that
  belongs to no section is named by itself. It has to name itself either
  way: the heading is the one thing the navigation owner announces after a
  navigation, and a heading that says "Workspaces" on a page that is not
  the Workspaces page announces the wrong resource.
  */
    const heading = title ?? activeSection ?? "AutoDev Console";
    /**
  The heading is focusable so it can receive the focus after an in-place
  navigation -- the navigation owner moves it there, because a focused
  heading is also how the new page is announced -- and it is out of the tab
  order so it is never a stop the operator has to walk past.
  */
    // The brand gives way to the page's own name on narrow screens.
    const titleRow = React.createElement(
        "div",
        { className: "flex items-center gap-3" },
        React.createElement(
            "span",
            {
                className: `hidden ${SECTION_LABEL_CLASS} font-semibold sm:inline`
            },
            "AutoDev Console"
        ),
        React.createElement("span", { className: `hidden sm:inline ${MUTED_TEXT_CLASS}` }, "/"),
        React.createElement(
            "h1",
            {
                className: "text-base sm:text-lg font-bold text-fg truncate",
                title: heading,
                tabIndex: -1
            },
            heading
        )
    );
    const purpose =
        description === undefined
            ? null
            : React.createElement(
                  "p",
                  {
                      className: "line-clamp-2 text-xs leading-snug text-fg-muted break-words",
                      title: description,
                      "data-page-purpose": activeSection ?? ""
                  },
                  description
              );
    const titleBlock = React.createElement("div", { className: "flex min-w-0 flex-col gap-0.5" }, titleRow, purpose);
    const actionBlock =
        actions === undefined
            ? null
            : React.createElement(
                  "div",
                  {
                      className: "flex min-w-0 max-w-full flex-wrap items-center justify-end gap-3"
                  },
                  actions
              );
    // Wrapping keeps the title and actions readable at phone widths.
    const header = React.createElement(
        "header",
        {
            className:
                "min-h-16 border-b border-border bg-surface/50 backdrop-blur px-4 xl:px-8 py-3 flex flex-wrap items-center justify-between gap-6 shrink-0"
        },
        titleBlock,
        actionBlock
    );
    const main = React.createElement(
        "main",
        {
            id: "main-content",
            // The skip link and navigation owner can focus the main region.
            tabIndex: -1,
            // Reserve space at the edge for the focus ring.
            className: "flex-1 flex flex-col min-w-0 overflow-y-auto scroll-pb-1.5"
        },
        header,
        React.createElement("div", { className: "flex-1 p-4 xl:p-8 min-w-0" }, children)
    );
    return React.createElement(
        "div",
        {
            // w-full excludes the classic vertical scrollbar gutter.
            className: "relative flex h-screen w-full bg-background text-fg overflow-hidden font-sans"
        },
        React.createElement(SkipLink),
        React.createElement(AppNav, { activeSection, counts }),
        main
    );
}

/**
The route-level loading boundary keeps the same navigation and page frame
visible while a dynamic page waits for its server-owned data.
*/
export function ConsoleLoadingShell(): React.JSX.Element {
    const pathname = usePathname();
    // An address that names no section loads no section: the old fallback
    // claimed Agents, so the heading and the rail named a page the operator was
    // not on while it was still loading.
    const activeSection = canonicalSectionFromPath(pathname ?? "") ?? undefined;
    return React.createElement(ConsoleLoadingPage, { activeSection });
}

/**
Accessible fallback used while the Console page's server data is pending.
*/
export function ConsoleLoadingPage({ activeSection }: { readonly activeSection: CanonicalNavSection | undefined }): React.JSX.Element {
    const placeholders = Array.from({ length: 3 }, (_, index) =>
        React.createElement("div", {
            key: index,
            className: "h-24 rounded-lg border border-border bg-surface/60"
        })
    );
    const label = React.createElement(
        "p",
        {
            role: "status",
            "aria-live": "polite",
            className: MUTED_TEXT_CLASS
        },
        activeSection === undefined ? "Loading…" : `Loading ${activeSection.toLowerCase()}…`
    );
    const content = React.createElement(
        "div",
        {
            "data-console-loading": activeSection,
            "aria-busy": true,
            className: "flex flex-col gap-4"
        },
        label,
        React.createElement(
            "div",
            {
                "aria-hidden": true,
                className: "grid grid-cols-1 gap-4 sm:grid-cols-3"
            },
            ...placeholders
        ),
        React.createElement("div", {
            "aria-hidden": true,
            className: "h-80 rounded-lg border border-border bg-surface/60"
        })
    );
    return React.createElement(AppShell, { activeSection }, content);
}

/**
The other ways out of a failed address.

Two of the Console's sections, so a pointer-only operator is never stranded
with no way onward. The section the failed address named is the primary way
out and is not repeated here.
*/
const OTHER_FAILURE_DESTINATIONS: readonly CanonicalNavSection[] = ["Providers", "Workspaces"];

/**
Where a failure page takes the operator, and what it calls that way.

A failure page knows the section the operator was reaching for -- the
address named it, and the address is the one thing the operator cannot
check for themselves. So the page takes them back to *that* section, and
the link says so: "Return to Hooks" is a promise the page can keep, because
the operator was reaching for Hooks when the address failed.

A page that belongs to no section has nowhere to return to, so its link
names a destination instead of a return -- "Go to Agents" is a statement
about where the link leads, where "Return to Agents" on a page the operator
was never on would be a claim about where they had been.
*/
function failureEscape(section: CanonicalNavSection | undefined): {
    readonly href: string;
    readonly label: string;
} {
    return section === undefined
        ? { href: canonicalNavPath("Agents"), label: "Go to Agents" }
        : { href: canonicalNavPath(section), label: `Return to ${section}` };
}

/**
Route-level 404 boundary rendered when a route does not exist.
*/
export function ConsoleNotFoundShell(): React.JSX.Element {
    // The page a bad address lands on belongs to no section, and it says so:
    // the old fallback claimed Workspaces, so the heading named a page the
    // operator was not on and the rail marked it as the current one.
    //
    // The section the *address* named is a different thing, and it is the one
    // the operator wants. A stale deep link into Hooks -- a hook event that was
    // renamed, a link from a runbook that outlived it -- took the operator to
    // Agents, a section they had never asked for, while the section they were
    // actually reaching for sat in the address bar.
    const section = canonicalSectionFromPath(usePathname() ?? "") ?? undefined;
    return React.createElement(ConsoleNotFoundPage, {
        title: "Page not found",
        section
    });
}

export function ConsoleNotFoundPage({
    title,
    section
}: {
    readonly title: string;
    /**
  The section the failed address was reaching for, when it named one.
  */
    readonly section?: CanonicalNavSection | undefined;
}): React.JSX.Element {
    const escape = failureEscape(section);
    // The other ways out of a failed address. The section the address named is
    // the primary one, so it is not repeated here: two links to the same place
    // under two names is a choice the operator has to make for no reason.
    const others = OTHER_FAILURE_DESTINATIONS.filter((other) => other !== section);
    const otherLinks = others.map((other) =>
        React.createElement(
            NavigationLink,
            {
                key: other,
                href: canonicalNavPath(other),
                className: SECONDARY_BUTTON_CLASS
            },
            other
        )
    );
    const links = React.createElement(
        "div",
        {
            className: "mt-6 flex flex-wrap items-center justify-center gap-3"
        },
        React.createElement(
            NavigationLink,
            {
                href: escape.href,
                className: PRIMARY_BUTTON_CLASS
            },
            escape.label
        ),
        ...otherLinks
    );
    const panel = React.createElement(
        "div",
        {
            className: `${DETAIL_PANEL_CLASS} flex flex-col items-center justify-center py-16 text-center`,
            "data-testid": "not-found-page"
        },
        React.createElement(
            "span",
            {
                className: "mb-2 font-mono text-4xl font-bold tracking-tight text-fg-muted"
            },
            "404"
        ),
        React.createElement(
            "p",
            { className: `mt-2 max-w-md text-sm ${MUTED_TEXT_CLASS}` },
            "The address you followed does not map to any active AutoDev Console view or resource."
        ),
        links
    );
    return React.createElement(
        AppShell,
        {
            title,
            description: "The requested Console route or resource does not exist."
        },
        React.createElement(PageBody, { feature: "not-found" }, panel),
        // Failed routes publish the same hydration marker as successful routes.
        React.createElement(HydrationMarker)
    );
}

export interface ConsoleErrorPageProperties {
    readonly error: Error & { readonly digest?: string };
    readonly reset: () => void;
    /**
  The section that failed, when the failed address named one.
  
  Absent when it named none, and then the page claims none: the same
  answer the not-found page gives, because it is the same fact. A page that
  belongs to no section has no section to mark in the rail and no section
  to name in its heading.
  */
    readonly activeSection?: CanonicalNavSection | undefined;
    /**
  The page's own name, for a failure that belongs to no section.
  
  Every other page takes its name from the section it belongs to, so this is
  only for a page that is not a section's page.
  */
    readonly title?: string | undefined;
}

/**
Route-level error boundary rendered when an uncaught render error occurs.
*/
export function ConsoleErrorShell(properties: {
    readonly error: Error & { readonly digest?: string };
    readonly reset: () => void;
}): React.JSX.Element {
    // The section the failed address named. It used to fall back to Agents, so
    // an address that named no section had its failure reported on the Agents
    // page: the heading said "Agents" and the rail marked Agents as the current
    // page, and the operator was told they were on a page they were not on.
    const activeSection = canonicalSectionFromPath(usePathname() ?? "") ?? undefined;
    return React.createElement(ConsoleErrorPage, {
        error: properties.error,
        reset: properties.reset,
        activeSection
    });
}

export function ConsoleErrorPage({ error, reset, activeSection, title }: ConsoleErrorPageProperties): React.JSX.Element {
    const escape = failureEscape(activeSection);
    // The page's own name. A page that belongs to a section is named by that
    // section; a page that belongs to none names itself, because there is no
    // section to borrow a name from.
    const heading = title ?? (activeSection === undefined ? "Render failure" : undefined);
    const digest =
        error.digest === undefined
            ? null
            : React.createElement(
                  "span",
                  {
                      className: "rounded border border-error/60 bg-error/15 px-2 py-0.5 font-mono text-xs text-error"
                  },
                  `digest: ${error.digest}`
              );
    const failureHeading = React.createElement(
        "div",
        {
            className: "flex flex-wrap items-center justify-between gap-x-3 gap-y-1"
        },
        React.createElement(
            "h2",
            {
                className: "text-base font-semibold text-error tracking-tight"
            },
            "Console render failure"
        ),
        digest
    );
    const actions = React.createElement(
        "div",
        {
            className: "mt-2 flex flex-wrap items-center gap-3"
        },
        React.createElement(
            "button",
            {
                type: "button",
                onClick: () => {
                    reset();
                },
                className: PRIMARY_BUTTON_CLASS
            },
            "Try again"
        ),
        React.createElement(
            NavigationLink,
            {
                href: escape.href,
                className: SECONDARY_BUTTON_CLASS
            },
            escape.label
        )
    );
    const panel = React.createElement(
        "div",
        {
            role: "alert",
            className: `${DETAIL_PANEL_SHAPE} flex flex-col gap-4 border-error/60 bg-error/10`,
            "data-testid": "console-error-boundary"
        },
        failureHeading,
        React.createElement(
            "p",
            { className: "text-sm text-fg-secondary leading-relaxed" },
            error.message || "An unexpected error occurred while rendering this page."
        ),
        React.createElement("p", { className: MUTED_META_CLASS }, "Verify that the AutoDev services are running and check browser/server logs."),
        actions
    );
    return React.createElement(
        AppShell,
        {
            activeSection,
            title: heading,
            description: "An unexpected error occurred while rendering this Console view."
        },
        React.createElement(PageBody, { feature: "error-boundary" }, panel),
        React.createElement(HydrationMarker)
    );
}
