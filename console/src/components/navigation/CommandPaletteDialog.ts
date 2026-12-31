"use client";

import * as Ariakit from "@ariakit/react";
import { type ControlApiSearchResult, type ControlApiSearchSource, isExactExecutionReference } from "@simulatorlife/autodev-core";
import React from "react";

import { readBoundedJsonResponse } from "../../lib/bounded-response.ts";
import { CANONICAL_NAV_GROUPS, type CanonicalNavSection, canonicalSectionPurpose } from "../../lib/navigation.ts";
import { canonicalNavPath } from "../../lib/routes.ts";
import { LoadingSpinner } from "../status/LoadingSpinner.ts";
import { MUTED_META_CLASS, MUTED_TEXT_CLASS } from "../ui/text-classes.ts";
import { NavigationLink } from "./NavigationLink.ts";
import { paletteResultById, paletteResultId } from "./palette-result-identity.ts";
import {
    isControlApiSearchResult,
    isSearchDestinationMatch,
    isSearchSource,
    rejectedSearchReference,
    searchFailureMessage
} from "./search-destinations.ts";

/**
The command palette's dialog: the search field and its results.

The palette matches its own navigation sections locally and asks the
canonical `search` operation (through `/api/console/search`) for every
AutoDev record. The operation infers what the input is -- a goal, task or
session id, a workspace, provider, model, role or another resource -- so the
palette never offers an entity-type choice.

This module is the part of the palette an operator only needs once they open
it, so `CommandPalette.ts` loads it on the first open (and warms it when the
pointer or the focus reaches the trigger). It is the only Console module that
uses Ariakit, and the dialog, the combobox and their focus machinery are
about a hundred kilobytes of script that every page would otherwise download
and evaluate before it is interactive, for a control most visits never open.
*/

interface PaletteResult {
    /**
  The result's element id: one identity for the DOM element, the announced
  selection and the keyboard activation, derived injectively from the kind of
  the result and the exact route it opens.
  */
    readonly id: string;
    readonly title: string;
    readonly section?: CanonicalNavSection;
    readonly path: string;
    readonly detail: string;
    readonly type?: string;
    readonly matchType?: "exact" | "text";
}

const TEXT_SEARCH_DEBOUNCE_MS = 80;

/**
How a result row looks.
*/
const PALETTE_RESULT_CLASS = "flex min-h-6 flex-col gap-0.5 rounded px-3 py-2 transition-colors hover:bg-surface-raised";

/**
How the selected result looks.

The accent bar is drawn inside the row with an inset shadow, so the
selection costs the row no width: a selection that shifted the text would
move every line below it when the operator pressed an arrow key.
*/
const PALETTE_ACTIVE_RESULT_CLASS = "data-[active-item]:bg-surface-raised data-[active-item]:shadow-[inset_2px_0_0_0_var(--color-accent)]";

/**
The field's id, so the label and the input agree on it.
*/
const PALETTE_INPUT_ID = "command-palette-input";

export interface CommandPaletteDialogProperties {
    readonly isOpen: boolean;
    readonly setOpen: (isOpen: boolean) => void;
    /**
  The palette's name, which the trigger carries too, so the thing the operator
  activates and the thing that opens are the same thing by name.
  */
    readonly name: string;
    readonly activeSection: CanonicalNavSection | undefined;
    /**
  The trigger the focus returns to when the palette is dismissed.
  */
    readonly triggerReference: React.RefObject<HTMLButtonElement | null>;
    /**
  Whether the palette closed because the operator chose a destination.
  */
    readonly navigatedReference: React.RefObject<boolean>;
}

interface ServerSearchState {
    readonly query: string | null;
    readonly results: readonly ControlApiSearchResult[];
    readonly unavailableSources: readonly ControlApiSearchSource[];
}

const EMPTY_SERVER_SEARCH: ServerSearchState = { query: null, results: [], unavailableSources: [] };

/**
One search result as a palette result.

The identity it is given is the exact route it opens, so the element id, the
announced selection and the keyboard activation all name the same
destination.
*/
export function serverResultToPaletteResult(item: ControlApiSearchResult): PaletteResult {
    return {
        id: paletteResultId(item.kind, item.consolePath),
        title: item.title,
        path: item.consolePath,
        detail: item.detail,
        type: item.kind,
        matchType: item.matchType
    };
}

/**
The palette's own navigation sections as palette results.

The sections are the Console's canonical resource surface, in its own
order, and each one is a destination the palette offers before it asks the
canonical search operation about anything else.
*/
export function navigationPaletteResults(): readonly PaletteResult[] {
    return CANONICAL_NAV_GROUPS.flatMap((group) =>
        group.sections.map((section) => {
            const path = canonicalNavPath(section);
            return {
                id: paletteResultId("section", path),
                title: section,
                section,
                path,
                detail: canonicalSectionPurpose(section)
            };
        })
    );
}

/**
The palette is Ariakit's dialog around Ariakit's combobox.

Ariakit owns everything the keyboard and the focus do: the dialog is modal,
so the page behind it is inert, Escape and an outside click dismiss it, and
the focus goes to the field on open; the combobox keeps the focus in the
field while the arrow keys move a virtual selection that wraps, selects the
first match as the query changes, and opens the selected link on Enter. This
module keeps only what is the Console's: the registry it searches, the
word-by-word match, the announcements, and the hand-off to the navigation
owner.

One state, "open", drives both stores, so a result that hides the combobox
on click closes the dialog with it.
*/
export function CommandPaletteDialog({
    isOpen,
    setOpen,
    name,
    activeSection,
    triggerReference,
    navigatedReference
}: CommandPaletteDialogProperties): React.JSX.Element {
    const [query, setQuery] = React.useState("");
    const [serverSearch, setServerSearch] = React.useState<ServerSearchState>(EMPTY_SERVER_SEARCH);
    const [serverSearchLoading, setServerSearchLoading] = React.useState(false);

    const combobox = Ariakit.useComboboxStore({
        open: isOpen,
        setOpen,
        inputValue: query,
        setInputValue: setQuery,
        // Opening starts a new search: a palette that reopens on the previous
        // query reads as a page that remembered something.
        resetValueOnHide: true,
        focusLoop: true,
        // The selection is always on a result, so the field is not a stop of its
        // own in the arrow-key cycle.
        includesBaseElement: false
    });
    const activeId = Ariakit.useStoreState(combobox, "activeId");

    const results = React.useMemo<readonly PaletteResult[]>(navigationPaletteResults, []);

    React.useEffect(() => {
        const trimmed = query.trim();
        const controller = new AbortController();
        // A cleared query keeps no stale answer: results are shown only for the
        // query they answer, and nothing is requested until there is one.
        const isActive = isOpen && trimmed.length > 0;
        setServerSearchLoading(isActive);
        if (!isActive) setServerSearch(EMPTY_SERVER_SEARCH);
        const delayMs = isExactExecutionReference(trimmed) ? 0 : TEXT_SEARCH_DEBOUNCE_MS;

        const timer = isActive
            ? setTimeout(() => {
                  void (async () => {
                      try {
                          const response = await fetch(`/api/console/search?${new URLSearchParams({ q: trimmed }).toString()}`, {
                              signal: controller.signal
                          });
                          const bodyRead = await readBoundedJsonResponse(response, {
                              maxBytes: 512 * 1024,
                              timeoutMs: 10_000,
                              signal: controller.signal,
                              label: "Console search response"
                          });
                          if (controller.signal.aborted) return;
                          const data: unknown = bodyRead.kind === "ok" ? bodyRead.data : null;
                          const body = data !== null && typeof data === "object" ? (data as Record<string, unknown>) : {};
                          const parsedResults = Array.isArray(body.results) ? body.results.filter(isControlApiSearchResult) : [];
                          const unavailableSources = Array.isArray(body.unavailableSources) ? body.unavailableSources.filter(isSearchSource) : [];
                          if ((!response.ok || bodyRead.kind !== "ok") && unavailableSources.length === 0) unavailableSources.push("endpoint");
                          setServerSearch({ query: trimmed, results: parsedResults, unavailableSources });
                      } catch {
                          if (controller.signal.aborted) return;
                          setServerSearch({ query: trimmed, results: [], unavailableSources: ["endpoint"] });
                      } finally {
                          if (!controller.signal.aborted) setServerSearchLoading(false);
                      }
                  })();
              }, delayMs)
            : undefined;

        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [isOpen, query]);

    const trimmedQuery = query.trim();
    const isQueryActive = trimmedQuery.length > 0;
    const isServerCurrent = isQueryActive && serverSearch.query === trimmedQuery;
    const isSearching = isQueryActive && (serverSearchLoading || !isServerCurrent);

    const rejection = rejectedSearchReference(trimmedQuery);

    const shown = React.useMemo(() => {
        if (!isQueryActive) return results;

        const serverEntries = isServerCurrent ? serverSearch.results.map(serverResultToPaletteResult) : [];
        const sectionMatches = results.filter((result) => isSearchDestinationMatch(result, trimmedQuery));
        const seenPaths = new Set<string>();
        const combined = [...serverEntries, ...sectionMatches];
        return combined.filter((entry) => {
            if (seenPaths.has(entry.path)) return false;
            seenPaths.add(entry.path);
            return true;
        });
    }, [isQueryActive, isServerCurrent, results, serverSearch.results, trimmedQuery]);

    const activeResult = paletteResultById(shown, activeId);

    const count =
        shown.length === 0
            ? (rejection ?? (isSearching ? "Searching…" : "No resources match that search."))
            : String(shown.length) + " " + (shown.length === 1 ? "resource matches" : "resources match") + ".";

    const label = React.createElement(
        "label",
        { htmlFor: PALETTE_INPUT_ID, className: "sr-only" },
        "Search the Console's resources by ID, name, or what they are for"
    );

    const input = React.createElement(Ariakit.Combobox, {
        store: combobox,
        id: PALETTE_INPUT_ID,
        // The first match is selected before a key is pressed, and again as the
        // query changes. Keep DOM focus on the input; Ariakit exposes the active
        // option through aria-activedescendant for this virtual-focus combobox.
        autoSelect: "always",
        focusOnMove: false,
        autoFocus: true,
        placeholder: "Search goal, session, task, workspace, provider, model, role…",
        className: "w-full bg-transparent text-sm text-fg outline-none placeholder:text-fg-muted"
    });

    const countLine = React.createElement(
        "p",
        {
            className: MUTED_META_CLASS + " max-w-none border-b border-border px-3 py-1.5",
            role: "status",
            "data-palette-count": "true"
        },
        count
    );

    const statusContent = isSearching
        ? React.createElement(LoadingSpinner, { label: "Searching", size: 14 })
        : isServerCurrent && serverSearch.unavailableSources.length > 0
          ? searchFailureMessage(serverSearch.unavailableSources)
          : "";

    const searchStatusLine = React.createElement(
        "p",
        {
            className: MUTED_META_CLASS + " px-3 py-1.5",
            role: "status",
            "aria-live": "polite",
            "data-search-status": "true"
        },
        statusContent
    );

    /**
  What the palette has selected, said out loud.

  The selection is a visual accent bar, and a screen reader user cannot see
  an accent bar. The count says how many resources match; this says which
  one Enter would open, and it changes only when the selection does.
  */
    const selection = React.createElement(
        "p",
        {
            className: "sr-only",
            role: "status",
            "data-palette-selection": "true"
        },
        activeResult === null ? "" : activeResult.title + " is selected."
    );

    const entries = shown.map((result) =>
        React.createElement(
            Ariakit.ComboboxItem,
            {
                key: result.id,
                id: result.id,
                focusOnHover: true,
                // Choosing a result closes the palette and hands the focus to the
                // navigation owner rather than back to the trigger.
                hideOnClick: true,
                setValueOnClick: false,
                onClick: (): void => {
                    navigatedReference.current = true;
                },
                render: React.createElement(NavigationLink, {
                    href: result.path,
                    className: PALETTE_RESULT_CLASS + " " + PALETTE_ACTIVE_RESULT_CLASS
                })
            },
            React.createElement(
                "span",
                { className: "text-sm text-fg" },
                result.title,
                result.section === activeSection ? React.createElement("span", { className: MUTED_META_CLASS }, " · on this page") : null
            ),
            React.createElement("span", { className: "wrap-anywhere text-xs " + MUTED_META_CLASS }, result.detail)
        )
    );

    const list =
        shown.length === 0
            ? React.createElement(
                  "p",
                  {
                      className: "min-h-0 max-h-80 flex-1 overflow-y-auto p-2 px-3 py-6 text-center text-sm " + MUTED_TEXT_CLASS
                  },
                  rejection ??
                      (isSearching ? "Searching…" : "No resource matches that. Try an ID, workspace, provider, model, role, or resource name.")
              )
            : React.createElement(
                  Ariakit.ComboboxList,
                  {
                      store: combobox,
                      alwaysVisible: true,
                      className: "min-h-0 max-h-80 flex-1 overflow-y-auto p-2"
                  },
                  entries
              );

    const dialogContent = React.createElement(
        Ariakit.FocusTrapRegion,
        { enabled: true, className: "flex min-h-0 flex-1 flex-col" },
        React.createElement("div", { className: "border-b border-border p-3" }, label, input),
        countLine,
        searchStatusLine,
        selection,
        list
    );
    return React.createElement(
        Ariakit.Dialog,
        {
            open: isOpen,
            onClose: (): void => {
                setOpen(false);
            },
            modal: true,
            unmountOnHide: true,
            "aria-label": name,
            "data-command-palette": true,
            // Dismissal hands the focus back to the trigger however the palette
            // was opened. A palette that closed by navigating leaves the focus to
            // the navigation owner, which moves it to the new page's heading.
            finalFocus: triggerReference,
            autoFocusOnHide: (): boolean => !navigatedReference.current,
            // The dialog and its backdrop are rendered into the document by
            // Ariakit's portal. The shell's header carries a backdrop-blur, which
            // makes it the containing block for fixed descendants, so a palette
            // rendered inside the header would be fixed to the header and not to
            // the window.
            backdrop: React.createElement("div", {
                className: "fixed inset-0 z-50 bg-scrim",
                "data-command-palette-backdrop": true
            }),
            className:
                // Bounded by the window it opens in: a palette taller than a short
                // viewport would put its lower half out of reach.
                "fixed left-1/2 top-24 z-50 flex w-[calc(100%-2rem)] max-w-xl max-h-[calc(100vh-7rem)] -translate-x-1/2 flex-col overflow-hidden rounded-lg border border-border bg-surface shadow-2xl"
        },
        dialogContent
    );
}
