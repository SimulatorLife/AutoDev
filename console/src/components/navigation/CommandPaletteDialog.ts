"use client";

import * as Ariakit from "@ariakit/react";
import { CANONICAL_NAV_GROUPS, type CanonicalNavSection, canonicalSectionPurpose } from "@simulatorlife/autodev-core";
import React from "react";

import { canonicalNavPath } from "../../lib/routes.ts";
import { LoadingSpinner } from "../status/LoadingSpinner.ts";
import { MUTED_META_CLASS, MUTED_TEXT_CLASS } from "../ui/text-classes.ts";
import { NavigationLink } from "./NavigationLink.ts";
import {
    chatgptLookupResult,
    executionLookupResults,
    isSearchDestinationMatch,
    isSearchSource,
    type SearchDestination,
    searchDestinations,
    searchFailureMessage,
    type SearchSource
} from "./search-destinations.ts";

/**
The command palette's dialog: the search field, the results and the record
read behind them.

This module is the part of the palette an operator only needs once they open
it, so `CommandPalette.ts` loads it on the first open (and warms it when the
pointer or the focus reaches the trigger). It is the only Console module that
uses Ariakit, and the dialog, the combobox and their focus machinery are
about a hundred kilobytes of script that every page would otherwise download
and evaluate before it is interactive, for a control most visits never open.

The dialog stays mounted once it has been loaded, so the records it read on
the first open answer the next one, exactly as they did when the dialog was
part of the trigger's module.
*/

interface PaletteResult {
    readonly id: string;
    readonly title: string;
    readonly section?: CanonicalNavSection;
    readonly path: string;
    readonly detail: string;
    readonly type?: string;
}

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
A result's element id, so the announced selection can name the active row.
*/
function resultId(id: string): string {
    return "command-palette-result-" + id.toLowerCase().replaceAll(/[^a-z0-9]+/gu, "-");
}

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
    const [recordData, setRecordData] = React.useState<readonly SearchDestination[]>([]);
    const [recordsLoaded, setRecordsLoaded] = React.useState(false);
    const [recordStatus, setRecordStatus] = React.useState("");
    const [recordsLoading, setRecordsLoading] = React.useState(false);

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

    const results = React.useMemo<readonly PaletteResult[]>(
        () =>
            CANONICAL_NAV_GROUPS.flatMap((group) =>
                group.sections.map((section) => ({
                    id: `section:${section}`,
                    title: section,
                    section,
                    path: canonicalNavPath(section),
                    detail: canonicalSectionPurpose(section)
                }))
            ),
        []
    );

    React.useEffect(() => {
        const controller = new AbortController();

        async function loadRecords(): Promise<void> {
            setRecordStatus("");
            setRecordsLoading(true);
            try {
                const response = await fetch("/api/console/search", {
                    signal: controller.signal
                });
                const data: unknown = await response.json();
                if (controller.signal.aborted) return;
                if (data === null || typeof data !== "object") {
                    setRecordStatus(searchFailureMessage(["endpoint"]));
                    return;
                }
                const body = data as Record<string, unknown>;
                const unavailableSources: SearchSource[] = Array.isArray(body.unavailableSources)
                    ? body.unavailableSources.filter(isSearchSource)
                    : [];
                if (!response.ok && unavailableSources.length === 0) {
                    unavailableSources.push("endpoint");
                }
                setRecordData(searchDestinations(body as Parameters<typeof searchDestinations>[0]));
                if (unavailableSources.length > 0) {
                    setRecordStatus(searchFailureMessage(unavailableSources));
                    // A following open retries reads that were partial or unavailable.
                    setRecordsLoaded(false);
                } else {
                    setRecordStatus("");
                    setRecordsLoaded(response.ok);
                }
            } catch {
                if (controller.signal.aborted) return;
                setRecordStatus(searchFailureMessage(["endpoint"]));
                setRecordsLoaded(false);
            } finally {
                setRecordsLoading(false);
            }
        }

        if (isOpen && !recordsLoaded) void loadRecords();
        return () => {
            controller.abort();
        };
    }, [isOpen, recordsLoaded]);

    const allResults = React.useMemo<readonly PaletteResult[]>(
        () => [
            ...results,
            ...recordData.map((record) => ({
                id: record.id,
                title: record.title,
                path: record.path,
                detail: record.detail,
                type: record.type
            }))
        ],
        [recordData, results]
    );

    const chatgptLookup = React.useMemo(() => chatgptLookupResult(query), [query]);

    const shown = React.useMemo(() => {
        const lookups = [
            ...executionLookupResults(query),
            ...(chatgptLookup?.kind === "lookup"
                ? [
                      {
                          id: chatgptLookup.id,
                          title: chatgptLookup.title,
                          detail: chatgptLookup.detail,
                          path: chatgptLookup.path
                      } satisfies PaletteResult
                  ]
                : [])
        ];
        // A bare UUID is both a ChatGPT conversation reference and a provider
        // session id, and both read the same Usage session page. Offer the one
        // destination, not the same link twice under two labels.
        const seenPaths = new Set<string>();
        return [
            ...lookups.filter((lookup) => {
                if (seenPaths.has(lookup.path)) return false;
                seenPaths.add(lookup.path);
                return true;
            }),
            ...allResults.filter((result) => isSearchDestinationMatch(result, query))
        ];
    }, [allResults, chatgptLookup, query]);

    const activeResult = shown.find((result) => resultId(result.id) === activeId) ?? null;

    const count =
        shown.length === 0
            ? chatgptLookup?.kind === "rejected"
                ? chatgptLookup.message
                : "No resources match that search."
            : String(shown.length) + " " + (shown.length === 1 ? "resource matches" : "resources match") + ".";

    const label = React.createElement(
        "label",
        { htmlFor: PALETTE_INPUT_ID, className: "sr-only" },
        "Search the Console's resources by name or by what they are for"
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
        placeholder: "Search the Console's resources",
        className: "w-full bg-transparent text-sm text-fg outline-none placeholder:text-fg-muted"
    });

    const countLine = React.createElement(
        "p",
        {
            className: MUTED_META_CLASS + " border-b border-border px-3 py-1.5",
            role: "status",
            "data-palette-count": "true"
        },
        count
    );

    const recordStatusLine = React.createElement(
        "p",
        {
            className: MUTED_META_CLASS + " px-3 py-1.5",
            role: "status",
            "aria-live": "polite",
            "data-search-record-status": "true"
        },
        recordsLoading ? React.createElement(LoadingSpinner, { label: "Loading search records", size: 14 }) : recordStatus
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
                id: resultId(result.id),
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
                  chatgptLookup?.kind === "rejected" ? chatgptLookup.message : "No resource matches that. Try a resource's name, or what it is for."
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
        recordStatusLine,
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
