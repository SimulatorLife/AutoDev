/**
The projects this machine has observed, read-only.

The Workspaces page shows two different things, and they are not the same
thing. The operator's *configured* workspaces are the entries AutoDev is
told to serve; this section is what was actually *observed* -- the checkouts
on this machine, grouped under the logical project each of them belongs to.

The two come from different authorities and answer different questions, so
they are rendered as different sections rather than as two views of one
list. The observed catalogue is read-only: the Console neither writes it
nor offers a control over it, and the configuration control on the
configured table never applies to anything shown here.

Its state is independent of the configured catalogue's, in both directions.
A configured catalogue that cannot be read says the *configuration* is
invalid, and says nothing about what was observed, so this section stays
visible beside that failure. And an observed catalogue that cannot be read
says nothing about the configuration either: the two are read from one
response but they are separate facts, and one of them being unavailable
never takes the other one away.

The section therefore carries its own four states -- observed projects, an
observed catalogue that is genuinely empty, one that is invalid, and one
that is unavailable -- and each says which of them it is.
*/

import type { ControlApiWorkspacesResponse } from "@simulatorlife/autodev-core";
import React from "react";

import { CALLOUT_ERROR_CLASS, CALLOUT_WARNING_CLASS } from "../../components/layout/Callout.ts";
import { SECTION_HEADING_CLASS } from "../../components/layout/Heading.ts";
import { NESTED_PANEL_CLASS } from "../../components/layout/Panel.ts";
import { EmptyState } from "../../components/status/EmptyState.ts";
import { StatusBadge, type StatusBadgeVariant } from "../../components/status/StatusBadge.ts";
import { PathText } from "../../components/tables/PathText.ts";
import { MONO_ID_CLASS, MONO_META_CLASS, MUTED_META_CLASS } from "../../components/ui/text-classes.ts";

/**
The observed project catalogue, exactly as the Control API reports it.

It is read through the workspaces response rather than as its own type so
that the Console cannot drift from the contract the Runtime publishes.
*/
export type ObservedProjectCatalog = ControlApiWorkspacesResponse["observedProjectCatalog"];

type ObservedProject = ObservedProjectCatalog["projects"][number];
type ObservedCheckout = ObservedProject["checkouts"][number];

const OBSERVED_PROJECTS_SECTION = "observed-projects";

/**
The word each observed-catalogue state is rendered with.

"Available" is not used for the readable state, because it is already the
page's word for a *workspace's* runtime availability -- a different fact,
one row of the configured table. The observed catalogue's own state is
whether it was observed at all, so it says "Observed", and its two
failures keep the words the rest of the Console uses for them.
*/
const STATUS_BADGE: Readonly<Record<ObservedProjectCatalog["status"], { readonly variant: StatusBadgeVariant; readonly label: string }>> = {
    available: { variant: "valid", label: "Observed" },
    invalid: { variant: "invalid", label: "Invalid" },
    unavailable: { variant: "unavailable", label: "Unavailable" }
};

/**
What a checkout's branch is, when it has none.

A Git checkout with no branch is detached, which is a fact about a
repository. A directory that is not a repository at all has no branch
either, and calling that "detached" would claim a repository state the
checkout does not have.
*/
function checkoutBranchLabel(checkout: ObservedCheckout): string {
    if (checkout.branch !== null) return checkout.branch;
    return checkout.identityKind === "directory" ? "No branch" : "Detached";
}

/**
The state the section is in.

An observed catalogue that was read and holds no project is *empty*, which
is not the same claim as one that could not be read, and the section says
which of the two it is showing.
*/
function observedProjectState(catalog: ObservedProjectCatalog): "available" | "empty" | "invalid" | "unavailable" {
    if (catalog.status !== "available") return catalog.status;
    return catalog.projects.length === 0 ? "empty" : "available";
}

/**
What kind of identity the checkout was identified by.
*/
function checkoutIdentityLabel(checkout: ObservedCheckout): string {
    return checkout.identityKind === "directory" ? "Directory" : "Git";
}

/**
One observed checkout: where it is, what branch it is on, and how it was
identified.
*/
function observedCheckout(checkout: ObservedCheckout): React.JSX.Element {
    const branch = checkoutBranchLabel(checkout);
    const identity = checkoutIdentityLabel(checkout);
    const facts = React.createElement(
        "div",
        { className: "flex flex-wrap items-center gap-x-3 gap-y-1" },
        React.createElement("span", { className: MONO_META_CLASS, "data-observed-checkout-id": checkout.checkoutId }, checkout.checkoutId),
        React.createElement("span", { className: MUTED_META_CLASS, "data-observed-checkout-branch": branch }, `Branch: ${branch}`),
        checkout.remoteRepositoryId === undefined
            ? null
            : React.createElement(
                  "span",
                  {
                      className: MUTED_META_CLASS,
                      "data-observed-checkout-remote": checkout.remoteRepositoryId
                  },
                  `Remote: ${checkout.remoteRepositoryId}`
              ),
        React.createElement(
            "span",
            { className: MUTED_META_CLASS, "data-observed-checkout-identity": checkout.identityKind },
            `Identity: ${identity}`
        )
    );
    return React.createElement(
        "li",
        {
            key: checkout.checkoutId,
            className: "flex flex-col gap-1",
            "data-observed-checkout": checkout.checkoutId
        },
        React.createElement(PathText, { path: checkout.checkoutRoot }),
        facts
    );
}

/**
One logical project, with the checkout instances that belong to it.
*/
function observedProject(project: ObservedProject): React.JSX.Element {
    const repositories = project.repositoryIds.join(", ");
    const repository =
        project.repositoryIds.length === 0
            ? null
            : React.createElement(
                  "span",
                  { className: MUTED_META_CLASS, "data-observed-project-repositories": repositories },
                  `Observed remotes: ${repositories}`
              );
    const checkouts =
        project.checkouts.length === 0
            ? React.createElement("p", { className: `mt-2 ${MUTED_META_CLASS}` }, "No checkout has been observed for this project.")
            : React.createElement(
                  "ul",
                  { className: "mt-3 flex flex-col gap-3" },
                  ...project.checkouts.map((checkout) => observedCheckout(checkout))
              );
    return React.createElement(
        "article",
        {
            key: project.projectId,
            className: NESTED_PANEL_CLASS,
            "data-observed-project": project.projectId
        },
        React.createElement(
            "div",
            { className: "flex flex-wrap items-baseline gap-x-3 gap-y-1" },
            project.configuredRepositoryId === undefined
                ? null
                : React.createElement(
                      "span",
                      {
                          className: MONO_ID_CLASS,
                          "data-configured-repository": project.configuredRepositoryId
                      },
                      `Configured repository: ${project.configuredRepositoryId}`
                  ),
            React.createElement("span", { className: project.configuredRepositoryId ? MUTED_META_CLASS : MONO_ID_CLASS }, project.projectId),
            repository
        ),
        checkouts
    );
}

/**
The observed project catalogue, as a read-only section of the Workspaces page.
*/
export function ObservedProjectsSection({ catalog }: { readonly catalog: ObservedProjectCatalog }): React.JSX.Element {
    const badge = STATUS_BADGE[catalog.status];
    const header = React.createElement(
        "div",
        { className: "flex flex-wrap items-center justify-between gap-3" },
        React.createElement("h2", { className: SECTION_HEADING_CLASS }, "Observed Projects"),
        React.createElement(StatusBadge, { status: badge.variant, label: badge.label })
    );
    const note = React.createElement(
        "p",
        { className: `mt-1 ${MUTED_META_CLASS}` },
        "Read-only. The projects observed on this machine, which are not the operator's configured workspaces."
    );

    const body =
        catalog.status === "available"
            ? catalog.projects.length === 0
                ? React.createElement(EmptyState, {
                      message: "No projects have been observed on this machine yet.",
                      variant: "box",
                      testId: OBSERVED_PROJECTS_SECTION
                  })
                : React.createElement(
                      "div",
                      { className: "mt-4 flex flex-col gap-4" },
                      ...catalog.projects.map((project) => observedProject(project))
                  )
            : catalog.status === "invalid"
              ? React.createElement(
                    "div",
                    { className: `mt-3 ${CALLOUT_ERROR_CLASS}`, "data-observed-project-state": "invalid" },
                    "The observed project catalogue is invalid, so no observed project is shown."
                )
              : React.createElement(
                    "div",
                    { className: `mt-3 ${CALLOUT_WARNING_CLASS}`, "data-observed-project-state": "unavailable" },
                    "The observed project catalogue is unavailable, so no observed project is shown."
                );

    return React.createElement(
        "section",
        {
            "data-section": OBSERVED_PROJECTS_SECTION,
            "data-observed-project-state": observedProjectState(catalog)
        },
        header,
        note,
        body
    );
}
