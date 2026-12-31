import { expect, type Locator, type Page } from "@playwright/test";

/**
One canonical resource route and the resource it answers with.
*/
export interface CanonicalRoute {
    /**
  The route's path.
  */
    readonly path: string;
    /**
  The section the route belongs to, which is what the sidebar marks.
  */
    readonly section: string;
    /**
  The heading the route answers with.
  */
    readonly heading: string;
}

/**
Wait until the page's own content has replaced its loading shell, and the
client has taken the page over.

The Console streams a page: the shell and its loading state arrive first
and the resource's own content is swapped in afterwards. Measuring the
shell would measure the placeholder rather than the page.

The content arriving is not the same as the client arriving. The markup is
server-rendered, so the page is on the screen before the bundle that makes
it respond has run -- and everything the operator does with the keyboard,
the palette's shortcut, the filters and the write controls all belong to
the client. A keystroke in the gap between the two goes nowhere, and a
page that has been asserted against in that gap passes every check about
what it shows and fails every check about what it does.

So the wait requires both, and the page publishes the difference: the
marker is rendered with the page's own content, so it cannot be set by the
loading state that stands in for a page that has not arrived.
*/
export async function waitForPageContent(page: Page): Promise<void> {
    await expect(page.locator("[data-feature]").first()).toBeVisible();
    await expect(page.locator("[data-console-loading]")).toHaveCount(0);
    await expect(page.locator("[data-hydration-marker][data-hydrated='true']")).toHaveCount(1);
}

/**
Wait for a route to answer with its heading, and say *why* it did not.

A page that never renders its heading has two very different causes, and
they need opposite responses. The first is a broken page: the markup is
there and the heading is not. The second is a server that could not answer:
Next's client bundle timed out loading and the framework replaced the page
with its own error boundary, so the heading the server rendered is gone and
the page says "a client-side exception has occurred".

The second is not a page fault, and reporting it as one sends the reader
looking for a defect in the Console. It is what a starved machine looks
like: measured on a loaded box, the chunk request took 124 seconds against
a 120-second chunk timeout, while the same server answered that chunk in
12 milliseconds once the machine was quiet.

So the wait fails fast and says which of the two it is.
*/
export async function expectRouteHeading(page: Page, route: CanonicalRoute): Promise<void> {
    try {
        await expect(routeHeading(page, route)).toBeVisible();
    } catch (error) {
        let isBoundaryVisible = false;
        try {
            isBoundaryVisible = await page.locator("text=Application error").first().isVisible();
        } catch {
            // Preserve the original assertion error if the fallback cannot be read.
        }
        if (isBoundaryVisible) {
            throw new Error(
                `${route.path} fell back to Next's client-side error boundary: the page's ` +
                    "client bundle did not load. The server could not answer in time, which " +
                    "is a machine under load rather than a page that failed. Check the load " +
                    "average before reading this as a Console defect.",
                { cause: error }
            );
        }
        throw error;
    }
}

/**
The canonical resources the target state names.

The grouping is presentation only: all fifteen resources have first-class
routes. Overview summarizes live signals without linking to them; the other routes answer with
their own resource rather than a shared summary surface.
*/
export const CANONICAL_ROUTES: readonly CanonicalRoute[] = [
    { path: "/overview", section: "overview", heading: "Overview" },
    { path: "/agents", section: "agents", heading: "Agents" },
    { path: "/providers", section: "providers", heading: "Providers" },
    { path: "/mcps", section: "mcps", heading: "MCPs" },
    { path: "/skills", section: "skills", heading: "Skills" },
    { path: "/hooks", section: "hooks", heading: "Hooks" },
    { path: "/prompts", section: "prompts", heading: "Prompts" },
    { path: "/permissions", section: "permissions", heading: "Permissions" },
    { path: "/tools", section: "tools", heading: "Tools" },
    { path: "/usage", section: "usage", heading: "Usage" },
    { path: "/evaluations", section: "evaluations", heading: "Evaluations" },
    { path: "/playtesting", section: "playtesting", heading: "Playtesting" },
    { path: "/workspaces", section: "workspaces", heading: "Workspaces" },
    { path: "/github", section: "github", heading: "GitHub" }
];

/**
The detail surfaces of the resources that have one.

A detail page is headed by the item it is about, and its breadcrumb links back
to the resource.

The workspace detail is not among them: its page reads the Playtesting
grant panel, and that surface belongs to the session working on
Playtesting, so a sweep that judged it would be answering for work that is
not this one's to judge.
*/
export const DETAIL_ROUTES: readonly CanonicalRoute[] = [
    { path: "/agents/default", section: "agents", heading: "default" },
    { path: "/providers/claude", section: "providers", heading: "claude" },
    {
        path: "/providers/claude/models/sonnet",
        section: "providers",
        heading: "sonnet"
    },
    { path: "/mcps/lsp", section: "mcps", heading: "lsp" },
    { path: "/prompts/review", section: "prompts", heading: "review" },
    { path: "/skills/code-review", section: "skills", heading: "code-review" },
    { path: "/hooks/preToolUse", section: "hooks", heading: "preToolUse" },
    {
        path: "/tools/mcp__lsp__lsp_goto_definition",
        section: "tools",
        heading: "mcp__lsp__lsp_goto_definition"
    }
];

/**
The surfaces that are a section's own view rather than the section itself.

A section reached with a view chosen is a different surface from the section:
the Memory page's tabs, the Playtesting page's four views, the Evaluations
page's comparisons and the Usage dashboard's live scope each carry their own
tables, and the canonical route never reaches them. A sweep that stops at
the sections cannot report on any of them.

A view is headed by its section. A Playtesting session is an item of its own
and is headed by its id.
*/
const SUBSURFACE_ROUTES: readonly CanonicalRoute[] = [
    {
        path: "/playtesting/sessions/episode-17?workspaceId=fixture%2Fgame",
        section: "playtesting",
        heading: "episode-17"
    },
    {
        path: "/playtesting/sessions/episode-visual-debrief?workspaceId=fixture%2Fgame",
        section: "playtesting",
        heading: "episode-visual-debrief"
    },
    {
        path: "/playtesting?view=overview&workspaceId=fixture%2Fgame",
        section: "playtesting",
        heading: "Playtesting"
    },
    {
        path: "/playtesting?view=sessions&workspaceId=fixture%2Fgame",
        section: "playtesting",
        heading: "Playtesting"
    },
    {
        path: "/playtesting?view=findings&workspaceId=fixture%2Fgame",
        section: "playtesting",
        heading: "Playtesting"
    },
    {
        path: "/evaluations?tab=comparisons",
        section: "evaluations",
        heading: "Evaluations"
    },
    {
        path: "/usage?range=ACTIVE_SESSIONS",
        section: "usage",
        heading: "Usage"
    }
];

/**
Every surface the Console's own sweeps walk.

The canonical routes are the Console's sections and the detail routes are
its resources. The Memory page's tabs are surfaces of a surface, and so is
the claim drawer behind a claim's link -- a sweep that stops at the sections
never reaches either of them, and what it cannot reach it cannot report.
*/
/**
Every surface the Console's own sweeps walk, with the heading each answers.

One list, so that a surface is named once: the sweeps that need only a path
take the paths, and the sweeps that need a heading -- the responsive one,
which waits for the page's own name before it measures anything -- take the
routes.
*/
export const SWEEP_SURFACES: readonly CanonicalRoute[] = [
    ...CANONICAL_ROUTES,
    ...DETAIL_ROUTES,
    ...SUBSURFACE_ROUTES,
    // The page an operator lands on after a stale link. It is a page the Console
    // renders, with its own controls, its own heading and its own reason, and
    // no sweep walked it -- so nothing had ever asked the browser about it.
    {
        path: "/no-such-resource",
        section: "",
        heading: "Page not found"
    },
    // The workspace detail page. It reads the Playtesting grant panel, and
    // that panel belongs to the session working on Playtesting -- but a sweep
    // that measures whether a page is legible and operable is not judging who
    // owns the work behind it, and an operator lands on this page as surely as
    // on any other.
    {
        path: "/workspaces/fixture/game",
        section: "workspaces",
        heading: "fixture/game"
    }
];

/**
The colour pattern the browser reports.

It is compiled once here rather than on every element, and handed to the
page because the page is where it is used.
*/
const RGBA_PATTERN = /rgba?\(([^)]+)\)/u;

/**
The text inside a selection that is too faint to read.

The measurement is the browser's own: the colour it painted the text with,
against the colour it painted behind it, with every transparent layer
composited and every ancestor's opacity applied. A surface with a gradient
behind its text is measured against the flat colour beneath the gradient,
which is an approximation -- the one the Console's own scrims make.

WCAG 1.4.3 asks for 4.5:1 for body text and 3:1 for large text, and it
exempts the text of an inactive control -- a disabled button's label is
allowed to be faint, because the operator cannot act on it either way.
*/
export function illegibleText(page: Page, selector: string): Promise<readonly string[]> {
    return page.evaluate(
        ({ scope, pattern }) => {
            interface Colour {
                r: number;
                g: number;
                b: number;
                a: number;
            }

            const parse = (value: string): Colour | null => {
                const match = value.match(pattern);
                if (match === null) return null;
                const parts = (match[1] ?? "").split(",").map((part) => Number(part.trim()));
                return {
                    r: parts[0] ?? 0,
                    g: parts[1] ?? 0,
                    b: parts[2] ?? 0,
                    a: parts[3] ?? 1
                };
            };

            function channel(value: number): number {
                const s = value / 255;
                return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
            }

            const luminance = (colour: Colour): number => 0.2126 * channel(colour.r) + 0.7152 * channel(colour.g) + 0.0722 * channel(colour.b);

            const over = (front: Colour, back: Colour): Colour => ({
                r: front.r * front.a + back.r * (1 - front.a),
                g: front.g * front.a + back.g * (1 - front.a),
                b: front.b * front.a + back.b * (1 - front.a),
                a: 1
            });

            const ratio = (front: Colour, back: Colour): number => {
                const light = Math.max(luminance(front), luminance(back));
                const dark = Math.min(luminance(front), luminance(back));
                return (light + 0.05) / (dark + 0.05);
            };

            const backgroundOf = (element: Element): Colour => {
                let node: Element | null = element;
                let accumulator: Colour | null = null;
                while (node !== null) {
                    const colour = parse(getComputedStyle(node).backgroundColor);
                    if (colour !== null && colour.a > 0) {
                        accumulator = accumulator === null ? colour : over(accumulator, colour);
                        if (accumulator.a >= 1) return accumulator;
                    }
                    node = node.parentElement;
                }
                return accumulator ?? { r: 0, g: 0, b: 0, a: 1 };
            };

            function opacityOf(element: Element): number {
                let node: Element | null = element;
                let opacity = 1;
                while (node !== null) {
                    opacity *= Number(getComputedStyle(node).opacity);
                    node = node.parentElement;
                }
                return opacity;
            }

            /**
      The text of an inactive control is exempt: it cannot be acted on.
      */
            function isInactive(element: Element): boolean {
                return element.closest("[disabled], [aria-disabled='true']") !== null;
            }

            /**
      The failure this element carries, or null when it carries none.
      */
            const failureOf = (element: Element): string | null => {
                if (element.children.length > 0) return null;
                // An empty field paints its placeholder, in the placeholder's colour.
                const isField = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement;
                if (isField && element.value !== "") return null;
                const text = (isField ? element.placeholder : (element.textContent ?? "")).trim();
                if (text.length === 0) return null;
                const rect = element.getBoundingClientRect();
                if (rect.width === 0 || rect.height === 0) return null;
                const style = getComputedStyle(element, isField ? "::placeholder" : null);
                // Text that is not painted is not too faint to read. A closed disclosure
                // hides its content with `content-visibility`, and the hidden content
                // still reports a box and a colour -- so a sweep that measures it is
                // measuring something no operator can see.
                if (
                    style.visibility === "hidden" ||
                    !element.checkVisibility() ||
                    style.webkitTextFillColor === "transparent" ||
                    isInactive(element)
                ) {
                    return null;
                }
                const foreground = parse(style.color);
                if (foreground === null) return null;
                const opacity = opacityOf(element);
                if (opacity <= 0) return null;
                const background = backgroundOf(element);
                const painted = over(
                    {
                        r: foreground.r,
                        g: foreground.g,
                        b: foreground.b,
                        a: foreground.a * opacity
                    },
                    background
                );
                const size = Number(style.fontSize.replace(/px$/u, ""));
                const weight = Number(style.fontWeight) || 400;
                const needed = size >= 24 || (size >= 18.66 && weight >= 700) ? 3 : 4.5;
                const value = ratio(painted, background);
                if (value >= needed) return null;
                return `"${text.slice(0, 32)}" is ${String(Math.round(value * 100) / 100)}:1, needs ${String(needed)}:1`;
            };

            const results: string[] = [];
            for (const element of document.querySelectorAll(scope)) {
                const failure = failureOf(element);
                if (failure !== null) results.push(failure);
            }
            return results;
        },
        { scope: selector, pattern: RGBA_PATTERN }
    );
}

export const SWEEP_ROUTES: readonly string[] = SWEEP_SURFACES.map((route) => route.path);

/**
The heading a route answers with.
*/
export function routeHeading(page: Page, route: CanonicalRoute): Locator {
    return page.getByRole("heading", { name: route.heading, level: 1, exact: true });
}

/**
Whether the document is no wider than the window it is read in.

A page that scrolls sideways is not narrow, it is broken: the operator has
to scroll to read a row, and the scrollbar at the bottom of the window is
the only cue that there is more to the right.
*/
export function doesDocumentFitViewport(page: Page): Promise<boolean> {
    return page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
}

/**
The headings of a document, in the order they appear.
*/
interface HeadingStructure {
    /**
  One heading, with the level it was written at.
  */
    readonly level: number;
    /**
  The heading's text.
  */
    readonly text: string;
}

/**
The headings of a document and the identifiers it repeats.

A heading that skips a level (`h2` straight to `h4`) tells a screen reader
that something is missing between them, and a repeated identifier makes a
fragment link and a label point at the first of the two rather than the one
the author meant.
*/
export interface DocumentStructure {
    /**
  The headings, in document order.
  */
    readonly headings: readonly HeadingStructure[];
    /**
  The identifiers that appear more than once.
  */
    readonly duplicateIds: readonly string[];
}

/**
Read the headings and the repeated identifiers of a rendered document.

The headings are the page's own: the navigation carries its own group
headings, and those are a separate landmark rather than part of the page's
outline.
*/
export function documentStructure(page: Page): Promise<DocumentStructure> {
    return page.evaluate(() => {
        const headings = Array.from(document.querySelectorAll("main h1, main h2, main h3, main h4, main h5, main h6"), (element) => ({
            level: Number(element.tagName.slice(1)),
            text: (element.textContent ?? "").trim()
        }));

        const seen = new Set<string>();
        const duplicateIds: string[] = [];
        const identifiedElements = document.querySelectorAll("[id]");
        for (const element of identifiedElements) {
            const id = element.getAttribute("id") ?? "";
            if (id.length === 0) continue;
            if (seen.has(id)) {
                duplicateIds.push(id);
            }
            seen.add(id);
        }

        return { headings, duplicateIds };
    });
}

/**
A piece of content that does not fit the box holding it.
*/
export interface ClippedContent {
    /**
  What the element is, so the finding can be found in the source.
  */
    readonly description: string;
    /**
  How much wider the content is than the box that holds it.
  */
    readonly overflowPx: number;
}

/**
The content a page holds that its own box cannot show.

Five things are not a defect, and each of them is a decision rather than an
accident: a box that scrolls (`overflow-x: auto`) is a box that says so, a
truncated line (`text-overflow: ellipsis`) keeps its full text on its title,
a box with no width of its own is not laid out, a visually hidden label is a
1px box whose content is its intrinsic width by construction, and content
inside a closed disclosure is not on the page at all. What is left is
content that is silently cut off with no way to reach it -- the failure this
looks for.

The closed disclosure is the one that needed the browser's answer rather than
the source's. A `<details>` that is closed hides its content with
`content-visibility`, so the content still reports a box -- and a box whose
content is wider than it reads as a clip to anything that measures. The
operator cannot see any of it: the disclosure is closed, and opening it
re-lays it out. `checkVisibility()` is the question the source cannot answer
and the browser can: is this content rendered at all?

A form control's own value is not that. An `<input>` reports its value's
width as its scroll width, so a filled field narrower than its value reads
here as a 23px clip -- but the field is the operator's own editable value:
focusing it scrolls the value into view and selecting it takes the whole of
it, and the text is not layout that the page is hiding. A `<select>` and a
`<textarea>` already scroll, so they never reach this check at all.
*/
export function clippedContent(page: Page): Promise<readonly ClippedContent[]> {
    return page.evaluate(() => {
        const findings: Array<{ description: string; overflowPx: number }> = [];
        // A pending mark turns, and its turning corners leave its own box. It is
        // motion rather than content, so it has nothing a reader could lose.
        const elements = document.querySelectorAll("main *:not([data-loading-spinner], [data-loading-spinner] *)");
        for (const element of elements) {
            const style = getComputedStyle(element);
            if (
                style.overflowX === "auto" ||
                style.overflowX === "scroll" ||
                element.clientWidth === 0 ||
                element.tagName === "INPUT" ||
                !element.checkVisibility()
            )
                continue;
            // A visually hidden label is a 1px box; its content is wider than it by
            // definition and always has been.
            const box = element.getBoundingClientRect();
            if (box.width <= 1 || box.height <= 1) continue;
            const overflowPx = element.scrollWidth - element.clientWidth;
            if (overflowPx <= 1) continue;
            const classes = element.getAttribute("class") ?? "";
            findings.push({
                description: `${element.tagName.toLowerCase()}${classes.length === 0 ? "" : `.${classes.split(" ").filter(Boolean).slice(0, 4).join(".")}`}`,
                overflowPx
            });
        }
        return findings;
    });
}

/**
How much of the page's own heading its box cannot show.

The heading is the one piece of the page that says which page it is, and it
is drawn in the header rather than in the body, so the sweep that looks for
clipped content never sees it. It is also the one piece that has to be
readable without a pointer: a phone has no hover, so a heading that only
exists in a tooltip is a heading nobody on a phone can read.
*/
export function headingClipping(page: Page): Promise<number> {
    return page.evaluate(() => {
        const heading = document.querySelector("h1");
        if (heading === null) return 0;
        return Math.max(0, heading.scrollWidth - heading.clientWidth);
    });
}

/**
One stat card of a page, addressed by its title.

The cards are definition lists, so the title is the term and the value and
the subtitle belong to the same list. Addressing the card by its term
keeps an assertion about the card rather than about a number, which
appears in several places on a page -- a sidebar badge, a filter summary
and a pager can all carry the same figure.
*/
export function statCard(page: Page, title: string): Locator {
    return page.locator("dl").filter({
        has: page.locator("dt").filter({ hasText: title })
    });
}

/**
Asserts that a value slot shows the Console's unobserved placeholder.

An absent value renders as a muted en dash whose meaning, "Unknown",
is its hover title and its screen-reader text. The slot's text content is
therefore the dash plus the hidden words, so it is identified by the
placeholder's marker rather than by matching text.
*/
const NOT_OBSERVED_DASH = "\u{2013}";

export async function expectNotObserved(slot: Locator): Promise<void> {
    const placeholder = slot.locator('[data-not-observed="true"]').first();
    await expect(placeholder).toHaveAttribute("title", "Unknown");
    await expect(placeholder.locator('[aria-hidden="true"]')).toHaveText(NOT_OBSERVED_DASH);
}

/**
The elements on the page that move, or that would move when they change.

An animation still running and a transition waiting for a change are both
motion. Asking the computed style covers both without having to catch a
150ms slide while it happens.
*/
export function movingElements(page: Page): Promise<{ readonly moving: readonly string[]; readonly counted: number }> {
    return page.evaluate(() => {
        const moving: string[] = [];
        let counted = 0;
        for (const element of document.querySelectorAll("body *")) {
            if (!element.checkVisibility({ visibilityProperty: true })) continue;
            counted += 1;
            const style = getComputedStyle(element);
            const isAnimating = style.animationName !== "none" && style.animationPlayState !== "paused";
            const isTransitioning =
                style.transitionProperty !== "none" && style.transitionDuration.split(",").some((part) => !/^0m?s$/u.test(part.trim()));
            if (!isAnimating && !isTransitioning) continue;
            const text = (element.textContent ?? "").trim().slice(0, 24);
            moving.push(
                `<${element.tagName.toLowerCase()}> ${isAnimating ? style.animationName : `transition ${style.transitionProperty}`} "${text}"`
            );
        }
        return { moving, counted };
    });
}
