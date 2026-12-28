import React from "react";

import { type ObservedProjectCatalog, type ObservedProjectContextMatch, resolveObservedProjectContext } from "../lib/observed-project-context.ts";
import { SECTION_HEADING_CLASS } from "./layout/Heading.ts";
import { LIST_PANEL_CLASS } from "./layout/Panel.ts";
import { MUTED_BODY_CLASS, MUTED_META_CLASS } from "./ui/text-classes.ts";

export interface ObservedProjectCheckoutContextProperties {
    readonly catalog: ObservedProjectCatalog;
    readonly identityValue?: string | null | undefined;
    readonly heading?: string | undefined;
    readonly description?: string | undefined;
    readonly headingLevel?: 2 | 3 | undefined;
}

function observedProjectMatch(match: ObservedProjectContextMatch): React.JSX.Element {
    return React.createElement(
        "section",
        {
            key: match.project.projectId,
            className: "rounded border border-border p-3",
            "data-observed-project": match.project.projectId
        },
        React.createElement("h3", { className: "text-sm font-medium" }, match.project.projectId),
        match.checkouts.length === 0
            ? React.createElement("p", { className: MUTED_META_CLASS }, "No checkout was reported for this project.")
            : React.createElement(
                  "ul",
                  { className: "mt-2 flex flex-col gap-2" },
                  ...match.checkouts.map((checkout) =>
                      React.createElement(
                          "li",
                          {
                              key: checkout.checkoutId,
                              className: "min-w-0",
                              "data-observed-checkout": checkout.checkoutId
                          },
                          React.createElement(
                              "span",
                              { className: `flex flex-wrap items-center gap-x-2 ${MUTED_META_CLASS}` },
                              React.createElement("span", null, "Checkout"),
                              React.createElement("code", { className: "break-all text-xs text-fg" }, checkout.checkoutId)
                          ),
                          React.createElement("code", { className: "mt-1 block break-all text-xs" }, checkout.checkoutRoot),
                          React.createElement(
                              "span",
                              { className: `ml-2 ${MUTED_META_CLASS}` },
                              checkout.identityKind === "git" ? "Git" : "Directory",
                              " · ",
                              checkout.branch ?? (checkout.identityKind === "git" ? "Detached" : "No branch")
                          )
                      )
                  )
              )
    );
}

export function ObservedProjectCheckoutContext({
    catalog,
    identityValue,
    heading = "Observed projects and checkouts",
    description = "Read-only physical project and checkout observations.",
    headingLevel = 2
}: ObservedProjectCheckoutContextProperties): React.JSX.Element {
    const resolution = resolveObservedProjectContext(catalog, identityValue);
    const headingElement = headingLevel === 2 ? "h2" : "h3";
    let body: React.ReactNode;

    switch (resolution.catalogState) {
        case "invalid": {
            body = React.createElement(
                "p",
                { className: MUTED_BODY_CLASS, role: "status", "data-observed-project-state": "invalid" },
                "The observed project catalogue is invalid."
            );
            break;
        }
        case "unavailable": {
            body = React.createElement(
                "p",
                { className: MUTED_BODY_CLASS, role: "status", "data-observed-project-state": "unavailable" },
                "The observed project catalogue is unavailable."
            );
            break;
        }
        case "available-empty": {
            body = React.createElement(
                "p",
                { className: MUTED_BODY_CLASS, role: "status", "data-observed-project-state": "available-empty" },
                "No projects have been observed on this machine yet."
            );
            break;
        }
        case "available": {
            if (resolution.identityState === "unobserved") {
                body = React.createElement(
                    "p",
                    { className: MUTED_BODY_CLASS, role: "status", "data-observed-project-state": "unobserved" },
                    "The current project identity was not observed."
                );
            } else if (resolution.identityState === "unmatched") {
                body = React.createElement(
                    "p",
                    { className: MUTED_BODY_CLASS, role: "status", "data-observed-project-state": "unmatched" },
                    "No exact project ID, checkout ID, or checkout root matches ",
                    React.createElement("code", null, identityValue),
                    "."
                );
            } else if (resolution.matches.length === 0) {
                body = React.createElement(
                    "p",
                    { className: MUTED_BODY_CLASS, role: "status", "data-observed-project-state": "available-empty" },
                    "No projects have been observed on this machine yet."
                );
            } else {
                body = React.createElement(
                    "div",
                    {
                        className: "mt-3 flex flex-col gap-3",
                        "data-observed-project-state": resolution.identityState === "matched" ? "matched" : "available"
                    },
                    ...resolution.matches.map(observedProjectMatch)
                );
            }
            break;
        }
    }

    return React.createElement(
        "section",
        {
            className: LIST_PANEL_CLASS,
            "aria-label": heading,
            "data-section": "observed-project-context"
        },
        React.createElement(headingElement, { className: SECTION_HEADING_CLASS }, heading),
        React.createElement("p", { className: `mt-1 ${MUTED_META_CLASS}` }, description),
        body
    );
}
