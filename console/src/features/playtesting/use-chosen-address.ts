"use client";

import { useSearchParams } from "next/navigation.js";
import { useCallback, useMemo, useSyncExternalStore } from "react";

const CHOICE_EVENT = "autodev:playtesting-choice";

/**
Put a choice made on the page in the address without a server render, and tell
every reader of `useChosenAddress` in the same turn.
*/
export function chooseAddress(url: string | URL): void {
    globalThis.history.pushState(null, "", url);
    globalThis.dispatchEvent(new Event(CHOICE_EVENT));
}

function subscribe(onChange: () => void): () => void {
    globalThis.addEventListener(CHOICE_EVENT, onChange);
    globalThis.addEventListener("popstate", onChange);
    return () => {
        globalThis.removeEventListener(CHOICE_EVENT, onChange);
        globalThis.removeEventListener("popstate", onChange);
    };
}

const readServerSearch = (): null => null;

/**
The address's parameters as they are now. Null outside a page.

The router publishes a pushed address as a low-priority update, so a link
followed or a form submitted right after a choice would still carry the
address from before it. The live address is read instead; the router's own
copy serves the server render and says when a navigation has changed it.
*/
export function useChosenAddress(): Pick<URLSearchParams, "get" | "getAll"> | null {
    const routed = useSearchParams();
    // A navigation gives this a new identity, which makes React read it again
    // once the navigation has written the address.
    const readSearch = useCallback(() => globalThis.location.search, [routed]);
    const search = useSyncExternalStore<string | null>(subscribe, readSearch, readServerSearch);
    return useMemo(() => (search === null ? routed : new URLSearchParams(search)), [routed, search]);
}
