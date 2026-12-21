/**
The browser half of the visual playtest driver.

Every function here is handed to Playwright's `page.evaluate`, which
serializes it and runs it inside the game's page. Nothing here may close
over module scope, and everything it needs travels as its argument.

This module is type-checked as its own project (`runtime/tsconfig.browser.json`)
against the DOM library, because it runs in the browser. The Node programs
see only its emitted declarations, so the DOM globals it uses never leak
into Node code.
*/

/**
Whether the page is showing the game yet.

A game boots in stages, and the stage the driver used to capture is the
one where the document exists but nothing is on the screen: the canvas
element has not been created, or it is hidden, or it is still one flat
colour. A frame taken then shows a blank screen no matter what the player
is looking at, and the decision that follows is grounded in nothing.

The page shows the game when the player can see it, and a page shows
itself in one of two ways:

- a canvas that shows more than one colour is a painted scene. The canvas
  is sampled inside a frame callback, because a drawing buffer that is not
  preserved is emptied once the frame has been composited.
- a game that renders into the DOM has no canvas to read, and it shows
  itself as visible controls or visible text.

This runs in the page, so it must not close over anything out here.
*/
export function hasPageRenderedInBrowser(): Promise<boolean> {
    return new Promise((resolve) => {
        requestAnimationFrame(() => {
            // eslint-disable-next-line unicorn/consistent-function-scoping -- this function is serialized into the page, so it cannot use module scope
            const isVisible = (element: Element): boolean => {
                const rect = element.getBoundingClientRect();
                const style = getComputedStyle(element);
                // An element that reaches past the viewport is still drawn; what
                // matters is that the page shows part of it.
                return (
                    rect.width > 0 &&
                    rect.height > 0 &&
                    rect.right > 0 &&
                    rect.bottom > 0 &&
                    rect.left < window.innerWidth &&
                    rect.top < window.innerHeight &&
                    style.display !== "none" &&
                    style.visibility !== "hidden" &&
                    style.opacity !== "0"
                );
            };
            for (const canvas of document.querySelectorAll("canvas")) {
                if (!isVisible(canvas) || canvas.width === 0 || canvas.height === 0) continue;
                const probe = document.createElement("canvas");
                probe.width = 16;
                probe.height = 16;
                const context = probe.getContext("2d");
                if (context === null) continue;
                // Nearest-neighbour sampling: a smoothed downscale averages fine
                // detail away, and a scene of thin stripes would read as one flat
                // colour long after it has been painted.
                context.imageSmoothingEnabled = false;
                try {
                    context.drawImage(canvas, 0, 0, 16, 16);
                } catch {
                    continue;
                }
                const pixels = context.getImageData(0, 0, 16, 16).data;
                const first = [pixels[0], pixels[1], pixels[2], pixels[3]];
                for (let index = 4; index < pixels.length; index += 4) {
                    if (
                        pixels[index] !== first[0] ||
                        pixels[index + 1] !== first[1] ||
                        pixels[index + 2] !== first[2] ||
                        pixels[index + 3] !== first[3]
                    ) {
                        resolve(true);
                        return;
                    }
                }
            }
            // A game that renders into the DOM shows itself as rendered text.
            // innerText counts only text the browser actually laid out: textContent
            // counts the text of hidden descendants too, and a booting page is full
            // of markup that is not on the screen.
            // eslint-disable-next-line unicorn/prefer-dom-node-text-content -- textContent is the hidden text, which is exactly what this must not count
            if ((globalThis.document?.body?.innerText ?? "").trim().length > 0) {
                resolve(true);
                return;
            }
            // Or as a control the player can see.
            const controlSelector =
                'button,a[href],input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[role="option"],[role="textbox"],[role="combobox"]';
            for (const element of document.querySelectorAll(controlSelector)) {
                if (isVisible(element)) {
                    resolve(true);
                    return;
                }
            }
            resolve(false);
        });
    });
}

/**
One interactive control the page reports.
*/
export interface RawControl<Role extends string> {
    readonly index: number;
    readonly role: Role;
    readonly name: string;
    readonly enabled: boolean;
    readonly focused: boolean;
    readonly inputKind: "none" | "text-entry" | "password";
    /**
  Private-only destination origin for link admission; never model-visible.
  */
    readonly navigationOrigin: string | null;
    readonly bounds: {
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
    };
}

/**
What the page itself reports when the driver reads it.
*/
export interface RawPageReport<Role extends string> {
    readonly controls: readonly RawControl<Role>[];
    readonly passwordVisible: boolean;
    readonly truncatedControls: boolean;
    /**
  The screen the page is showing, or null when it names none.
  */
    readonly phase: string | null;
    /**
  The progress the page reports, or null when it reports none.
  */
    readonly progress: string | null;
    /**
  Whether the page reports that it is still loading.
  */
    readonly loading: boolean;
}

/**
What the page read needs, handed to the page itself.

The page read runs inside the browser, where the Runtime's module scope
does not exist, so the patterns and roles it needs travel with it.
*/
export interface PageReadInput<Role extends string> {
    /**
  The whitespace the words of an attribute are separated by.
  */
    readonly whitespace: RegExp;
    /**
  The autocomplete values that mark a field as a password field.
  */
    readonly passwordAutocomplete: RegExp;
    /**
  The control roles the Runtime acts on; a control with any other role is
  not reported.
  */
    readonly roles: readonly Role[];
}

export function pageReadInBrowser<Role extends string>(input: PageReadInput<Role>): RawPageReport<Role> {
    const selector =
        'button,a[href],input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[role="option"],[role="textbox"],[role="combobox"]';
    const allowedRoles = new Set<string>(input.roles);
    const isAllowedRole = (role: string | null): role is Role => role !== null && allowedRoles.has(role);
    // The page cannot change while this read runs, so the viewport is the
    // one the read started with.
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const isVisible = (element: Element): boolean => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return (
            rect.width > 0 &&
            rect.height > 0 &&
            rect.left >= 0 &&
            rect.top >= 0 &&
            rect.right <= viewport.width &&
            rect.bottom <= viewport.height &&
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            style.opacity !== "0"
        );
    };
    const accessibleName = (element: Element): string => {
        const aria = element.getAttribute("aria-label");
        if (aria?.trim()) return aria.trim().slice(0, 512);
        const labelledBy = element.getAttribute("aria-labelledby");
        if (labelledBy) {
            const text = labelledBy
                .split(input.whitespace)
                .map((id) => {
                    const label = id === "" ? null : document.querySelector(`#${CSS.escape(id)}`);
                    return label?.textContent ?? "";
                })
                .join(" ")
                .trim();
            if (text) return text.slice(0, 512);
        }
        if ("labels" in element) {
            const labels = Array.from((element as HTMLInputElement).labels ?? [], (label) => label.textContent ?? "")
                .join(" ")
                .trim();
            if (labels) return labels.slice(0, 512);
        }
        const title = element.getAttribute("title");
        if (title?.trim()) return title.trim().slice(0, 512);
        const tag = element.tagName.toLowerCase();
        if (["input", "textarea", "select"].includes(tag)) return "";
        return (element.textContent ?? "").trim().slice(0, 512);
    };
    /**
  The role an element claims, or the one its tag implies.
  
  The role the element states wins over the one its tag implies, and an
  element that claims nothing and implies nothing has no role.
  */
    const claimedRole = (element: Element): string | null => {
        const explicit = element.getAttribute("role");
        if (explicit) return explicit.split(input.whitespace)[0] ?? null;
        const tag = element.tagName.toLowerCase();
        if (tag === "button") return "button";
        if (tag === "a" && element.hasAttribute("href")) return "link";
        if (tag === "textarea") return "textbox";
        if (tag === "select") return "combobox";
        if (tag === "input") {
            const type = (element.getAttribute("type") ?? "text").toLowerCase();
            if (type === "checkbox") return "checkbox";
            if (type === "radio") return "radio";
            if (["button", "submit", "reset"].includes(type)) return "button";
            if (type !== "hidden") return "textbox";
        }
        return null;
    };
    /**
  The role the Runtime offers for an element, or null when it offers none.
  
  A role the Runtime does not act on is no role at all: the observation
  only carries the roles the Runtime can dispatch to.
  */
    const roleFor = (element: Element): Role | null => {
        const role = claimedRole(element);
        return isAllowedRole(role) ? role : null;
    };
    const inputKindFor = (element: Element): RawControl<Role>["inputKind"] => {
        const tag = element.tagName.toLowerCase();
        const type = (element.getAttribute("type") ?? "text").toLowerCase();
        const autocomplete = element.getAttribute("autocomplete") ?? "";
        if ((tag === "input" && type === "password") || input.passwordAutocomplete.test(autocomplete)) {
            return "password";
        }
        if (
            tag === "textarea" ||
            (tag === "input" && !["button", "submit", "reset", "checkbox", "radio", "hidden"].includes(type)) ||
            element.getAttribute("contenteditable") === "true"
        ) {
            return "text-entry";
        }
        return "none";
    };
    /**
  The screen the page is showing.
  
  A game's screen is named by its own heading, and the document title is
  the fallback for a page that has no heading. The text is bounded because
  a heading can carry a live counter, and a counter is not a phase.
  */
    const phaseText = (): string | null => {
        const heading = document.querySelector('h1,[role="heading"][aria-level="1"]');
        const text = heading !== null && isVisible(heading) ? (heading.textContent ?? "") : (document.title ?? "");
        const trimmed = text.split(input.whitespace).join(" ").trim();
        return trimmed.length > 0 ? trimmed.slice(0, 128) : null;
    };
    /**
  The progress the page reports.
  
  A page that shows progress says so in the standard way: a progress bar
  with a value, or a progress element. A progress bar without a value is a
  loading indicator, not a measurement.
  */
    const progressReading = (): {
        readonly progress: string | null;
        readonly loading: boolean;
    } => {
        const element = document.querySelector('[role="progressbar"],progress');
        const isBusy =
            globalThis.document?.body?.getAttribute("aria-busy") === "true" ||
            globalThis.document?.documentElement?.getAttribute("aria-busy") === "true";
        if (element === null) {
            return { progress: null, loading: isBusy };
        }
        // A native progress element that has no value yet is an indeterminate
        // element: it reports a value of zero rather than a measurement, and it
        // is a loading indicator rather than the game's progress. The attribute
        // is what says so, because a browser that does not implement the
        // `indeterminate` property still leaves the value attribute off.
        const value =
            element.getAttribute("aria-valuetext") ??
            element.getAttribute("aria-valuenow") ??
            (element instanceof HTMLProgressElement && element.hasAttribute("value") ? String(element.value) : null);
        if (value === null || value.trim().length === 0) {
            return {
                progress: null,
                loading: isBusy || isVisible(element)
            };
        }
        return { progress: value.trim().slice(0, 64), loading: isBusy };
    };
    const candidates = Array.from(document.querySelectorAll(selector));
    const controls: RawControl<Role>[] = [];
    let isPasswordVisible = false;
    let visibleControlCount = 0;
    for (const [index, element] of candidates.entries()) {
        if (!isVisible(element)) continue;
        visibleControlCount += 1;
        if (controls.length >= 257) continue;
        const role = roleFor(element);
        if (!role) continue;
        const inputKind = inputKindFor(element);
        if (inputKind === "password") isPasswordVisible = true;
        const rect = element.getBoundingClientRect();
        const isDisabled =
            ("disabled" in element && Boolean((element as HTMLButtonElement).disabled)) || element.getAttribute("aria-disabled") === "true";
        controls.push({
            index,
            role,
            name: accessibleName(element),
            enabled: !isDisabled,
            focused: document.activeElement === element,
            inputKind,
            navigationOrigin:
                role === "link"
                    ? (() => {
                          try {
                              const destination = new URL((element as HTMLAnchorElement).href, document.baseURI);
                              return destination.protocol === "http:" || destination.protocol === "https:" ? destination.origin : null;
                          } catch {
                              return null;
                          }
                      })()
                    : null,
            bounds: {
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height
            }
        });
    }
    const reading = progressReading();
    return {
        controls: controls.slice(0, 256),
        passwordVisible: isPasswordVisible,
        truncatedControls: visibleControlCount > 256,
        phase: phaseText(),
        progress: reading.progress,
        loading: reading.loading
    };
}

/**
Whether a click at the middle of an element would reach it now: it is on
screen and nothing covers it. Reading this sends no input to the page.
*/
export function isElementReachableInBrowser(element: Element): boolean {
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    let hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    while (hit?.shadowRoot) {
        const inner: Element | null = hit.shadowRoot.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (inner === null || inner === hit) break;
        hit = inner;
    }
    return hit !== null && (element.contains(hit) || hit.closest("label")?.control === element);
}
