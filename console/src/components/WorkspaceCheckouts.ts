import React from "react";

import {
    type ObservedProjectCatalog,
    type ObservedProjectContextMatch,
    resolveObservedProjectContext,
    workspaceDisplayLabel
} from "../lib/observed-project-context.ts";
import { SECTION_HEADING_CLASS } from "./layout/Heading.ts";
import { LIST_PANEL_CLASS } from "./layout/Panel.ts";
import { MUTED_BODY_CLASS, MUTED_META_CLASS } from "./ui/text-classes.ts";

const HEADING = "Workspace checkouts";

/**
Why no checkout is shown. A list that could not be read, a list with nothing
in it, and a record that names no known workspace are different facts.
*/
const NO_CHECKOUT_MESSAGES = {
    "available-empty": "No workspaces have been found on this computer yet.",
    invalid: "The list of workspaces on this computer contains invalid data.",
    unavailable: "The list of workspaces on this computer is unavailable.",
    unmatched: "This record does not match a workspace on this computer.",
    unobserved: "The workspace is unknown."
} as const;

export interface WorkspaceCheckoutsProperties {
    readonly catalog: ObservedProjectCatalog;
    /**
    The physical ID, checkout ID or path the record carries. Nothing means
    the record named no workspace.
    */
    readonly identityValue: string | null | undefined;
}

function workspaceMatch({ project, checkouts }: ObservedProjectContextMatch): React.JSX.Element {
    return React.createElement(
        "div",
        { key: project.projectId, className: "min-w-0", "data-observed-project": project.projectId },
        React.createElement("p", { className: "text-sm font-medium" }, workspaceDisplayLabel(project)),
        React.createElement(
            "ul",
            { className: "mt-1 flex flex-col gap-1" },
            ...checkouts.map((checkout) =>
                React.createElement(
                    "li",
                    { key: checkout.checkoutId, className: `min-w-0 ${MUTED_META_CLASS}`, "data-observed-checkout": checkout.checkoutId },
                    React.createElement("code", { className: "break-all" }, checkout.checkoutRoot),
                    " · ",
                    checkout.branch ?? (checkout.identityKind === "git" ? "Detached" : "No branch")
                )
            )
        )
    );
}

/**
Where on this computer the workspace of one session or goal lives.
*/
export function WorkspaceCheckouts({ catalog, identityValue }: WorkspaceCheckoutsProperties): React.JSX.Element {
    const { catalogState, identityState, matches } = resolveObservedProjectContext(catalog, identityValue);
    const state = catalogState === "available" ? identityState : catalogState;
    return React.createElement(
        "section",
        { className: LIST_PANEL_CLASS, "aria-label": HEADING, "data-section": "workspace-checkouts" },
        React.createElement("h3", { className: SECTION_HEADING_CLASS }, HEADING),
        state === "matched"
            ? React.createElement("div", { className: "flex flex-col gap-3", "data-observed-project-state": state }, ...matches.map(workspaceMatch))
            : React.createElement(
                  "p",
                  { className: MUTED_BODY_CLASS, role: "status", "data-observed-project-state": state },
                  NO_CHECKOUT_MESSAGES[state]
              )
    );
}
