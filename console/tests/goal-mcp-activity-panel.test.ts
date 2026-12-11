import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { GoalMcpActivityPanel } from "../src/features/usage/GoalMcpActivityPanel.ts";

test("goal MCP activity renders source-observed counts, including measured zeroes", () => {
    const markup = renderToStaticMarkup(
        React.createElement(GoalMcpActivityPanel, {
            evidence: {
                status: "observed",
                partial: false,
                calls: 7,
                diagnosticCalls: 2,
                operationCalls: 4,
                unclassifiedCalls: 1,
                errors: 1
            }
        })
    );

    assert.match(markup, /Goal MCP calls/u);
    assert.match(markup, /Total invocations/u);
    assert.match(markup, /Operations/u);
    assert.match(markup, /Diagnostics/u);
    assert.match(markup, /Unclassified/u);
    assert.match(markup, /Errors/u);
    assert.match(markup, /Some retained goal spans predate/u);
    assert.match(markup, /do not establish that a goal transition committed/u);
});

test("partial goal MCP activity labels counts as lower bounds", () => {
    const markup = renderToStaticMarkup(
        React.createElement(GoalMcpActivityPanel, {
            evidence: {
                status: "observed",
                partial: true,
                calls: 4,
                diagnosticCalls: 1,
                operationCalls: 2,
                unclassifiedCalls: 1,
                errors: 0
            }
        })
    );

    assert.match(markup, /At least 4/u);
    assert.match(markup, /At least 1/u);
    assert.match(markup, /partial aggregate evidence/u);
});

test("unavailable goal MCP activity stays distinct from an observed zero", () => {
    const markup = renderToStaticMarkup(
        React.createElement(GoalMcpActivityPanel, {
            evidence: null,
            unavailableMessage: "OpenLIT could not read the goal MCP call summary."
        })
    );

    assert.match(markup, /OpenLIT could not read the goal MCP call summary/u);
    assert.doesNotMatch(markup, /Total invocations/u);
});
