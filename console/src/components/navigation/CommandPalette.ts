"use client";

import type { CanonicalNavSection } from "@simulatorlife/autodev-core";
import React from "react";

import { Icon } from "../icons/Icon.ts";
import type * as CommandPaletteDialogExports from "./CommandPaletteDialog.ts";

/**
The Console's command palette.

Fourteen resources live behind a sidebar of labels, and the sentence that
says what each one is for lives in the page's own header -- so an operator
who knows what they want ("which surface tells me about context
compaction?") has no way to search for it: the labels are in the rail and
the purposes are in the pages.

Every dashboard that carries this much state solves it the same way. Grafana
opens a command palette on `cmd+k` / `ctrl+k`, and its own documentation
lists what the palette is for: "search for and open dashboards and
folders", "locate pages within Grafana", and "initiate key actions from any
page in the application" (Grafana's Search documentation). Linear, GitHub
and Vercel carry the same affordance under the same key.

So the Console has one too, and it searches the canonical navigation
registry -- the same registry the sidebar is built from -- by both the
section's name and the sentence that says what it is for. The registry is
the single owner of that sentence, so the palette cannot drift from the
page header: it reads the same words.

Four details make it usable rather than decorative:

  - The shortcut is ignored while the operator is typing in a field. A
    palette that swallows the letters of a filter is worse than no palette.
  - The results are links, so the browser's own affordances -- a new tab,
    the back button, the page's own navigation owner -- keep working.
  - A result is selected before a key is pressed, and the arrow keys move
    the selection, the way every command palette the operator already
    knows behaves.
  - The search answers in one keystroke: typing filters, and `Enter` opens
    the selected match, so the operator never has to reach for the mouse
    to get from a question to a page.

The last two, and the dialog's own focus handling, are Ariakit's
(`@ariakit/react`): its `Dialog` owns modality, Escape, outside dismissal
and focus return; `FocusTrapRegion` contains Tab; and its `Combobox` owns
virtual focus, the arrow keys and Enter. See
https://ariakit.com/examples/dialog-combobox-command-menu.

The trigger, the shortcut and the open state live here, in the shell every
page renders; the dialog lives in `CommandPaletteDialog.ts` and is loaded
the first time the palette is wanted. A pointer or the focus reaching the
trigger starts that load, so a click usually finds it already there; the
keyboard shortcut opens the palette as soon as the module arrives.

It is a `.ts` module and not a `.tsx` one, and that is not a style
preference: the Console's unit tests load the module graph directly, and
Node's type stripping does not carry JSX. A `.ts` module that imports a
`.tsx` module takes every test that imports it down with it -- nine files
at the time this was written. The markup is built with `createElement` for
the same reason `AppShell.ts` and `AppNav.ts` build theirs.
*/

/**
The palette's name.

One string names the trigger, the dialog and the field, so the thing the
operator activates and the thing that opens are the same thing by name.
*/
const PALETTE_NAME = "Search";

/**
The key the operator presses.

The badge is the affordance: an operator who sees `⌘K` next to a button
learns that the palette is one key away, which is the difference between
searching the Console and scanning it.
*/
interface Shortcut {
    /**
  What the badge shows, and what the control's name says.
  */
    readonly badge: string;
}

/**
The key this machine calls the shortcut.

Read from the user agent rather than from a media query, because the
question is which keyboard the operator has in front of them and not which
screen they are looking at.

The badge is one string, and the control's name carries it: the badge is
visible text, and a visible word that the name leaves out is a word the
operator can see and nobody else can -- which is the same defect as the
state pill that was reachable by sight alone, in a different costume.
*/
function shortcutForThisMachine(): Shortcut {
    const nav: { readonly userAgent?: string } = navigator;
    const agent = nav.userAgent ?? "";
    return { badge: agent.includes("Mac") ? "⌘K" : "Ctrl K" };
}

/**
Whether the operator is typing into something, where a shortcut must not fire.
*/
function isTyping(target: EventTarget | null): boolean {
    if (target === null || !(target instanceof HTMLElement)) return false;
    if (target.isContentEditable) return true;
    const tag = target.tagName.toLowerCase();
    return ["input", "textarea", "select"].includes(tag);
}

export interface CommandPaletteProperties {
    /**
  The resource the operator is on, when they are on one.
  
  The palette says which of its results is the page they are already on, so
  a search that returns the page they are looking at is not a dead end. It
  is a prop rather than a pathname because the shell already knows which
  resource it is showing, and a palette that has to ask the router where it
  is cannot be rendered outside one. A page that belongs to no section marks
  no result as the current one.
  */
    readonly activeSection: CanonicalNavSection | undefined;
}

type CommandPaletteDialogModule = typeof CommandPaletteDialogExports;

/**
Start loading the dialog's module.

The pointer, the focus and the open all ask for the same module, and the
module system answers every one of them with the same load.
*/
function loadCommandPaletteDialog(): Promise<CommandPaletteDialogModule> {
    return import("./CommandPaletteDialog.ts");
}

function preloadCommandPaletteDialog(): void {
    void loadCommandPaletteDialog();
}

const LazyCommandPaletteDialog = React.lazy(async () => {
    const { CommandPaletteDialog } = await loadCommandPaletteDialog();
    return { default: CommandPaletteDialog };
});

export function CommandPalette({ activeSection }: CommandPaletteProperties): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    /**
  Whether the palette has been opened, and so whether its dialog is mounted.
  */
    const [requested, setRequested] = React.useState(false);
    const [shortcut, setShortcut] = React.useState<Shortcut | null>(null);
    const triggerReference = React.useRef<HTMLButtonElement | null>(null);
    /**
  Whether the palette closed because the operator chose a destination.
  */
    const navigatedReference = React.useRef(false);

    /**
  What the trigger is called.
  
  The badge is inside the trigger, so the key is visible text on the
  control -- and a name that leaves a visible word out removes it. The name
  therefore carries the key, and the tooltip says the same thing the name
  says, which is the rule the Console's own links follow.
  */
    const triggerName = shortcut === null ? PALETTE_NAME : PALETTE_NAME + " (" + shortcut.badge + ")";

    React.useEffect(() => {
        setShortcut(shortcutForThisMachine());
    }, []);

    const openPalette = React.useCallback((): void => {
        navigatedReference.current = false;
        setRequested(true);
        setOpen(true);
    }, []);

    React.useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key !== "k") return;
            if (!event.metaKey && !event.ctrlKey) return;
            // The shortcut is for reaching the palette, not for interrupting a
            // sentence the operator is writing.
            if (isTyping(event.target)) return;
            event.preventDefault();
            openPalette();
        };
        globalThis.addEventListener("keydown", onKeyDown);
        return () => {
            globalThis.removeEventListener("keydown", onKeyDown);
        };
    }, [openPalette]);
    const trigger = React.createElement(
        "button",
        {
            ref: triggerReference,
            type: "button",
            onClick: openPalette,
            className:
                "flex min-h-9 w-full items-center gap-2 whitespace-nowrap rounded border border-border bg-surface-raised px-3 py-2 text-sm text-fg-muted transition-colors hover:border-fg-muted hover:text-fg",
            "aria-label": triggerName,
            title: triggerName,
            "data-command-palette-trigger": true,
            onPointerEnter: preloadCommandPaletteDialog,
            onFocus: preloadCommandPaletteDialog
        },
        React.createElement("span", { "aria-hidden": true }, React.createElement(Icon, { name: "search", size: 16 })),
        React.createElement("span", { "data-nav-label": "true" }, PALETTE_NAME),
        React.createElement(
            "kbd",
            {
                "data-nav-label": "true",
                className: "inline-block min-w-10 rounded border border-border px-1 text-center font-sans text-xs text-fg-muted"
            },
            shortcut?.badge ?? ""
        )
    );

    return React.createElement(
        React.Fragment,
        null,
        trigger,
        requested
            ? React.createElement(
                  React.Suspense,
                  { fallback: null },
                  React.createElement(LazyCommandPaletteDialog, {
                      isOpen: open,
                      setOpen,
                      name: PALETTE_NAME,
                      activeSection,
                      triggerReference,
                      navigatedReference
                  })
              )
            : null
    );
}
