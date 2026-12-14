"use client";

import React from "react";

import rootPackage from "../../../../package.json" with { type: "json" };
import { CANONICAL_NAV_GROUPS, type CanonicalNavGroup, type CanonicalNavGroupId, type CanonicalNavSection } from "../../lib/navigation.ts";
import { canonicalNavPath } from "../../lib/routes.ts";
import { Button } from "../forms/Button.ts";
import { Icon, navIcon } from "../icons/Icon.ts";
import { MUTED_META_CLASS } from "../ui/text-classes.ts";
import { CommandPalette } from "./CommandPalette.ts";
import { NavigationLink } from "./NavigationLink.ts";

const SIDEBAR_COLLAPSED_STORAGE_KEY = "autodev.console.sidebar.collapsed";
const SIDEBAR_COMPACT_QUERY = "(max-width: 1279px)";

const repositoryUrl = rootPackage.repository.url.replace(/\.git$/u, "");

export const releaseVersion = rootPackage.version;
export const releaseUrl = `${repositoryUrl}/releases/tag/v${releaseVersion}`;

export interface AppNavProperties {
    /**
  The section the operator is on, when they are on one.
  
  A page that belongs to no section -- the page a bad address lands on --
  marks nothing, which is the honest answer: no item in the rail is the
  current page.
  */
    readonly activeSection: CanonicalNavSection | undefined;
    readonly counts?: Partial<Record<CanonicalNavSection, number>> | undefined;
}

type NavigationLinkProperties = React.ComponentProps<typeof NavigationLink> & {
    readonly "data-nav-brand"?: string;
    readonly "data-nav-item"?: string;
};

/**
URL-addressable navigation grouped by Configure / Observe / Operate. Each
item remains a real anchor while Next.js handles in-place route transitions.
The sidebar preference is persisted. Narrow viewports default to the rail;
expanding there overlays the page instead of squeezing its content, and a
resource selection or Escape returns it to the rail. Icon-only links retain
their accessible names and titles.

The *default* for a narrow viewport is a stylesheet decision, not one this
component makes after hydration: the server-rendered page painted the
expanded navigation first, which on a 390px phone covered 66% of the
viewport and hid the page's own title underneath it. `data-nav-preference`
therefore carries only the operator's explicit choice, and the stylesheet
decides the rest at first paint.
*/
export function AppNav({ activeSection, counts }: AppNavProperties): React.JSX.Element {
    const [isCollapsed, setIsCollapsed] = React.useState(false);
    const [hasExplicitPreference, setHasExplicitPreference] = React.useState(false);

    React.useEffect(() => {
        try {
            const storedPreference = localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
            if (storedPreference === null) {
                // No stored choice: the viewport decides, and the stylesheet has
                // already applied that decision to the first paint.
                setIsCollapsed(globalThis.matchMedia(SIDEBAR_COMPACT_QUERY).matches);
            } else {
                setHasExplicitPreference(true);
                setIsCollapsed(storedPreference === "true");
            }
        } catch {
            // Keep the narrow-screen rail as the default when storage is unavailable.
            setIsCollapsed(globalThis.matchMedia(SIDEBAR_COMPACT_QUERY).matches);
        }
    }, []);

    const collapseSidebar = (): void => {
        setIsCollapsed(true);
        persistSidebarPreference(true);
    };

    const handleNavigationClick = (event: React.MouseEvent<HTMLAnchorElement>): void => {
        if (shouldCloseSidebarOnNavigation(event, globalThis.matchMedia(SIDEBAR_COMPACT_QUERY).matches)) {
            collapseSidebar();
        }
    };

    const toggleSidebar = (): void => {
        const isNextIsCollapsed = !isCollapsed;
        setIsCollapsed(isNextIsCollapsed);
        setHasExplicitPreference(true);
        persistSidebarPreference(isNextIsCollapsed);
    };
    const expandedLabelClass = expandedOnlyClass(isCollapsed);
    const brandLinkProperties: NavigationLinkProperties = {
        href: "/agents",
        "aria-label": "AutoDev Console",
        "data-nav-brand": "autodev",
        className: "flex items-center gap-2 text-inherit no-underline rounded-sm "
    };
    const brandName = React.createElement(
        "span",
        {
            className: "font-semibold text-base tracking-tight xl:text-lg " + expandedLabelClass + " whitespace-nowrap",
            "data-nav-label": "true"
        },
        "AutoDev Console"
    );
    const brandRailLabel = React.createElement(
        "span",
        {
            className: isCollapsed ? "" : "hidden",
            "data-nav-rail-only": "true"
        },
        "AC"
    );
    const brandRow = React.createElement(
        "div",
        {
            className: "mb-1 flex items-center px-2 " + (isCollapsed ? "justify-center" : "justify-start"),
            "data-nav-brand-row": "true"
        },
        React.createElement(NavigationLink, brandLinkProperties, brandName, brandRailLabel)
    );
    const releaseRow = React.createElement(
        "div",
        { className: "mb-6 px-2", "data-nav-release-row": "true" },
        React.createElement(
            "a",
            {
                href: releaseUrl,
                target: "_blank",
                rel: "noopener noreferrer",
                "data-nav-release": "true",
                className: expandedLabelClass + " " + MUTED_META_CLASS + " no-underline hover:text-fg"
            },
            `v${releaseVersion}`
        )
    );

    return React.createElement(
        "nav",
        {
            id: "autodev-console-navigation",
            "aria-label": "AutoDev Console Navigation",
            // "auto" means the viewport decides, which the stylesheet does at first
            // paint. The other two are the operator's explicit choice, and they apply
            // at every width.
            "data-nav-preference": hasExplicitPreference ? (isCollapsed ? "collapsed" : "expanded") : "auto",
            // What the component itself believes, which is not always what the
            // stylesheet shows: under the "auto" preference a narrow viewport is the
            // rail before this component has read the viewport at all.
            "data-nav-collapsed": isCollapsed ? "true" : "false",
            onKeyDown: (event: React.KeyboardEvent<HTMLElement>): void => {
                if (!isCollapsed && shouldCloseSidebarOnEscape(event.key, globalThis.matchMedia(SIDEBAR_COMPACT_QUERY).matches)) {
                    collapseSidebar();
                }
            },
            className:
                // No `autodev-nav` here any more. It had no rule in the stylesheet, no
                // test naming it, and no other reference in the tree, so on every page
                // it rendered as a class the browser matched nothing against. A dead
                // class reads as a hook someone intended to style later, which is worse
                // than its absence: the nav looks unstyled by choice when in fact there
                // was never anything behind it.
                "flex shrink-0 flex-col h-full " +
                (isCollapsed ? "relative w-14 p-2" : "absolute inset-y-0 left-0 z-30 w-64 p-4 shadow-xl xl:relative xl:z-auto xl:shadow-none") +
                " bg-surface text-fg border-r border-border"
        },
        brandRow,
        releaseRow,
        React.createElement(
            "div",
            { className: "mb-4 px-2", "data-nav-search-slot": "true" },
            React.createElement(CommandPalette, { activeSection })
        ),
        React.createElement(
            Button,
            {
                type: "button",
                variant: "outline",
                size: "icon",
                className: "absolute right-0 top-4 z-20 inline-grid translate-x-1/2 place-items-center",
                ariaLabel: isCollapsed ? "Expand sidebar" : "Collapse sidebar",
                ariaControls: "autodev-console-navigation",
                ariaExpanded: !isCollapsed,
                title: isCollapsed ? "Expand sidebar" : "Collapse sidebar",
                onClick: toggleSidebar,
                testId: "sidebar-toggle"
            },
            React.createElement(Icon, {
                name: isCollapsed ? "chevronsRight" : "chevronsLeft",
                size: 16
            })
        ),
        React.createElement(
            "ul",
            {
                // The rail scrolls itself.
                //
                // The navigation is taller than a short window: fourteen resources in
                // three groups, and the brand row above them. The shell's root is
                // `overflow-hidden`, so the overflow was not scrollable and the last
                // item in the rail -- the GitHub link -- sat below the window with no
                // way to reach it. Measured at 1280x600: the link sat at 684-720 in a
                // 600-pixel window, a pointer could not reach it, and focusing it
                // scrolled the whole Console up under the operator to bring it into
                // view, header and all.
                //
                // So the list scrolls and the brand row stays: the Console keeps its
                // own shape at any window height, and the scrollbar says there is more
                // to see. `scroll-pb-1.5` leaves the focus ring its room at the
                // bottom of the scrollport, for the same reason the page's scrollport
                // does.
                className: "flex flex-1 min-h-0 flex-col gap-4 list-none p-0 m-0 overflow-y-auto scroll-pb-1.5"
            },
            CANONICAL_NAV_GROUPS.map((group, index) => renderGroup(group, activeSection, counts, index === 0, isCollapsed, handleNavigationClick))
        )
    );
}

function renderGroup(
    group: CanonicalNavGroup<CanonicalNavSection>,
    activeSection: CanonicalNavSection | undefined,
    counts: Partial<Record<CanonicalNavSection, number>> | undefined,
    isFirst: boolean,
    isCollapsed: boolean,
    onNavigationClick: React.MouseEventHandler<HTMLAnchorElement>
): React.JSX.Element {
    let groupSpacingClass = "";
    if (!isFirst) {
        groupSpacingClass = isCollapsed ? "mt-1 border-t border-border pt-3" : "mt-1";
    }
    type GroupSectionProperties = React.HTMLAttributes<HTMLElement> & {
        readonly "data-nav-group"?: CanonicalNavGroupId;
        /**
    The first group has no separator above it, in either state.
    */
        readonly "data-nav-group-first"?: string;
    };
    const groupSectionProperties: GroupSectionProperties = {
        // The separators distinguish groups when their headings are hidden.
        className: "flex flex-col gap-1 " + groupSpacingClass,
        "data-nav-group": group.id,
        ...(isFirst && { "data-nav-group-first": "true" })
    };
    const headingId = "autodev-nav-group-" + group.id.toLowerCase();
    const groupHeading = React.createElement(
        "div",
        {
            id: headingId,
            className: (isCollapsed ? "hidden" : "block") + " px-3 text-meta font-semibold uppercase tracking-wider text-fg-muted",
            "data-nav-label": "true"
        },
        group.id
    );
    const sectionItems = group.sections.map((section) => renderNavItem(section, activeSection, counts, isCollapsed, onNavigationClick));
    const sectionList = React.createElement(
        "ul",
        {
            className: "flex flex-col gap-1 list-none p-0 m-0",
            "aria-label": group.label + " navigation"
        },
        ...sectionItems
    );
    const groupContent = React.createElement(
        "section",
        { ...groupSectionProperties, "aria-labelledby": headingId },
        // The group label is a label, not a heading.
        //
        // The sidebar is chrome: it is on every page, and it sits before the
        // shell header in the document, so its labels came first in every
        // page's heading outline -- three navigation headings ahead of the page's
        // own title, and at the same level as the page's body sections. An
        // operator navigating by heading met "Configure", "Observe" and
        // "Operate" before they met the page they were on.
        //
        // The group is still a labelled region: `aria-labelledby` names it from
        // this element, and a labelled region does not need a heading for that.
        // The element keeps the id, the visible label and its treatment, so the
        // group reads exactly as it did -- it just stops being a heading of the
        // page.
        groupHeading,
        sectionList
    );
    return React.createElement("li", { key: group.id }, groupContent);
}

function renderNavItem(
    section: CanonicalNavSection,
    activeSection: CanonicalNavSection | undefined,
    counts: Partial<Record<CanonicalNavSection, number>> | undefined,
    isCollapsed: boolean,
    onNavigationClick: React.MouseEventHandler<HTMLAnchorElement>
): React.JSX.Element {
    const isActive = activeSection === section;
    const count = counts?.[section];
    const href = canonicalNavPath(section);
    const icon = navIcon(section);
    const iconElement =
        icon === null
            ? null
            : React.createElement(Icon, {
                  name: icon,
                  size: 16,
                  className: isActive ? undefined : "opacity-70"
              });
    const labelClassName = expandedOnlyClass(isCollapsed) + " flex-1 min-w-0 wrap-anywhere";
    const labelElement = React.createElement(
        "span",
        {
            className: labelClassName,
            title: section,
            "data-nav-label": "true"
        },
        section
    );
    const countClassName =
        expandedOnlyClass(isCollapsed) + " text-xs bg-surface-raised px-2 py-0.5 rounded-full text-fg-muted border border-border-strong tabular-nums";
    const countElement =
        count === undefined
            ? null
            : React.createElement(
                  "span",
                  {
                      className: countClassName,
                      "data-nav-label": "true"
                  },
                  count
              );
    const labelProperties: NavigationLinkProperties = {
        href,
        // The section name stays the link's accessible name in both modes, and the
        // count joins it.
        //
        // The name has to be stated rather than taken from the content, because in
        // the rail the label and its badge are both hidden -- a content-based name
        // would be empty there. But a name that stops at the section name drops
        // the count: the badge is visible beside "Providers" in the expanded
        // navigation, and the operator can read "3" there while a screen reader
        // hears nothing. The `title` already carried the count, so the name and
        // the tooltip say the same thing.
        "aria-label": count === undefined ? section : section + " (" + count + ")",
        "aria-current": isActive ? "page" : undefined,
        "data-nav-item": section.toLowerCase(),
        title: count === undefined ? section : section + " (" + count + ")",
        onClick: onNavigationClick,
        className:
            "w-full flex items-center gap-3 " +
            (isCollapsed ? "px-0 justify-center" : "px-3 justify-start") +
            " py-2 rounded-md text-sm font-medium transition-colors no-underline " +
            (isActive ? "bg-surface-raised text-accent font-semibold shadow-sm" : "text-fg-secondary hover:bg-surface-raised/60 hover:text-fg")
    };
    const navigationLink = React.createElement(NavigationLink, labelProperties, iconElement, labelElement, countElement);
    return React.createElement("li", { key: section }, navigationLink);
}

export function expandedOnlyClass(isCollapsed: boolean): string {
    return isCollapsed ? "hidden" : "inline";
}

function persistSidebarPreference(isCollapsed: boolean): void {
    try {
        localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, String(isCollapsed));
    } catch {
        // Persistence is optional; the current page still reflects the toggle.
    }
}

type NavigationClick = Pick<React.MouseEvent<HTMLAnchorElement>, "altKey" | "button" | "ctrlKey" | "metaKey" | "shiftKey">;

/**
Keep browser-native open-in-new-tab gestures from collapsing this sidebar.
*/
export function shouldCloseSidebarOnNavigation(event: NavigationClick, isCompactViewport: boolean): boolean {
    return isCompactViewport && event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

export function shouldCloseSidebarOnEscape(key: string, isCompactViewport: boolean): boolean {
    return isCompactViewport && key === "Escape";
}
