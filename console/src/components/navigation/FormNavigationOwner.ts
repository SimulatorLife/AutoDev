"use client";

import { usePathname, useRouter } from "next/navigation.js";
import React from "react";

import { requestLiveRevalidation } from "../live-poll/live-poll.ts";
import { ACCENT_TONE_CLASS, ERROR_TONE_CLASS, NEUTRAL_TONE_CLASS, SUCCESS_TONE_CLASS } from "../ui/tones.ts";
import {
    type FormNavigationRouter,
    type FormNavigationStatus,
    fragmentTarget,
    registerFormNavigation,
    scheduleFeedbackDismissal
} from "./form-navigation.ts";
import { registerRouteRefresh, shouldRefreshRoute } from "./route-refresh.ts";

export interface FormNavigationOwnerProperties {
    readonly router?: FormNavigationRouter | undefined;
    readonly initialFeedback?:
        | {
              readonly status: FormNavigationStatus;
              readonly message: string;
          }
        | undefined;
}

const FEEDBACK_TONE_CLASS: Readonly<Record<FormNavigationStatus, string>> = {
    idle: NEUTRAL_TONE_CLASS,
    submitting: ACCENT_TONE_CLASS,
    completed: SUCCESS_TONE_CLASS,
    error: ERROR_TONE_CLASS
};

/**
Root-mounted client island that intercepts same-origin GET/POST form submissions
across the AutoDev Console, replacing native document reloads with client-side
router navigation, in-place server component refreshes, and accessible feedback.
*/
export function FormNavigationOwner({ router: routerProperty, initialFeedback }: FormNavigationOwnerProperties = {}): React.JSX.Element {
    let nextRouter: FormNavigationRouter | null = null;
    try {
        nextRouter = useRouter();
    } catch {
        // In environments without AppRouterContext (such as SSR or unit tests)
    }
    const router = routerProperty ?? nextRouter;

    const [feedback, setFeedback] = React.useState<{
        readonly status: FormNavigationStatus;
        readonly message: string;
        readonly revision: number;
    }>({ ...(initialFeedback ?? { status: "idle", message: "" }), revision: 0 });
    const feedbackReference = React.useRef(feedback);
    const [countdownSeconds, setCountdownSeconds] = React.useState<number | null>(
        feedback.status === "completed" || feedback.status === "error" ? 5 : null
    );
    const [isNavigationPending, startTransition] = React.useTransition();
    const observedNavigationReference = React.useRef(false);

    /**
  Move the focus to the new page's heading after an in-place navigation.
  
  Every navigation in the Console is an in-place one, and the focus the
  operator had on the link they activated was dropped to the document body
  when the page changed: the next Tab started at the skip link and walked the
  whole navigation again before reaching the page they asked for, and a
  screen reader was told nothing at all. Moving the focus to the heading is
  also the announcement -- a focused heading is read out -- so no separate
  live region is needed and nothing is said twice.
  
  This belongs here rather than in the page frame because the page frame is
  replaced by the navigation: the heading it renders survives, but the
  component that rendered it does not, so a component that has to remember
  the previous route cannot tell a navigation from the first load. This
  island is mounted in the root layout, and a layout is the one segment an
  in-place navigation does not replace.
  
  Two guards keep it out of the way. The first route is not a navigation --
  taking the focus on the initial load would steal it from a field the
  operator had already put it in. And a focus that is still somewhere
  deliberate is left alone: a form navigation restores the focus to the field
  that was submitted, and that field must win over the heading.
  
  A navigation that names a fragment lands on that fragment instead. The
  detail drawer is opened by a link carrying the drawer's own anchor, and
  the operator asked for *that panel*, not for the page it sits on -- and the
  fragment is what a browser would have scrolled to, so honouring it keeps
  the two in agreement.
  */
    const currentPathname = usePathname();
    const isFirstPathname = React.useRef(true);
    React.useEffect(() => {
        if (isFirstPathname.current) {
            isFirstPathname.current = false;
            return;
        }
        const active = document.activeElement;
        if (active !== null && active !== document.body && active.isConnected) {
            return;
        }
        const fragment = fragmentTarget();
        if (fragment !== null) {
            fragment.focus({ preventScroll: true });
            return;
        }
        const heading = document.querySelector<HTMLHeadingElement>("main h1");
        heading?.focus({ preventScroll: true });
    }, [currentPathname]);

    // Same-pathname links carrying `#fragment` (such as opening a detail drawer
    // via `/evaluations?evaluationId=...#evaluation-detail-drawer`) keep both
    // `usePathname()` and the table link in place, so watch fragment navigation
    // commits directly and move focus to the requested target element once it
    // settles in the DOM.
    React.useEffect(() => {
        // Effects run only after the browser mounts this client component.
        let pending: { readonly url: string; readonly fragmentId: string } | null = null;
        let observer: MutationObserver | null = null;

        const clearPending = (): void => {
            pending = null;
            observer?.disconnect();
            observer = null;
        };

        const tryFocusPending = (): void => {
            if (!pending) return;
            const { pathname, search, hash } = globalThis.location;
            const current = `${pathname}${search}${hash}`;
            if (current !== pending.url) return;
            const element = document.querySelector<HTMLElement>(`#${CSS.escape(pending.fragmentId)}`);
            if (!element || typeof element.focus !== "function") return;
            clearPending();
            element.focus({ preventScroll: true });
        };

        const handleAnchorClick = (event: MouseEvent): void => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
                return;
            }
            const target = event.target;
            if (!(target instanceof Element)) return;
            const anchor = target.closest<HTMLAnchorElement>("a[href]");
            if (!anchor) return;
            const anchorTarget = anchor.getAttribute("target");
            if (anchorTarget !== null && anchorTarget !== "_self") return;
            let parsed: URL;
            try {
                parsed = new URL(anchor.href, globalThis.location.href);
            } catch {
                return;
            }
            if (parsed.origin !== globalThis.location.origin || parsed.hash.length < 2) {
                return;
            }
            let fragmentId: string;
            try {
                fragmentId = decodeURIComponent(parsed.hash.slice(1));
            } catch {
                return;
            }
            if (fragmentId.length === 0) return;

            clearPending();
            pending = {
                url: `${parsed.pathname}${parsed.search}${parsed.hash}`,
                fragmentId
            };
            observer = new MutationObserver(() => {
                tryFocusPending();
            });
            observer.observe(document.body, { childList: true, subtree: true });
            globalThis.requestAnimationFrame(tryFocusPending);
        };

        const handleHashChange = (): void => {
            tryFocusPending();
        };

        document.addEventListener("click", handleAnchorClick, { capture: true });
        globalThis.addEventListener("hashchange", handleHashChange);
        return () => {
            clearPending();
            document.removeEventListener("click", handleAnchorClick, {
                capture: true
            });
            globalThis.removeEventListener("hashchange", handleHashChange);
        };
    }, []);

    const publishFeedback = React.useCallback((status: FormNavigationStatus, message: string) => {
        const nextFeedback = {
            status,
            message,
            revision: feedbackReference.current.revision + 1
        };
        feedbackReference.current = nextFeedback;
        setFeedback(nextFeedback);
        setCountdownSeconds(status === "completed" || status === "error" ? 5 : null);
    }, []);

    const dismissFeedback = React.useCallback(() => {
        const dismissedFeedback = {
            status: "idle" as const,
            message: "",
            revision: feedbackReference.current.revision + 1
        };
        feedbackReference.current = dismissedFeedback;
        setFeedback(dismissedFeedback);
        setCountdownSeconds(null);
    }, []);

    const navigationRouter = React.useMemo<FormNavigationRouter | null>(
        () =>
            router
                ? {
                      prefetch: (href) => router.prefetch(href),
                      push: (href, options) => startTransition(() => router.push(href, options)),
                      // Next decides the scroll from `scroll === false` alone, so
                      // the default is spelled out here rather than left to the
                      // router's own default.
                      replace: (href, options) => startTransition(() => router.replace(href, { scroll: options?.scroll ?? true })),
                      refresh: () => startTransition(() => router.refresh())
                  }
                : null,
        [router, startTransition]
    );

    React.useEffect(() => {
        if (isNavigationPending) {
            observedNavigationReference.current = true;
            return;
        }
        if (!observedNavigationReference.current) return;

        observedNavigationReference.current = false;
        if (feedbackReference.current.status === "submitting" && feedbackReference.current.message === "Applying filters...") {
            publishFeedback("completed", "Filters applied.");
        }
    }, [isNavigationPending, publishFeedback]);

    React.useEffect(() => {
        if (feedback.status !== "completed" && feedback.status !== "error") {
            return () => {};
        }

        const revision = feedback.revision;
        return scheduleFeedbackDismissal(
            (secondsRemaining) => {
                if (feedbackReference.current.revision === revision) {
                    setCountdownSeconds(secondsRemaining);
                }
            },
            () => {
                if (feedbackReference.current.revision !== revision) return;
                dismissFeedback();
            }
        );
    }, [dismissFeedback, feedback.revision, feedback.status]);

    React.useEffect(() => {
        if (!navigationRouter) {
            return () => {};
        }

        return registerFormNavigation({
            router: navigationRouter,
            onStatusChange: (nextStatus, message) => {
                publishFeedback(nextStatus, message);
            },
            onMutationCommitted: () => {
                requestLiveRevalidation();
            }
        });
    }, [navigationRouter, publishFeedback]);

    React.useEffect(() => {
        if (!navigationRouter || globalThis.window === undefined) {
            return () => {};
        }
        return registerRouteRefresh(() => {
            // A refresh that lands while the Console is navigating takes the
            // navigation's place in the router, and the navigation never applies
            // its page: the address bar does not move and the page the operator
            // asked for does not arrive.
            //
            // So the refresh waits. The page that is being replaced does not
            // need to be reconciled.
            if (!shouldRefreshRoute()) return;
            navigationRouter.refresh();
        }, globalThis.window);
    }, [navigationRouter]);

    return React.createElement(
        "div",
        {
            className: `fixed bottom-4 right-4 z-50 flex max-w-[min(24rem,calc(100vw-2rem))] items-start gap-3 rounded-md px-4 py-3 text-sm shadow-lg ${FEEDBACK_TONE_CLASS[feedback.status]}`,
            hidden: feedback.status === "idle",
            "data-form-navigation-owner": "true",
            "data-form-navigation-status": feedback.status
        },
        React.createElement(
            "div",
            {
                role: feedback.status === "error" ? "alert" : "status",
                "aria-live": feedback.status === "error" ? "assertive" : "polite",
                "aria-atomic": "true",
                className: "min-w-0 flex-1"
            },
            feedback.message
        ),
        countdownSeconds !== null && (feedback.status === "completed" || feedback.status === "error")
            ? React.createElement(
                  "span",
                  {
                      "aria-live": "off",
                      className: "shrink-0 text-xs",
                      "data-feedback-countdown": "true"
                  },
                  `Dismisses in ${countdownSeconds} ${countdownSeconds === 1 ? "second" : "seconds"}`
              )
            : null,
        feedback.status === "idle"
            ? null
            : React.createElement(
                  "button",
                  {
                      type: "button",
                      "aria-label": "Dismiss notification",
                      title: "Dismiss notification",
                      className: "-mr-1 -mt-1 shrink-0 rounded p-1 text-base leading-none hover:bg-black/10",
                      onClick: dismissFeedback
                  },
                  "×"
              )
    );
}
