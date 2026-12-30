/**
How long a fragment navigation may wait for its target to render.
*/
const TARGET_WAIT_MS = 10_000;

export type FragmentFocusView = Pick<Window, "addEventListener" | "removeEventListener" | "setTimeout" | "clearTimeout" | "requestAnimationFrame"> & {
    readonly document: Pick<Document, "addEventListener" | "removeEventListener" | "querySelector" | "body">;
    readonly location: Pick<Location, "href" | "origin">;
    readonly CSS: Pick<typeof CSS, "escape">;
    readonly MutationObserver: typeof MutationObserver;
};

interface FragmentWait {
    readonly href: string;
    readonly attempt: () => void;
    readonly release: () => void;
}

/**
The destination of a click that navigates this page, or null when the click
opens elsewhere, is already cancelled, or is not on a link.
*/
function clickDestination(event: MouseEvent, currentHref: string): URL | null {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return null;
    const anchor = (event.target as Partial<Element> | null)?.closest?.<HTMLAnchorElement>("a[href]");
    if (!anchor) return null;
    const anchorTarget = anchor.getAttribute("target");
    if (anchorTarget !== null && anchorTarget !== "_self") return null;
    return URL.canParse(anchor.href, currentHref) ? new URL(anchor.href, currentHref) : null;
}

function fragmentIdOf(url: URL): string {
    try {
        return decodeURIComponent(url.hash.slice(1));
    } catch {
        return "";
    }
}

/**
Move focus to the element a fragment link names, once it has rendered.

One navigation owns the wait at a time. The next navigation, a history
traversal, leaving the destination, the wait limit and the returned cleanup
each end it, so a target that renders later cannot take the focus.
*/
export function registerFragmentFocus(view: FragmentFocusView): () => void {
    const state: { wait: FragmentWait | null } = { wait: null };

    const cancel = (): void => {
        state.wait?.release();
        state.wait = null;
    };

    const waitForTarget = (href: string, fragmentId: string): void => {
        let hasArrived = false;
        const attempt = (): void => {
            if (state.wait?.attempt !== attempt) return;
            if (view.location.href !== href) {
                if (hasArrived) cancel();
                return;
            }
            hasArrived = true;
            const element = view.document.querySelector<HTMLElement>(`#${view.CSS.escape(fragmentId)}`);
            if (element === null) return;
            cancel();
            element.focus({ preventScroll: true });
        };
        const observer = new view.MutationObserver(attempt);
        const timer = view.setTimeout(cancel, TARGET_WAIT_MS);
        state.wait = {
            href,
            attempt,
            release: () => {
                observer.disconnect();
                view.clearTimeout(timer);
            }
        };
        observer.observe(view.document.body, { childList: true, subtree: true });
        view.requestAnimationFrame(attempt);
    };

    const handleClick = (event: MouseEvent): void => {
        const destination = clickDestination(event, view.location.href);
        if (destination === null) return;
        cancel();
        const fragmentId = fragmentIdOf(destination);
        if (destination.origin === view.location.origin && fragmentId.length > 0) waitForTarget(destination.href, fragmentId);
    };

    // The address has already moved when these fire, so an address other than
    // the awaited one means the operator went somewhere else.
    const handleAddressChange = (): void => {
        if (state.wait !== null && view.location.href !== state.wait.href) cancel();
        state.wait?.attempt();
    };

    view.document.addEventListener("click", handleClick, { capture: true });
    view.addEventListener("hashchange", handleAddressChange);
    view.addEventListener("popstate", handleAddressChange);
    return () => {
        cancel();
        view.document.removeEventListener("click", handleClick, { capture: true });
        view.removeEventListener("hashchange", handleAddressChange);
        view.removeEventListener("popstate", handleAddressChange);
    };
}
