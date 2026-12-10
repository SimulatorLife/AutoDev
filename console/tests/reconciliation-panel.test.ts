import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ReconciliationPanel } from "../src/components/status/ConvergenceBadge.ts";

function status(overrides: Record<string, unknown>) {
    return {
        convergence: "converged",
        desiredGeneration: "gen-a",
        observedGeneration: "gen-a",
        lastApplyAt: "2026-12-09T10:00:00.000Z",
        lastObservationAt: "2026-12-09T11:00:00.000Z",
        lastError: null,
        explanation: "Desired and observed agree.",
        ...overrides
    } as never;
}

function lastErrorCell(markup: string): string | undefined {
    const cell = /data-field="last-error"[^>]*>(.*?)<\/dd>/u.exec(markup)?.[1];
    // The unobserved placeholder is a muted dash whose meaning is its title.
    return cell?.includes('data-not-observed="true"') ? "Not observed" : cell;
}

test("a reconciliation observation that recorded no error reads as None, not Not observed", () => {
    const observed = renderToStaticMarkup(React.createElement(ReconciliationPanel, { status: status({}), history: [] }));
    assert.equal(lastErrorCell(observed), "None");

    // Without any observation, whether an error occurred is unknown.
    const unobserved = renderToStaticMarkup(
        React.createElement(ReconciliationPanel, { status: status({ lastObservationAt: null, observedGeneration: null }), history: [] })
    );
    assert.equal(lastErrorCell(unobserved), "Not observed");

    const failed = renderToStaticMarkup(React.createElement(ReconciliationPanel, { status: status({ lastError: "write refused" }), history: [] }));
    assert.equal(lastErrorCell(failed), "write refused");
});
