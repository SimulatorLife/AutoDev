import type { HookAction } from "@simulatorlife/autodev-core";
import React from "react";

import { CodeBlock } from "../../components/code/CodeBlock.ts";
import { MONO_META_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";

/**
What several handlers of one event do. Codex starts every matching handler
together, so the order they are listed in is where they were written, not a
sequence they run in.
*/
export const CONCURRENT_HANDLERS_NOTE = "Every handler that matches starts at the same time; the order below is the order they are declared in.";

function handler(action: HookAction, index: number, commandLabel: string): React.JSX.Element {
    const matcher =
        action.matcher === undefined
            ? React.createElement("span", null, "Always runs")
            : React.createElement(
                  React.Fragment,
                  null,
                  React.createElement("span", null, "Runs when it matches "),
                  React.createElement("code", { className: `wrap-anywhere ${MONO_META_CLASS}` }, action.matcher)
              );
    return React.createElement(
        "li",
        { key: index, className: "flex min-w-0 flex-col gap-1.5" },
        action.statusMessage === undefined
            ? React.createElement("p", { className: MUTED_META_CLASS }, "No status message")
            : React.createElement("p", { className: "text-sm text-fg" }, action.statusMessage),
        React.createElement("p", { className: MUTED_META_CLASS }, matcher),
        React.createElement(CodeBlock, { content: action.command, ariaLabel: commandLabel, height: "auto" })
    );
}

/**
The handlers of one event, as declared or as applied: what each announces,
when it runs, and its exact command.
*/
export function HookActionsView({
    actions,
    label = "Declared hook actions",
    commandLabel = "Hook command"
}: {
    readonly actions: readonly HookAction[];
    readonly label?: string;
    readonly commandLabel?: string;
}): React.JSX.Element {
    if (actions.length === 0) {
        return React.createElement("p", { className: MUTED_META_CLASS }, "No hook actions configured.");
    }
    const list = React.createElement(
        "ol",
        { className: "flex flex-col gap-4", "aria-label": label },
        actions.map((action, index) => handler(action, index, commandLabel))
    );
    if (actions.length === 1) return list;
    return React.createElement(
        "div",
        { className: "flex flex-col gap-3" },
        React.createElement("p", { className: MUTED_META_CLASS }, CONCURRENT_HANDLERS_NOTE),
        list
    );
}
