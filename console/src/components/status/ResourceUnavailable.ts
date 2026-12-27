/**
The failure shell for a read that did not answer.

Every Console surface that could not read its source renders this panel: a
title, the machine code, the reason, and what to do about it. It is shared by
server pages and by client islands that learn about a failure after the page
has rendered -- the Usage dashboard's browser-side telemetry read -- so it
imports nothing server-only.
*/

import React from "react";

import { DETAIL_PANEL_SHAPE } from "../layout/Panel.ts";
import { CopyTextButton } from "../ui/CopyTextButton.ts";
import { MUTED_META_CLASS } from "../ui/text-classes.ts";
import { ERROR_TONE_CLASS } from "../ui/tones.ts";
import { ReadRetryAction } from "./ReadRetryAction.ts";

export interface UnavailableProperties {
    readonly title: string;
    readonly code: string;
    readonly message: string;
    readonly hint?: string;
    /**
  Whether the shared action refreshes this route or a caller-owned read action
  is already available nearby.
  */
    readonly retry?: "route" | "none" | undefined;
}

/**
The machine code a read abandoned at the Console's own deadline carries.

The Control API answers this code when the service held the connection open
and did not answer in time -- it is reachable, and slow.
*/
const CONTROL_API_TIMEOUT_CODE = "autodev_control_api_timeout";

/**
What to do when the service answered too slowly.

The default advice -- configure the server-side integration -- is right for
a missing credential and wrong for a slow query, and it sends the operator
to reconfigure a credential that is working. Measured against a Control API
fixture that accepted the request and never answered, the page settled on
"unreachable" and told the operator to fix an integration that was fine.

`/evaluations` already draws this distinction for itself. The code is the
same on every route, so the shell can carry it once instead of each of the
twenty routes that read the Control API having to remember it.
*/
const CONTROL_API_TIMEOUT_HINT =
    "The Control API accepted the read and did not answer before the Console gave up. Check whether the query is slow against the telemetry store.";

/**
The codes that mean the service, or its credential, is not there at all.

These are the failures the shell's own advice is true of: there is nothing
listening, or nothing is allowed to listen, so the operator has to configure
the integration before the read can answer.

Every other failure got that advice too, and it was wrong for them: a
declaration the Runtime could not apply, a catalogue nobody read, a response
the Console could not parse. The service answered in all three, and telling
the operator to configure an integration that is already configured sends
them to repair the wrong thing.
*/
const SERVICE_ABSENT_CODES: ReadonlySet<string> = new Set([
    "autodev_unreachable",
    "autodev_control_api_disabled",
    "autodev_usage_credentials_disabled",
    "autodev_openlit_usage_unauthorized"
]);

/**
Configuration failures need their corrective hint; retrying the same read
cannot provide a missing or refused credential.
*/
const CONFIGURATION_FAILURE_CODES: ReadonlySet<string> = new Set([
    "autodev_control_api_disabled",
    "autodev_usage_credentials_disabled",
    "autodev_openlit_usage_unauthorized"
]);

/**
What to do when the service answered, but not with anything usable.

The reason above is the service's own, and it is the thing to act on: a
declaration that could not be applied names what is wrong with the
declaration, and a catalogue nobody read says that the read has to answer
first. This says so rather than inventing a cause the shell does not know.
*/
const READ_DID_NOT_COMPLETE_HINT = "The Console could not complete this read. The reason above is what to act on.";

/**
Trailing sentence punctuation, which a heading may omit and a message may not.
*/
const TRAILING_PUNCTUATION = /[.!?:;]+$/;

/**
Normalised for the comparison below: case-folded, trimmed, and stripped of
trailing punctuation.
*/
function normaliseClaim(value: string): string {
    return value.trim().toLowerCase().replace(TRAILING_PUNCTUATION, "");
}

/**
Whether the message says what the heading already said.

The heading and the message are authored independently -- the title by the
route that caught the failure, the message by the Runtime that raised it --
so they can land on the same sentence. `/memory` does: both read "Memory
storage is not configured", and the panel printed it twice, once as an `h2`
and once as the paragraph under it.

`/evaluations` shows the panel working as intended, with a heading and a
message that say different things, so this is not the shell always
duplicating -- it is two writers agreeing by coincidence, which no reviewer
sees in the markup because neither string is wrong on its own.

Compared case-insensitively and ignoring trailing punctuation, since a title
written without a full stop and a sentence written with one are the same
claim. The hint is left alone: it is the part that says what to do, and it is
the part most worth keeping even when it restates.
*/
function doesRepeatTitle(title: string, message: string): boolean {
    return normaliseClaim(title) === normaliseClaim(message);
}

/**
Give a machine token line-break opportunities at its own separators.

`overflow-wrap: break-word` cannot do this on its own: CSS has no break
opportunity at `_`, so a snake_case code is one unbreakable word and the
browser has to cut it somewhere arbitrary. `break-all` made that arbitrary
cut permanent instead of a last resort, and the failure shell then rendered
`autodev_control_api_invalid_perm` + `issions_response` — two strings that
are not the code, and neither of which matches a line in a log.

A `<wbr>` after each separator makes those positions real break
opportunities, so the token wraps only between its own groups and each line
is a true prefix of the value. It renders no characters, so the element's
text is still exactly `code`.
*/
/**
Keeps each separator with the group it ends, so a break lands after it.
*/
const AFTER_UNDERSCORE = /(?<=_)/u;

function breakableToken(value: string): React.ReactNode[] {
    return value.split(AFTER_UNDERSCORE).map((part, index) => React.createElement(React.Fragment, { key: index }, part, React.createElement("wbr")));
}

export function ResourceUnavailable({ title, code, message, hint, retry = "route" }: UnavailableProperties): React.JSX.Element {
    const codeBadge = React.createElement(
        "span",
        {
            // An error code is an unbroken machine token that is routinely longer
            // than a narrow card. It is deliberately not the shared tag shape: that
            // shape sets `whitespace-nowrap`, and a later `whitespace-normal` in
            // the class attribute does not override it — Tailwind resolves two
            // utilities on the same property by stylesheet order. The surrounding
            // row wraps, so a long code never pushes the card or the document
            // sideways.
            //
            // `break-words` is the last resort, not the plan: it only cuts a group
            // that cannot fit a line even on its own. The break opportunities that
            // do the real work are the `<wbr>` elements inside.
            className: `max-w-full break-words rounded border px-2 py-0.5 font-mono text-xs ${ERROR_TONE_CLASS}`
        },
        breakableToken(code)
    );
    const errorCode = React.createElement(
        "span",
        { className: "inline-flex max-w-full flex-wrap items-center gap-2" },
        codeBadge,
        React.createElement(CopyTextButton, { value: code, label: "error code" })
    );
    return React.createElement(
        "div",
        {
            // The failure shell starts from the panel *shape*, not the finished panel, so
            // the severity tint is not competing with the default `bg-surface`.
            className: `${DETAIL_PANEL_SHAPE} flex flex-col gap-3 border-error/60 bg-error/10`,
            role: "alert",
            "data-status": "unavailable",
            "data-error-code": code
        },
        React.createElement(
            "div",
            // An error code is an unbroken machine token that is routinely longer than
            // a narrow card. The row wraps and the code may break anywhere, so a long
            // code never pushes the card (or the document) sideways.
            {
                className: "flex flex-wrap items-center justify-between gap-x-3 gap-y-1"
            },
            React.createElement(
                "h2",
                {
                    className: "min-w-0 text-base font-semibold text-error tracking-tight"
                },
                title
            ),
            errorCode
        ),
        React.createElement("p", { className: "text-sm text-fg-secondary leading-relaxed" }, doesRepeatTitle(title, message) ? null : message),
        React.createElement(
            "p",
            { className: MUTED_META_CLASS },
            hint ??
                (code === CONTROL_API_TIMEOUT_CODE
                    ? CONTROL_API_TIMEOUT_HINT
                    : SERVICE_ABSENT_CODES.has(code)
                      ? "Configure the required server-side integration and restart the Console."
                      : READ_DID_NOT_COMPLETE_HINT)
        ),
        retry === "route" && !CONFIGURATION_FAILURE_CODES.has(code) ? React.createElement(ReadRetryAction) : null
    );
}
