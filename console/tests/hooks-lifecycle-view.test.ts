import assert from "node:assert/strict";
import test from "node:test";

import type { ControlApiHooksAppliedResponse, HookAction, HookDefinition } from "@simulatorlife/autodev-core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { hookEventEntries } from "../src/features/hooks/hook-events.ts";
import { HooksView } from "../src/features/hooks/HooksView.ts";

const guard: HookAction = { type: "command", command: "echo guard", matcher: "Bash", statusMessage: "Checking the command" };
const record: HookAction = { type: "command", command: "echo record" };
const HOOKS: readonly HookDefinition[] = [
    { event: "sessionEnd", origin: "target", actions: [record] },
    { event: "preToolUse", origin: "shared", actions: [guard, record] }
];

const asRun = (action: HookAction): HookAction => ({ ...action, command: `${action.command} --client=codex` });

function appliedHooks(
    events: ControlApiHooksAppliedResponse["events"],
    isAvailable = true,
    declaredEvents: ControlApiHooksAppliedResponse["declaredEvents"] = HOOKS
): ControlApiHooksAppliedResponse {
    return {
        schema: "autodev-control-hooks-applied-v1",
        source: "/codex/hooks.json",
        declarationSource: ".rulesync/hooks.jsonc",
        target: "codexcli",
        available: isAvailable,
        declaredEvents,
        events,
        reconciliation: {
            status: {
                convergence: "pending",
                desiredGeneration: null,
                observedGeneration: null,
                lastApplyAt: null,
                lastObservationAt: null,
                lastError: null,
                explanation: "Not applied yet."
            },
            history: []
        }
    };
}

function comparisons(applied: ControlApiHooksAppliedResponse | null): Record<string, string> {
    return Object.fromEntries(hookEventEntries(HOOKS, applied, true).map(({ event, comparison }) => [event, comparison]));
}

function render(applied: ControlApiHooksAppliedResponse | null, hooks = HOOKS, sourceValidity: boolean | null = true): string {
    return renderToStaticMarkup(
        React.createElement(HooksView, { hooks, sourceValidity, validationIssues: [], revision: null, sourceText: null, applied })
    );
}

test("events are listed once each, in the order a session reaches them", () => {
    const applied = appliedHooks([
        { event: "stop", actions: [record] },
        { event: "preToolUse", actions: [guard] }
    ]);
    assert.deepEqual(comparisons(applied), { preToolUse: "different", stop: "undeclared", sessionEnd: "missing" });
    assert.deepEqual(Object.keys(comparisons(applied)), ["preToolUse", "stop", "sessionEnd"]);
});

test("a regrouped projection is not a difference, and an unread side is not compared", () => {
    const events: ControlApiHooksAppliedResponse["events"] = [
        { event: "preToolUse", actions: [record, guard] },
        { event: "sessionEnd", actions: [record] }
    ];
    assert.deepEqual(comparisons(appliedHooks(events)), { preToolUse: "same", sessionEnd: "same" });
    assert.deepEqual(comparisons(appliedHooks([], false)), { preToolUse: "unknown", sessionEnd: "unknown" });
    assert.deepEqual(comparisons(null), { preToolUse: "unknown", sessionEnd: "unknown" });
});

test("a command the target runs with its own argument is not a difference", () => {
    const declared = HOOKS.map((hook) => ({ ...hook, actions: hook.actions.map((action) => asRun(action)) }));
    const events = declared.map(({ event, actions }) => ({ event, actions }));
    assert.deepEqual(comparisons(appliedHooks(events, true, declared)), { preToolUse: "same", sessionEnd: "same" });
    const [first, ...rest] = events;
    assert.ok(first);
    const changed = [{ ...first, actions: [asRun(guard)] }, ...rest];
    assert.deepEqual(comparisons(appliedHooks(changed, true, declared)), { preToolUse: "same", sessionEnd: "different" });
});

test("several handlers are not presented as a sequence", () => {
    const markup = render(null);
    assert.match(markup, /Before a tool runs/u);
    assert.match(markup, /starts at the same time/u);
    assert.match(markup, /Checking the command/u);
    assert.match(markup, /Always runs/u);
    assert.doesNotMatch(render(null, [{ event: "stop", origin: "shared", actions: [record] }]), /starts at the same time/u);
});

test("applied handlers appear only where they differ from the declaration", () => {
    const markup = render(
        appliedHooks([
            { event: "preToolUse", actions: [guard] },
            { event: "sessionEnd", actions: [record] }
        ])
    );
    assert.match(markup, /Applied version differs/u);
    assert.match(markup, /data-hook-applied-event="preToolUse"/u);
    assert.doesNotMatch(markup, /data-hook-applied-event="sessionEnd"/u);
});

test("an invalid source still shows what is applied, without calling it undeclared", () => {
    const markup = render(appliedHooks([{ event: "stop", actions: [record] }]), [], false);
    assert.match(markup, /data-hook-state="invalid"/u);
    assert.match(markup, /data-hook-applied-event="stop"/u);
    assert.doesNotMatch(markup, /no longer declared|data-hook-event-link/u);
    assert.match(render(appliedHooks([{ event: "stop", actions: [record] }]), []), /Applied but no longer declared/u);
});
