import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import type { EvaluationResult, UsageTraceDetail, UsageTraceSpan } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { StaleReadingNotice } from "../src/components/live-poll/StaleReadingNotice.ts";
import { InlineDisplayToggle } from "../src/components/ui/InlineDisplayToggle.ts";
import { instantLabel, isReadableInstant, localInstantText, relativeInstantText } from "../src/components/ui/instant.ts";
import { InstantDisplay } from "../src/components/ui/InstantDisplay.ts";
import { measureRepresentations } from "../src/components/ui/measure.ts";
import { EvaluationsView } from "../src/features/evaluations/EvaluationsView.ts";
import { UsageView } from "../src/features/usage/UsageView.ts";

const SPAN_ID = "0123456789abcdef";
const TRACE_ID = "0123456789abcdef0123456789abcdef";
const TIMESTAMP = "2026-10-07T12:00:00.000Z";
const AT = Date.parse(TIMESTAMP);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function traceDetail(): UsageTraceDetail {
    return {
        schema: "autodev-openlit-trace-detail-v1",
        traceId: TRACE_ID,
        selectedSpanId: SPAN_ID,
        partial: false,
        spans: [
            {
                spanId: SPAN_ID,
                parentSpanId: null,
                spanName: "autodev.logical_request",
                serviceName: "autodev-router",
                timestamp: TIMESTAMP,
                durationNs: 940_000_000,
                statusCode: "OK"
            }
        ] satisfies readonly UsageTraceSpan[]
    };
}

const evaluation: EvaluationResult = {
    id: "run-1",
    spanId: SPAN_ID,
    agentRole: "orchestrator",
    promptName: "review",
    model: "gpt-6-luna",
    metrics: [],
    passed: null,
    timestamp: TIMESTAMP
};

test("relative time reads how far a moment is from now, truncated, in both directions", () => {
    assert.equal(relativeInstantText(TIMESTAMP, AT + 3 * HOUR), "3 hours ago");
    // Fifty-nine minutes ago has not yet been an hour ago.
    assert.equal(relativeInstantText(TIMESTAMP, AT + 59 * MINUTE), "59 minutes ago");
    assert.equal(relativeInstantText(TIMESTAMP, AT + 1 * MINUTE), "1 minute ago");
    assert.equal(relativeInstantText(TIMESTAMP, AT + 2 * DAY), "2 days ago");
    assert.equal(relativeInstantText(TIMESTAMP, AT + 400 * DAY), "1 year ago");
    // A moment that is now has just passed; a quota reset is still ahead.
    assert.equal(relativeInstantText(TIMESTAMP, AT), "0 seconds ago");
    assert.equal(relativeInstantText(TIMESTAMP, AT - 20 * MINUTE), "in 20 minutes");
    // A value that is not an instant is shown whole.
    assert.equal(relativeInstantText("when the runtime said so", AT), "when the runtime said so");
});

test("local time is the full date and time in the operator's zone, never a fixed one", () => {
    assert.equal(localInstantText(TIMESTAMP, "America/New_York"), "Oct 7, 2026, 8:00 AM");
    assert.equal(localInstantText(TIMESTAMP, "Asia/Tokyo"), "Oct 7, 2026, 9:00 PM");
    assert.equal(localInstantText("when the runtime said so", "UTC"), "when the runtime said so");
});

test("the storage form names its zone and leaves a non-instant whole", () => {
    // The pre-hydration text: the server has neither the operator's clock nor
    // their zone, so it writes the instant in the form it is stored in.
    assert.equal(instantLabel(TIMESTAMP), "2026-10-07 12:00:00 UTC");
    assert.equal(instantLabel("2026-10-07"), "2026-10-07");
    assert.equal(instantLabel("2026-10-07T12:00:00+02:00"), "2026-10-07 12:00:00 +02:00");
    assert.equal(instantLabel("when the runtime said so"), "when the runtime said so");
    assert.equal(instantLabel(undefined), "");
    assert.equal(isReadableInstant(TIMESTAMP), true);
    assert.equal(isReadableInstant("2026-10-07 12:00:00"), true);
    assert.equal(isReadableInstant("when the runtime said so"), false);
    assert.equal(isReadableInstant(undefined), false);
});

test("InstantDisplay server-renders the machine value and its storage form, never a server-zone local time", () => {
    const markup = renderToStaticMarkup(React.createElement(InstantDisplay, { value: TIMESTAMP, label: "Started" }));
    assert.equal(markup, `<time dateTime="${TIMESTAMP}">2026-10-07 12:00:00 UTC</time>`);
    // A value that is not an instant claims no \`dateTime\`.
    assert.equal(
        renderToStaticMarkup(React.createElement(InstantDisplay, { value: "when the runtime said so" })),
        "<time>when the runtime said so</time>"
    );
    // A moment the source did not record is not observed, not an empty cell.
    const EN_DASH = "\u{2013}";
    for (const value of [null, undefined, ""]) {
        assert.equal(
            renderToStaticMarkup(React.createElement(InstantDisplay, { value })),
            `<span><span class="text-fg-muted" title="Unknown" data-not-observed="true"><span aria-hidden="true">${EN_DASH}</span><span class="sr-only">Unknown</span></span></span>`
        );
    }
    // A calendar date names a day, not a moment, so it never becomes a relative
    // or local time (which, west of UTC, would read as the previous day).
    assert.equal(renderToStaticMarkup(React.createElement(InstantDisplay, { value: "2026-10-07" })), '<time dateTime="2026-10-07">2026-10-07</time>');
});

test("a stale reading says when it was last updated through the shared display", () => {
    const markup = renderToStaticMarkup(
        React.createElement(StaleReadingNotice, { subject: "Live counts are stale", message: "No answer.", observedAt: TIMESTAMP })
    );
    assert.ok(markup.includes(`Live counts are stale: No answer. Last updated <time dateTime="${TIMESTAMP}">2026-10-07 12:00:00 UTC</time>.`));
});

test("the inline display toggle exposes the next representation on its labelled native button", () => {
    const markup = renderToStaticMarkup(
        React.createElement(InlineDisplayToggle, {
            label: "Started",
            dataAttribute: "instant",
            representations: [
                { id: "relative", text: "3 hours ago", name: "relative time" },
                {
                    id: "local",
                    text: "Oct 7, 2026, 8:00 AM",
                    name: "local date and time"
                }
            ]
        })
    );
    assert.match(markup, /^<button type="button"/u);
    assert.match(markup, /underline decoration-dotted/u);
    assert.match(markup, /cursor-pointer/u);
    assert.match(markup, /data-inline-display-toggle="instant"/u);
    assert.match(markup, /data-representation="relative"/u);
    assert.match(markup, /aria-label="Started: 3 hours ago. Activate to show local date and time."/u);
    assert.match(markup, />3 hours ago<\/button>$/u);

    // One representation changes nothing when activated, so it is not a control.
    const single = renderToStaticMarkup(
        React.createElement(InlineDisplayToggle, {
            label: "Size",
            representations: [{ id: "bytes", text: "12 bytes", name: "bytes" }]
        })
    );
    assert.doesNotMatch(single, /<button/u);
    assert.match(single, />12 bytes<\/span>$/u);
});

test("a size presents the measurements its source took, and an unmeasured unit says so", () => {
    assert.deepEqual(
        measureRepresentations([
            { id: "bytes", value: 1200 },
            { id: "bytes", value: 1 },
            { id: "characters", value: 1 },
            { id: "tokens", value: 0 },
            { id: "tokens", value: null }
        ]),
        [
            { id: "bytes", text: "1,200 bytes", name: "bytes" },
            { id: "bytes", text: "1 byte", name: "bytes" },
            { id: "characters", text: "1 character", name: "characters" },
            { id: "tokens", text: "0 tokens", name: "tokens" },
            { id: "tokens", text: "Unknown (tokens)", name: "tokens" }
        ]
    );
    assert.deepEqual(
        measureRepresentations([
            { id: "bytes", value: 1200 },
            { id: "characters", value: 1188 }
        ]),
        [
            { id: "bytes", text: "1,200 bytes", name: "bytes" },
            { id: "characters", text: "1,188 characters", name: "characters" }
        ]
    );
});

test("the same instant reads the same on the Usage trace and the Evaluations trace", () => {
    // Both panels read the same source value through the same component, so the
    // same moment cannot read two ways on two screens.
    const detail = traceDetail();
    const usage = renderToStaticMarkup(
        React.createElement(UsageView, {
            selection: { range: "24H", values: {} },
            traceLookup: { kind: "observed", detail }
        })
    );
    const evaluations = renderToStaticMarkup(
        React.createElement(EvaluationsView, {
            evaluations: [evaluation],
            filters: {
                outcome: "all",
                role: "",
                model: "",
                prompt: "",
                from: "",
                until: ""
            },
            filterOptions: { roles: [], models: [], prompts: [] },
            selection: evaluation.id,
            spanId: SPAN_ID,
            traceLookup: { kind: "observed", detail }
        })
    );
    const rendered = `<time dateTime="${TIMESTAMP}">2026-10-07 12:00:00 UTC</time>`;
    for (const markup of [usage, evaluations]) {
        assert.ok(markup.includes(rendered), "the instant renders through InstantDisplay");
    }
});

test("the scanner finds an instant shown raw and passes one shown through the toggle", () => {
    for (const raw of [
        "`Draining since ${changedAt}`;",
        "`Revoked ${String(grant.revokedAt)} by ${String(grant.revokedBy)}`",
        "value: `${grant.approvedAt} by ${grant.approvedBy}`",
        'items.push(React.createElement(DetailValue, { label: "Built at" }, status.builtAt));',
        "`Runtime is holding this route until ${cooldown.until}.`",
        "`${status.failure.message} (${status.failure.at})`",
        'import { localInstantText } from "../../components/ui/instant.ts";'
    ]) {
        assert.equal(isInstantOffence(raw), true, raw);
    }
    for (const shared of [
        "React.createElement(InstantDisplay, { value: status.builtAt }),",
        "title = `Observed ${instantLabel(view.observedAt)}.`;",
        'import { instantLabel } from "../../components/ui/instant.ts";',
        "key: `${checkpoint.revision}:${checkpoint.recordedAt}`,",
        "keyExtractor: (event) => `${event.at}:${event.requestId}`,"
    ]) {
        assert.equal(isInstantOffence(shared), false, shared);
    }
});

/**
The lines in one file that format an instant themselves.
*/
function instantOffencesInFile(file: string, relative: string): string[] {
    const source = readFileSync(file, "utf8");
    const offenders: string[] = [];
    for (const [index, line] of source.split("\n").entries()) {
        const trimmed = line.trim();
        // A comment quoting the old spelling is documentation of the rule.
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
        if (isInstantOffence(trimmed)) offenders.push(`${relative}:${index + 1} ${trimmed}`);
    }
    return offenders;
}

/**
Whether the line formats an instant itself instead of rendering it through
the shared instant display.
*/
function isInstantOffence(trimmed: string): boolean {
    return (
        trimmed.includes("toLocaleDateString(") ||
        trimmed.includes("toLocaleTimeString(") ||
        trimmed.includes("Intl.DateTimeFormat(") ||
        trimmed.includes("Intl.RelativeTimeFormat(") ||
        /new Date\([^)]*\)\.toLocaleString\(/u.test(trimmed) ||
        /function (?:format|split|instant)\w*(?:Instant|Timestamp)\w*\s*\(/u.test(trimmed) ||
        // Hover text cannot hold a control, so it may take the storage form and no other.
        (/from "[./]*(?:components\/ui\/)?instant\.ts"/u.test(trimmed) && !trimmed.startsWith("import { instantLabel } from")) ||
        // A source value written into a sentence, or passed as an element's text, is shown raw.
        /[\s`(]\$\{(?:String\()?[\w.?]+(?:At|Until|\.at|\.since|ooldown\.until)\)?\}(?!:\$)/u.test(trimmed) ||
        (trimmed.includes("createElement(") && /, [\w.?]+(?:At|Until|\.at|\.since|ooldown\.until)\)+[,;]?$/u.test(trimmed))
    );
}

test("an instant has one owner, so no view can spell one of its own", () => {
    // A view that formats an instant itself is how the Console came to answer
    // "when did this happen" in seven spellings. Every timestamp renders through
    // InstantDisplay, which alone reads the formatting owner, instant.ts.
    //
    // The rule is about instants, not about numbers. \`toLocaleString()\` on a
    // count is a thousands separator and stays; on a Date it is a rendering of a
    // moment in the server's own zone.
    const consoleRoot = join(import.meta.dirname, "..");
    const ui = join(consoleRoot, "src", "components", "ui");
    const owners = new Set([join(ui, "instant.ts"), join(ui, "InstantDisplay.ts")]);
    const offenders: string[] = [];
    for (const directory of ["src", "app"]) {
        const relativePaths = readdirSync(join(consoleRoot, directory), {
            recursive: true
        });
        for (const relative of relativePaths) {
            const file = join(consoleRoot, directory, relative.toString());
            if (!file.endsWith(".ts") && !file.endsWith(".tsx")) continue;
            if (!statSync(file).isFile() || owners.has(file)) continue;
            offenders.push(...instantOffencesInFile(file, relative.toString()));
        }
    }
    assert.deepEqual(
        offenders,
        [],
        `Render an instant through components/ui/InstantDisplay.ts, not a formatter of its own: ${offenders.join(" | ")}`
    );
});
